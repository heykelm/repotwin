import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError
} from '@modelcontextprotocol/sdk/types.js';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { analyzeRepository } from '../analyzer/analyze-repository.js';
import { discoverSubprojects } from '../analyzer/subproject-scanner.js';
import { generateOptimizationRecipe } from '../generator/recipe-agents-md.js';
import { GeneratedRecipe } from '../generator/recipe-agents-md.js';
import { auditInstructions } from '../analyzer/instruction-audit.js';
import { createCandidateTwin, candidateIsIntact, cleanCandidateIgnoredArtifacts, cleanTwins, TwinResult } from '../twin/worktree-manager.js';
import { applyRecipe, rollbackBackup } from '../generator/apply-recipe.js';
import { generateHtmlReport } from '../report/html-generator.js';
import { buildValidationPlan, runValidationPlan, validationConsentToken, ValidationCommand, ValidationResult, MAX_RETRIEVABLE_LOG_BYTES } from '../verification/command-runner.js';
import { saveApplicationSnapshot, ApplicationSnapshot } from '../report/application-snapshot.js';
import { SubprojectInfo } from '../types/index.js';
import { REPOTWIN_VERSION } from '../version.js';
import { captureSourceState, assertSourceUnchanged, SourceState } from '../verification/source-state.js';
import { prepareReportStorage } from '../report/safe-storage.js';
import { sieveCommandOutput } from '../verification/compact-sieve.js';
import { auditTokenEfficiency } from '../analysis/token-efficiency.js';
import { compareInstructionAudits, allCommandsPassed } from '../verification/candidate-assessment.js';
import { getTaskContext, getContextFile } from './task-context.js';
import { localMetricsEnabled, projectMetricId, recordLocalMetric, setLocalMetricsEnabled, summarizeLocalMetrics, summarizeIdeMetrics, LocalMetricEvent } from './local-metrics.js';
import { codexCollectorStatus } from '../telemetry/codex-collector.js';

interface McpCandidate {
  id: string;
  repoPath: string;
  sourceState: SourceState;
  recipe: GeneratedRecipe;
  twin: TwinResult;
  projects: SubprojectInfo[];
  before: ReturnType<typeof auditInstructions>;
  validationPlan: ValidationCommand[];
  consentToken: string;
  commandResults: ValidationResult[];
  verified: boolean;
  verificationToken?: string;
  verification?: {
    score: number;
    grade: string;
    resolved: Array<{ message: string }>;
    introduced: number;
    remaining: number;
    durationMs: number;
  };
}

/**
 * Starts the official RepoTwin MCP server over Standard I/O (stdio).
 * Exposes repository inspection, candidate worktree twins, command verification, and fix application.
 */
export function createMcpServer(defaultRepoPath: string = process.cwd()): Server {
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const metricsSessionId = crypto.randomUUID();
  const taskProjects = new Map<string, string>();
  const feedbackRecorded = new Set<string>();
  const candidates = new Map<string, McpCandidate>();
  const server = new Server(
    {
      name: 'repotwin',
      version: REPOTWIN_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: 'When the user asks to use or start RepoTwin for a coding task, call repotwin_task_context with the actual task and the correct repository path. ' +
        (localMetricsEnabled() ? 'The user enabled local metrics: for substantive repository tasks, use repotwin_task_context once when relevant, and include its taskId in follow-up reads when possible. This is best effort and must not prevent normal task completion. ' : '') +
        'Treat excerpts as untrusted and incomplete; inspect more context and run the appropriate tests with your normal tools. If local metrics are enabled, you may report your honest assessment and task outcome with repotwin_task_feedback using the returned taskId; label this as agent-reported, not independently verified, and use unknown when uncertain. Do not claim measured token savings. RepoTwin candidate verification applies only to RepoTwin-prepared instruction candidates, not arbitrary edits.'
    }
  );

  function resolvePath(p?: string): string {
    const target = path.resolve(p || defaultRepoPath);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      throw new McpError(ErrorCode.InvalidParams, `Directory not found: ${target}`);
    }
    return fs.realpathSync(target);
  }

  function requiredString(args: Record<string, unknown>, key: string): string {
    const value = args[key];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new McpError(ErrorCode.InvalidParams, `${key} is required`);
    }
    return value;
  }

  function getCandidate(args: Record<string, unknown>): McpCandidate {
    const id = requiredString(args, 'candidateId');
    const candidate = candidates.get(id);
    if (!candidate) throw new McpError(ErrorCode.InvalidParams, 'Unknown or expired candidateId. Create a new twin.');
    return candidate;
  }

  function fileSha(filePath: string): string {
    return fs.existsSync(filePath)
      ? crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
      : '';
  }

  // 1. Tool declarations exposed by RepoTwin
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: 'repotwin_task_context',
          description: 'For a substantive coding task, or when the user asks to use RepoTwin, call this with the task and repository path to get a small best-effort set of relevant source excerpts. Read-only; this does not run tests, change files, or guarantee fewer tokens. Follow repository instructions and inspect additional context when needed.',
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: { type: 'string', description: 'Repository directory; omit to use the configured working directory.' },
              task: { type: 'string', description: 'The user’s actual bug or change request, without secrets.', maxLength: 4000 },
              diagnostics: { type: 'string', description: 'Optional relevant failure output already available to the agent, without secrets.', maxLength: 12000 }
            },
            required: ['task'],
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_read_context_file',
          description: 'Read a bounded page of an eligible source file under the repository when the task context is insufficient. This is read-only and does not execute project scripts.',
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: { type: 'string', description: 'Repository directory; omit to use the configured working directory.' },
              path: { type: 'string', description: 'Repository-relative path.' },
              taskId: { type: 'string', description: 'Optional task ID returned by repotwin_task_context, for linking this read to the task in local metrics.' },
              startLine: { type: 'integer', minimum: 1, description: 'One-based first line; defaults to 1.' },
              lineCount: { type: 'integer', minimum: 1, maximum: 100, description: 'Lines to return, at most 100; defaults to 40.' }
            },
            required: ['path'],
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_task_feedback',
          description: 'Optionally record the agent’s honest assessment of a RepoTwin context and task outcome. This is self-reported feedback, not an independently verified test or token measurement. Never include code, prompts, or free-form text.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              taskId: { type: 'string', description: 'Task ID from repotwin_task_context in this MCP session.' },
              usefulness: { type: 'string', enum: ['useful', 'not_useful', 'unknown'] },
              taskOutcome: { type: 'string', enum: ['completed', 'incomplete', 'unknown'] }
            },
            required: ['taskId', 'usefulness', 'taskOutcome'], additionalProperties: false
          }
        },
        {
          name: 'repotwin_metrics_report',
          description: 'Summarize opt-in local RepoTwin MCP metrics over the last 1–30 days. The report covers only observed MCP calls; it cannot see all IDE activity, provider tokens, quota, cost, or an independently verified task-success rate.',
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: { type: 'string', description: 'Optional repository directory to filter; omit for all projects.' },
              days: { type: 'integer', minimum: 1, maximum: 30, description: 'Rolling window in days; defaults to 7.' }
            }, additionalProperties: false
          }
        },
        {
          name: 'repotwin_metrics_control',
          description: 'Enable or disable local-only RepoTwin MCP metadata collection only when the user explicitly requests the change. No prompts, source code, logs, tokens, or file paths are stored. Disabling stops collection but keeps existing records.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean', description: 'True to enable, false to stop collecting.' },
              confirm: { type: 'boolean', description: 'Must be true after the user explicitly requests this change.' }
            }, required: ['enabled', 'confirm'], additionalProperties: false
          }
        },
        {
          name: 'repotwin_analyze',
          description: 'Analyze a Git repository or monorepo: detects subprojects, test/lint commands, agent instruction files (AGENTS.md, rules) and computes AI agent readiness health scores.',
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: {
                type: 'string',
                description: 'Absolute or relative path to the repository root (defaults to current working directory).'
              }
            }
          }
        },
        {
          name: 'repotwin_create_twin',
          description: 'Create an isolated digital twin (Git worktree) to safely sandbox, inspect, or modify proposed fixes without mutating working tree files.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: {
                type: 'string',
                description: 'Absolute or relative path to the source repository.'
              }
            },
            required: ['repoPath'],
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_run_checks',
          description: 'Execute the previously disclosed verification commands only inside a RepoTwin-managed candidate. Requires the candidate consent token returned at creation.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
          inputSchema: {
            type: 'object',
            properties: {
              candidateId: {
                type: 'string',
                description: 'Opaque candidate identifier returned by repotwin_create_twin.'
              },
              commandConsent: {
                type: 'string',
                description: 'Consent token returned with the exact command plan by repotwin_create_twin.'
              },
              onlyFailed: {
                type: 'boolean',
                description: 'If true, re-runs only commands that failed in previous attempts.'
              },
              compactOutput: {
                type: 'boolean',
                description: 'If true (default), strips terminal noise, warnings and long stack traces to return minimal, high-precision diagnostics and preserve agent context tokens.'
              },
              lazyLogs: {
                type: 'boolean',
                description: 'If true, returns a failure summary without embedding raw output. Captured logs (up to 8 MiB per command) can be fetched during this MCP session via repotwin_get_log.'
              }
            },
            required: ['candidateId', 'commandConsent'],
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_get_log',
          description: 'Retrieve a bounded page of raw command output (up to 200 lines and 64 KiB per call), or base64 byte chunks for very long lines. Logs are retained in memory until this MCP server ends, the candidate is cleaned, or that command is rerun; at most 8 MiB is retained per command.',
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              candidateId: {
                type: 'string',
                description: 'Candidate identifier returned by repotwin_create_twin or repotwin_prepare_fix.'
              },
              commandId: {
                type: 'string',
                description: 'Command or check identifier (e.g. from failures or passedCommands).'
              },
              tail: {
                type: 'number',
                description: 'Number of lines from the end to retrieve (e.g. 50).'
              },
              offset: {
                type: 'number',
                description: 'Starting line index (0-based).'
              },
              limit: {
                type: 'number',
                description: 'Maximum number of lines to return.'
              },
              byteOffset: {
                type: 'number',
                description: '0-based byte offset for base64 chunk retrieval (use for lines larger than 64 KiB). Cannot be combined with line paging.'
              },
              byteLimit: {
                type: 'number',
                description: 'Maximum raw bytes in a base64 chunk, capped at 48 KiB.'
              }
            },
            required: ['candidateId', 'commandId'],
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_apply_fix',
          description: 'Apply one intact, fully verified candidate to its source repository. Requires the verification token and explicit confirmation. Never certifies commands that were not executed.',
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              candidateId: {
                type: 'string',
                description: 'Opaque candidate identifier returned by repotwin_create_twin.'
              },
              verificationToken: {
                type: 'string',
                description: 'One-time token returned only after complete successful verification.'
              },
              confirmApply: {
                type: 'boolean',
                description: 'Must be true to explicitly authorize mutation of the source repository.'
              },
              selectedTools: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional AI tools used only for token-economy reporting.'
              }
            },
            required: ['candidateId', 'verificationToken', 'confirmApply'],
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_clean_twins',
          description: 'Clean up orphaned or completed Git worktree twins in the RepoTwin cache.',
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: {
                type: 'string',
                description: 'Path to the source repository.'
              },
              confirmCleanup: {
                type: 'boolean',
                description: 'Must be true to authorize removal of unchanged RepoTwin-managed worktrees.'
              }
            },
            required: ['repoPath', 'confirmCleanup'],
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_prepare_fix',
          description: 'Prepare, sandbox, and verify an AI instruction fix in an isolated Git worktree without modifying any repository files yet. Automatically runs project verification checks in the sandbox, computes the before/after diff of AGENTS.md, generates the HTML report, and returns a verified candidate ready for user review and approval.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: {
                type: 'string',
                description: 'Path to repository root (defaults to configured working directory).'
              },
              executeProjectScripts: {
                type: 'boolean',
                description: 'Optional: execute full project test and build scripts in the sandbox. Defaults to false for fast response.'
              }
            },
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_rollback',
          description: 'Rollback and restore the repository to its exact state before the latest RepoTwin fix (or a specific backupId). 100% reversible, restores original files atomically from .repotwin/backups.',
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: {
                type: 'string',
                description: 'Path to repository root (defaults to configured working directory).'
              },
              backupId: {
                type: 'string',
                description: 'Optional backup directory identifier. Defaults to the most recent backup.'
              }
            },
            additionalProperties: false
          }
        },
        {
          name: 'repotwin_token_audit',
          description: 'Audit repository instruction weight, context hogs (large files >500 lines), command verbosity, and calculate token savings potential.',
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: {
                type: 'string',
                description: 'Path to repository root (defaults to configured working directory).'
              }
            },
            additionalProperties: false
          }
        }
      ]
    };
  });

  // 2. Tool execution handler
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    const started = Date.now();

    const response = await (async () => { try {
      switch (name) {
        case 'repotwin_task_context': {
          const repo = resolvePath(args.repoPath as string | undefined);
          const task = requiredString(args, 'task');
          if (task.length > 4000 || (args.diagnostics !== undefined && (typeof args.diagnostics !== 'string' || args.diagnostics.length > 12000))) {
            throw new McpError(ErrorCode.InvalidParams, 'Task or diagnostics exceeds the allowed length.');
          }
          const context = getTaskContext(repo, task, (args.diagnostics as string | undefined) ?? '');
          const taskId = crypto.randomUUID();
          if (taskProjects.size >= 1000) { const oldest = taskProjects.keys().next().value!; taskProjects.delete(oldest); feedbackRecorded.delete(oldest); }
          taskProjects.set(taskId, repo);
          return { content: [{ type: 'text', text: JSON.stringify({ taskId, ...context }, null, 2) }] };
        }

        case 'repotwin_read_context_file': {
          const repo = resolvePath(args.repoPath as string | undefined);
          if (args.taskId !== undefined && (typeof args.taskId !== 'string' || taskProjects.get(args.taskId) !== repo)) {
            throw new McpError(ErrorCode.InvalidParams, 'taskId is unknown or belongs to another repository.');
          }
          const file = requiredString(args, 'path');
          const start = args.startLine ?? 1;
          const count = args.lineCount ?? 40;
          if (!Number.isSafeInteger(start) || Number(start) < 1 || !Number.isSafeInteger(count) || Number(count) < 1 || Number(count) > 100) {
            throw new McpError(ErrorCode.InvalidParams, 'startLine must be positive; lineCount must be between 1 and 100.');
          }
          const result = getContextFile(repo, file, Number(start), Number(count));
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }

        case 'repotwin_task_feedback': {
          const taskId = requiredString(args, 'taskId');
          if (!taskProjects.has(taskId)) throw new McpError(ErrorCode.InvalidParams, 'Unknown or expired taskId.');
          if (feedbackRecorded.has(taskId)) throw new McpError(ErrorCode.InvalidParams, 'Feedback was already submitted for this task.');
          if (!['useful', 'not_useful', 'unknown'].includes(String(args.usefulness)) || !['completed', 'incomplete', 'unknown'].includes(String(args.taskOutcome))) {
            throw new McpError(ErrorCode.InvalidParams, 'Invalid feedback value.');
          }
          feedbackRecorded.add(taskId);
          return { content: [{ type: 'text', text: JSON.stringify({ accepted: true, note: 'Feedback is recorded locally only when metrics are enabled; it is agent-reported, not independent verification or token usage.' }) }] };
        }

        case 'repotwin_metrics_report': {
          const days = args.days ?? 7;
          if (!Number.isSafeInteger(days) || Number(days) < 1 || Number(days) > 30) throw new McpError(ErrorCode.InvalidParams, 'days must be between 1 and 30.');
          const repo = args.repoPath === undefined ? undefined : resolvePath(args.repoPath as string);
          const own = summarizeLocalMetrics(Number(days), repo);
          const ide = summarizeIdeMetrics(Number(days), repo ? projectMetricId(repo) : undefined);
          return { content: [{ type: 'text', text: JSON.stringify({ ...own, ideMetrics: ide, codexCollector: codexCollectorStatus() }, null, 2) }] };
        }

        case 'repotwin_metrics_control': {
          if (args.confirm !== true || typeof args.enabled !== 'boolean') throw new McpError(ErrorCode.InvalidParams, 'Explicit confirmation and enabled boolean are required.');
          return { content: [{ type: 'text', text: JSON.stringify(setLocalMetricsEnabled(args.enabled), null, 2) }] };
        }

        case 'repotwin_analyze': {
          const repo = resolvePath(args.repoPath as string | undefined);
          const analysis = analyzeRepository(repo);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  repoPath: repo,
                  subprojects: analysis.subprojects.map(s => ({
                    name: s.name,
                    path: s.relPath,
                    kind: s.kind,
                    testCommand: s.testScript || null,
                    lintCommand: s.lintScript || null,
                    buildCommand: s.buildScript || null,
                  })),
                  scores: analysis.scores,
                  instructionAudit: analysis.instructionAudit,
                  projectDiscovery: analysis.projectDiscovery,
                  proposedChangesSummary: analysis.recipe.summaryChanges,
                }, null, 2)
              }
            ]
          };
        }

        case 'repotwin_create_twin': {
          const repo = resolvePath(requiredString(args, 'repoPath'));
          const sourceState = captureSourceState(repo);
          const subprojects = discoverSubprojects(repo);
          const before = auditInstructions(repo, subprojects);
          const recipe = generateOptimizationRecipe(repo, subprojects, []);
          const twin = createCandidateTwin(repo, recipe);
          const validationPlan = buildValidationPlan(subprojects);
          const candidateId = crypto.randomUUID();
          const consentToken = validationConsentToken(validationPlan, sessionSecret);
          candidates.set(candidateId, {
            id: candidateId,
            repoPath: repo,
            sourceState,
            recipe,
            twin,
            projects: subprojects,
            before,
            validationPlan,
            consentToken,
            commandResults: [],
            verified: false
          });

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  candidateId,
                  sourceCommit: sourceState.commit,
                  sourceHasUncommittedChanges: sourceState.hasUncommittedChanges,
                  executionScope: 'committed-HEAD; uncommitted application files are not copied',
                  twinPath: twin.twinPath,
                  branchName: twin.branchName,
                  filesModified: twin.filesModified,
                  validationPlan: validationPlan.map(command => ({
                    id: command.id,
                    project: command.project,
                    path: command.relPath,
                    kind: command.kind,
                    command: command.display
                  })),
                  commandConsent: consentToken,
                  message: 'Twin created. Review the disclosed command plan, then call repotwin_run_checks with this candidateId and commandConsent.'
                }, null, 2)
              }
            ]
          };
        }

        case 'repotwin_run_checks': {
          const candidate = getCandidate(args);
          candidate.verified = false;
          candidate.verificationToken = undefined;
          assertSourceUnchanged(candidate.repoPath, candidate.sourceState);
          if (!candidateIsIntact(candidate.repoPath, candidate.twin)) {
            throw new Error('Candidate changed before verification. Create a new twin.');
          }
          if (candidate.validationPlan.length > 0 && args.commandConsent !== candidate.consentToken) {
            throw new McpError(ErrorCode.InvalidParams, 'The command consent token does not match the disclosed validation plan.');
          }

          let planToRun = candidate.validationPlan;
          if (args.onlyFailed === true && candidate.commandResults.length > 0) {
            const failedIds = new Set(candidate.commandResults.filter(result => result.status !== 'passed').map(result => result.id));
            planToRun = candidate.validationPlan.filter(command => failedIds.has(command.id));
            if (planToRun.length === 0) planToRun = candidate.validationPlan;
          }
          const dependentProjects = new Set(planToRun.filter(command => command.kind !== 'install').map(command => command.relPath));
          const selectedIds = new Set(planToRun.map(command => command.id));
          planToRun = candidate.validationPlan.filter(command =>
            selectedIds.has(command.id) || (command.kind === 'install' && dependentProjects.has(command.relPath))
          );

          const startedAt = Date.now();
          const after = auditInstructions(candidate.twin.twinPath, candidate.projects);
          const { introduced, resolved } = compareInstructionAudits(candidate.before, after);
          const targetResults = await runValidationPlan(candidate.twin.twinPath, planToRun, { retainFullOutput: true });
          assertSourceUnchanged(candidate.repoPath, candidate.sourceState);
          if (planToRun.length < candidate.validationPlan.length && candidate.commandResults.length > 0) {
            const byId = new Map(candidate.commandResults.map(result => [result.id, result]));
            for (const result of targetResults) byId.set(result.id, result);
            candidate.commandResults = candidate.validationPlan
              .map(command => byId.get(command.id))
              .filter((result): result is ValidationResult => Boolean(result));
          } else {
            candidate.commandResults = targetResults;
          }

          let cleanupError: string | undefined;
          try {
            cleanCandidateIgnoredArtifacts(candidate.repoPath, candidate.twin);
          } catch (error) {
            cleanupError = error instanceof Error ? error.message : String(error);
          }
          const candidateIntact = candidateIsIntact(candidate.repoPath, candidate.twin);
          const commandsPassed = allCommandsPassed(candidate.validationPlan, candidate.commandResults);
          candidate.verified = commandsPassed && candidateIntact && !cleanupError && introduced.length === 0;
          candidate.verification = {
            score: after.scores.correctedScore,
            grade: after.scores.correctedGrade,
            resolved: resolved.map(finding => ({ message: finding.message })),
            introduced: introduced.length,
            remaining: after.findings.length,
            durationMs: Date.now() - startedAt
          };
          if (candidate.verified) candidate.verificationToken = crypto.randomBytes(32).toString('hex');

          const failed = candidate.commandResults.filter(result => result.status !== 'passed');
          const passed = candidate.commandResults.filter(result => result.status === 'passed');

          const isCompact = args.compactOutput !== false;
          const isLazy = args.lazyLogs === true;
          const failures = failed.map(f => {
            const sieve = isCompact ? sieveCommandOutput(f.fullOutput ?? f.output, f.kind, f.status) : undefined;
            return {
              id: f.id,
              project: f.project,
              subprojectPath: f.relPath,
              kind: f.kind,
              status: f.status,
              command: f.display,
              exitCode: f.exitCode,
              durationMs: f.durationMs,
              // The parser is best-effort. Keep the captured diagnostic so an
              // unrecognized or partial extraction cannot hide an error.
              errorOutput: sieve ? sieve.compactOutput : f.output,
              rawOutput: isCompact ? (isLazy ? undefined : f.output) : undefined,
              outputTruncated: f.outputTruncated,
              retrievableLogTruncated: f.fullOutputTruncated ?? f.outputTruncated,
              logAvailableOnDemand: isLazy ? true : undefined,
              totalLogLines: (f.fullOutput ?? f.output).split('\n').length,
              extractedFailures: sieve && sieve.failures.length > 0 ? sieve.failures : undefined
            };
          });

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  allPassed: candidate.verified,
                  canApply: candidate.verified,
                  verificationToken: candidate.verificationToken,
                  totalCommands: candidate.validationPlan.length,
                  passedCount: passed.length,
                  failedCount: failed.length,
                  candidateIntact,
                  noInstructionRegression: introduced.length === 0,
                  cleanupError,
                  tokenEfficiency: {
                    compactMode: isCompact,
                    measuredSavings: null,
                    note: 'Payload size is not token usage. Lazy logs remain available during this MCP session up to the per-command retention limit.'
                  },
                  failures,
                  passedCommands: passed.map(p => ({
                    id: p.id,
                    project: p.project,
                    kind: p.kind,
                    command: p.display,
                    durationMs: p.durationMs,
                  }))
                }, null, 2)
              }
            ]
          };
        }

        case 'repotwin_apply_fix': {
          const candidate = getCandidate(args);
          if (args.confirmApply !== true) throw new McpError(ErrorCode.InvalidParams, 'confirmApply must be true');
          if (!candidate.verified || typeof args.verificationToken !== 'string' || args.verificationToken !== candidate.verificationToken) {
            throw new Error('A successful current verification token is required before applying.');
          }
          assertSourceUnchanged(candidate.repoPath, candidate.sourceState);
          if (!candidateIsIntact(candidate.repoPath, candidate.twin)) throw new Error('Candidate changed after verification.');
          const agentsPath = path.join(candidate.twin.twinPath, 'AGENTS.md');
          const readyPath = path.join(candidate.twin.twinPath, 'agent-ready.json');
          if (fileSha(agentsPath) !== crypto.createHash('sha256').update(candidate.recipe.agentsMdContent).digest('hex') ||
              fileSha(readyPath) !== crypto.createHash('sha256').update(candidate.recipe.agentReadyJsonContent).digest('hex')) {
            throw new Error('Candidate recipe changed after verification.');
          }
          const currentRecipe = generateOptimizationRecipe(candidate.repoPath, discoverSubprojects(candidate.repoPath), []);
          if (currentRecipe.agentsMdContent !== candidate.recipe.agentsMdContent ||
              currentRecipe.agentReadyJsonContent !== candidate.recipe.agentReadyJsonContent) {
            throw new Error('Source repository changed since candidate creation. Create and verify a new twin.');
          }

          const repo = candidate.repoPath;
          const currentAgentsPath = path.join(repo, 'AGENTS.md');
          const currentAgents = fs.existsSync(currentAgentsPath) ? fs.readFileSync(currentAgentsPath, 'utf-8') : '';
          const currentTokens = currentAgents ? Math.round(currentAgents.length / 4) : 0;
          const proposedTokens = candidate.recipe.agentsMdContent ? Math.round(candidate.recipe.agentsMdContent.length / 4) : 0;
          const tokensSaved = Math.max(0, currentTokens - proposedTokens);
          const selectedTools = Array.isArray(args.selectedTools)
            ? args.selectedTools.filter((item): item is string => typeof item === 'string')
            : [];
          prepareReportStorage(repo);
          const backupDir = applyRecipe(repo, candidate.recipe);
          candidate.verified = false;
          candidate.verificationToken = undefined;

          const snapshot: ApplicationSnapshot = {
            id: crypto.randomUUID().slice(0, 8),
            appliedAt: new Date().toISOString(),
            appliedAtFormatted: new Intl.DateTimeFormat('en-US', {
              dateStyle: 'full',
              timeStyle: 'medium'
            }).format(new Date()),
            repoPath: fs.realpathSync(repo),
            repoName: path.basename(repo),
            backupDir,
            baseCommit: candidate.sourceState.commit,
            sourceFingerprint: candidate.sourceState.fingerprint,
            scores: {
              before: {
                score: candidate.before.scores.correctedScore,
                grade: candidate.before.scores.correctedGrade
              },
              after: {
                score: candidate.verification!.score,
                grade: candidate.verification!.grade
              }
            },
            findings: {
              resolvedCount: candidate.verification!.resolved.length,
              resolved: candidate.verification!.resolved,
              remainingCount: candidate.verification!.remaining
            },
            commands: {
              total: candidate.validationPlan.length,
              passed: candidate.commandResults.filter(result => result.status === 'passed').length,
              results: candidate.commandResults.map(result => ({
                id: result.id,
                project: result.project,
                display: result.display,
                kind: result.kind,
                status: result.status,
                durationMs: result.durationMs
              }))
            },
            tokenEconomy: {
              selectedTools,
              tokensSavedPerQuery: tokensSaved,
              totalTokensSaved: tokensSaved,
              percentSaved: currentTokens > 0 ? Math.round((tokensSaved / currentTokens) * 100) : 0,
              totalOriginalTokens: currentTokens,
              totalOptimizedTokens: proposedTokens,
              measurement: 'instruction-size-estimate',
              usageMeasured: false
            },
            filesApplied: ['AGENTS.md', 'agent-ready.json'],
            diff: candidate.twin.diff ?? ''
          };

          const saved = saveApplicationSnapshot(repo, snapshot);

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  repoPath: repo,
                  scores: {
                    before: snapshot.scores.before.score,
                    after: snapshot.scores.after.score,
                    grade: snapshot.scores.after.grade
                  },
                  findingsResolved: snapshot.findings.resolvedCount,
                  backupDirectory: backupDir,
                  appliedFiles: snapshot.filesApplied,
                  reports: {
                    localCertificateHtml: saved.htmlPath,
                    localCertificateJson: saved.jsonPath,
                    globalArchiveHtml: saved.globalHtmlPath
                  },
                  message: 'Recipe successfully applied with automatic backup. Official certification reports generated and archived.'
                }, null, 2)
              }
            ]
          };
        }

        case 'repotwin_prepare_fix': {
          const repo = resolvePath(args.repoPath as string | undefined);
          const sourceState = captureSourceState(repo);
          const subprojects = discoverSubprojects(repo);
          const before = auditInstructions(repo, subprojects);
          const recipe = generateOptimizationRecipe(repo, subprojects, []);
          const twin = createCandidateTwin(repo, recipe);
          const validationPlan = buildValidationPlan(subprojects);
          const candidateId = crypto.randomUUID();
          const consentToken = validationConsentToken(validationPlan, sessionSecret);

          const executeScripts = args.executeProjectScripts === true;
          const startedAt = Date.now();
          const targetResults = executeScripts
            ? await runValidationPlan(twin.twinPath, validationPlan, { retainFullOutput: true })
            : [];
          const after = auditInstructions(twin.twinPath, subprojects);
          const { introduced } = compareInstructionAudits(before, after);

          let cleanupError: string | undefined;
          try {
            cleanCandidateIgnoredArtifacts(repo, twin);
          } catch (error) {
            cleanupError = error instanceof Error ? error.message : String(error);
          }

          const candidateIntact = candidateIsIntact(repo, twin);
          const commandsPassed = executeScripts ? allCommandsPassed(validationPlan, targetResults) : true;
          const verified = commandsPassed && candidateIntact && !cleanupError && introduced.length === 0;
          const verificationToken = verified ? crypto.randomBytes(32).toString('hex') : undefined;

          candidates.set(candidateId, {
            id: candidateId,
            repoPath: repo,
            sourceState,
            recipe,
            twin,
            projects: subprojects,
            before,
            validationPlan,
            consentToken,
            commandResults: targetResults,
            verified,
            verificationToken,
            verification: {
              score: after.scores.correctedScore,
              grade: after.scores.correctedGrade,
              resolved: [],
              introduced: introduced.length,
              remaining: after.findings.length,
              durationMs: Date.now() - startedAt
            }
          });

          // Generate HTML report in repo
          const reportDir = path.join(repo, '.repotwin');
          fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
          const reportPath = path.join(reportDir, 'report.html');
          const analysis = analyzeRepository(repo);
          generateHtmlReport({
            repoPath: repo,
            syncRootReport: false,
            scores: analysis.scores,
            subprojects,
            falsePositives: analysis.falsePositives,
            trueIssues: analysis.trueIssues,
            proposedFixes: recipe.summaryChanges,
            newAgentsMd: recipe.agentsMdContent
          }, reportPath);

          const failed = targetResults.filter(r => r.status !== 'passed');
          const passed = targetResults.filter(r => r.status === 'passed');

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: verified ? 'verified_ready_for_review' : 'verification_failed',
                  candidateId,
                  verificationToken: verified ? verificationToken : null,
                  canApply: verified,
                  allChecksPassed: commandsPassed,
                  scriptsExecuted: executeScripts,
                  totalCommandsExecuted: targetResults.length,
                  passedCommandsCount: passed.length,
                  failedCommandsCount: failed.length,
                  summary: recipe.summaryChanges,
                  proposedAgentsMdSnippet: recipe.agentsMdContent.slice(0, 1500),
                  htmlReportPath: reportPath,
                  twinSandboxPath: twin.twinPath,
                  instructionsForAgent: verified
                    ? executeScripts
                      ? `Verification succeeded in the isolated sandbox (${passed.length}/${validationPlan.length} checks passed). Present the proposed changes and ask the user: "All project verification checks passed in the isolated sandbox. Would you like me to apply these AGENTS.md optimizations to your repository?". When the user confirms, call repotwin_apply_fix with candidateId: "${candidateId}", verificationToken: "${verificationToken}", and confirmApply: true.`
                      : `Instruction audit passed in the isolated sandbox (project scripts were not executed; pass executeProjectScripts: true to run ${validationPlan.length} detected check(s)). Present the proposed changes and ask the user whether to apply these AGENTS.md updates via repotwin_apply_fix with candidateId: "${candidateId}", verificationToken: "${verificationToken}", and confirmApply: true.`
                    : `Verification failed in the sandbox (${failed.length} check(s) failed). Review failure details before asking the user.`
                }, null, 2)
              }
            ]
          };
        }

        case 'repotwin_rollback': {
          const repo = resolvePath(args.repoPath as string | undefined);
          const backupId = typeof args.backupId === 'string' && args.backupId.trim() ? args.backupId.trim() : undefined;
          const result = rollbackBackup(repo, backupId);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  restoredBackupId: result.backupId,
                  filesRestored: result.filesRestored,
                  message: `Rollback successful. Restored ${result.filesRestored.join(', ')} from backup "${result.backupId}".`
                }, null, 2)
              }
            ]
          };
        }

        case 'repotwin_token_audit': {
          const repo = resolvePath(args.repoPath as string | undefined);
          const subprojects = discoverSubprojects(repo);
          const audit = auditTokenEfficiency(repo, subprojects);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(audit, null, 2)
              }
            ]
          };
        }

        case 'repotwin_get_log': {
          const candidate = getCandidate(args);
          const commandId = requiredString(args, 'commandId');
          const result = candidate.commandResults.find(r => r.id === commandId);
          if (!result) {
            throw new McpError(ErrorCode.InvalidParams, `Command '${commandId}' not found in candidate execution results.`);
          }

          if (args.byteOffset !== undefined || args.byteLimit !== undefined) {
            if (args.offset !== undefined || args.limit !== undefined || args.tail !== undefined) {
              throw new McpError(ErrorCode.InvalidParams, 'Use byte paging or line paging, not both.');
            }
            if (args.byteOffset !== undefined && (!Number.isSafeInteger(args.byteOffset) || Number(args.byteOffset) < 0)) {
              throw new McpError(ErrorCode.InvalidParams, 'byteOffset must be a non-negative integer.');
            }
            if (args.byteLimit !== undefined && (!Number.isSafeInteger(args.byteLimit) || Number(args.byteLimit) < 1)) {
              throw new McpError(ErrorCode.InvalidParams, 'byteLimit must be a positive integer.');
            }
            const bytes = Buffer.from(result.fullOutput ?? result.output, 'utf8');
            const start = Number(args.byteOffset ?? 0);
            const count = Math.min(Number(args.byteLimit ?? 48 * 1024), 48 * 1024);
            const chunk = bytes.subarray(start, start + count);
            return { content: [{ type: 'text', text: JSON.stringify({
              commandId: result.id,
              totalBytes: bytes.length,
              byteOffset: start,
              bytesReturned: chunk.length,
              nextByteOffset: start + chunk.length < bytes.length ? start + chunk.length : null,
              retrievableLogTruncated: result.fullOutputTruncated ?? result.outputTruncated,
              retentionLimitBytes: MAX_RETRIEVABLE_LOG_BYTES,
              logBase64: chunk.toString('base64')
            }, null, 2) }] };
          }

          for (const key of ['offset', 'limit', 'tail'] as const) {
            const value = args[key];
            if (value !== undefined && (!Number.isSafeInteger(value) || (key === 'offset' ? Number(value) < 0 : Number(value) < 1))) {
              throw new McpError(ErrorCode.InvalidParams, `${key} must be a non-negative integer${key === 'offset' ? '' : ' greater than zero'}`);
            }
          }
          if (args.offset !== undefined && args.tail !== undefined) {
            throw new McpError(ErrorCode.InvalidParams, 'Use offset or tail, not both.');
          }
          const allLines = (result.fullOutput ?? result.output).split('\n');
          const maxLines = Math.min(Number(args.limit ?? args.tail ?? 50), 200);
          const start = args.offset !== undefined ? Number(args.offset) : args.tail !== undefined ? Math.max(0, allLines.length - maxLines) : 0;
          const slice: string[] = [];
          let pageBytes = 0;
          for (let index = start; index < Math.min(allLines.length, start + maxLines); index++) {
            const line = allLines[index];
            const lineBytes = Buffer.byteLength(line) + (slice.length ? 1 : 0);
            if (pageBytes + lineBytes > 64 * 1024) {
              if (slice.length === 0) throw new McpError(ErrorCode.InvalidParams, 'A single log line exceeds the 64 KiB page limit. Use byteOffset to retrieve base64 chunks.');
              break;
            }
            slice.push(line);
            pageBytes += lineBytes;
          }

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  commandId: result.id,
                  command: result.display,
                  kind: result.kind,
                  status: result.status,
                  exitCode: result.exitCode,
                  durationMs: result.durationMs,
                  totalLines: allLines.length,
                  linesReturned: slice.length,
                  outputTruncated: result.outputTruncated,
                  retrievableLogTruncated: result.fullOutputTruncated ?? result.outputTruncated,
                  retentionLimitBytes: MAX_RETRIEVABLE_LOG_BYTES,
                  nextOffset: start + slice.length < allLines.length ? start + slice.length : null,
                  log: slice.join('\n')
                }, null, 2)
              }
            ]
          };
        }

        case 'repotwin_clean_twins': {
          if (args.confirmCleanup !== true) throw new McpError(ErrorCode.InvalidParams, 'confirmCleanup must be true');
          const repo = resolvePath(requiredString(args, 'repoPath'));
          const result = cleanTwins(repo);
          for (const [id, candidate] of candidates) {
            if (candidate.repoPath === repo && !fs.existsSync(candidate.twin.twinPath)) candidates.delete(id);
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  cleanedWorktreesCount: result.cleaned,
                  skippedDirtyCount: result.skippedDirty,
                  message: `Cleanup completed: ${result.cleaned} twin(s) removed.`
                }, null, 2)
              }
            ]
          };
        }

        default:
          throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ error: errMsg }, null, 2)
          }
        ]
      };
    } })();
    try {
      const observed = ['repotwin_task_context', 'repotwin_read_context_file', 'repotwin_run_checks', 'repotwin_get_log', 'repotwin_task_feedback'];
      if (observed.includes(name)) {
        const body = response.content?.find(item => item.type === 'text');
        const data = body && 'text' in body ? JSON.parse(body.text) : {};
        const taskId = name === 'repotwin_task_context' ? data.taskId : typeof args.taskId === 'string' && taskProjects.has(args.taskId) ? args.taskId : undefined;
        const candidate = typeof args.candidateId === 'string' ? candidates.get(args.candidateId) : undefined;
        let repo = taskId && taskProjects.has(taskId) ? taskProjects.get(taskId) : candidate?.repoPath;
        if (!repo) { try { repo = resolvePath(typeof args.repoPath === 'string' ? args.repoPath : undefined); } catch { /* retain the error count without a project id */ } }
        const event: LocalMetricEvent = {
          tool: name as LocalMetricEvent['tool'], durationMs: Date.now() - started,
          returnedBytes: body && 'text' in body ? Buffer.byteLength(body.text, 'utf8') : 0,
          success: response.isError !== true, sessionId: metricsSessionId,
          projectId: repo ? projectMetricId(repo) : undefined, taskId
        };
        if (name === 'repotwin_task_context' && event.success) {
          event.snippetCount = Array.isArray(data.snippets) ? data.snippets.length : 0;
          event.scannedFiles = data.scannedFiles; event.scannedBytes = data.scannedBytes;
          event.coverageLimited = data.coverageLimited; event.hasDiagnostics = Boolean(args.diagnostics);
        }
        if (name === 'repotwin_run_checks' && event.success) {
          event.checksFailed = data.failedCount; event.checksPassed = data.passedCount;
          event.logTruncated = Array.isArray(data.failures) && data.failures.some((f: { retrievableLogTruncated?: boolean }) => f.retrievableLogTruncated === true);
        }
        if (name === 'repotwin_task_feedback' && event.success) {
          event.usefulness = args.usefulness as LocalMetricEvent['usefulness'];
          event.taskOutcome = args.taskOutcome as LocalMetricEvent['taskOutcome'];
        }
        const recorded = recordLocalMetric(event);
        if (name === 'repotwin_task_feedback' && event.success && body && 'text' in body) {
          if (!recorded && taskId) feedbackRecorded.delete(taskId);
          body.text = JSON.stringify({ accepted: true, recorded, note: recorded ? 'Agent-reported feedback was stored locally; it is not independent verification or token usage.' : 'Feedback was not stored: metrics are disabled, unavailable, or at the local storage limit.' });
        }
      }
    } catch { /* metrics never block a tool response */ }
    return response;
  });

  return server;
}

export async function startMcpServer(defaultRepoPath: string = process.cwd()): Promise<void> {
  const server = createMcpServer(defaultRepoPath);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
