import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { ensureSafeDirectory, writeReportAtomically } from '../report/safe-storage.js';

const RETENTION_DAYS = 30;
const MAX_DAILY_BYTES = 5 * 1024 * 1024;
const EVENTS = new Set(['repotwin_task_context', 'repotwin_read_context_file', 'repotwin_run_checks', 'repotwin_get_log', 'repotwin_task_feedback']);
type EventName = 'repotwin_task_context' | 'repotwin_read_context_file' | 'repotwin_run_checks' | 'repotwin_get_log' | 'repotwin_task_feedback';

export interface LocalMetricEvent {
  tool: EventName;
  durationMs: number;
  returnedBytes: number;
  success: boolean;
  sessionId: string;
  projectId?: string;
  taskId?: string;
  snippetCount?: number;
  scannedFiles?: number;
  scannedBytes?: number;
  coverageLimited?: boolean;
  hasDiagnostics?: boolean;
  checksFailed?: number;
  checksPassed?: number;
  logTruncated?: boolean;
  usefulness?: 'useful' | 'not_useful' | 'unknown';
  taskOutcome?: 'completed' | 'incomplete' | 'unknown';
}

function metricsDirectory(): string {
  return process.env.REPOTWIN_METRICS_DIR || path.join(os.homedir(), '.repotwin', 'metrics');
}

function safeFile(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return !stat || (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
}

function configuration(): { dir: string; key: Buffer; enabled: boolean } | null {
  try {
    const dir = metricsDirectory();
    // An opt-in must already exist. Do not create or silently enable metrics.
    const parent = fs.lstatSync(path.dirname(dir), { throwIfNoEntry: false });
    if (!parent || !parent.isDirectory() || parent.isSymbolicLink()) return null;
    const directory = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!directory || !directory.isDirectory() || directory.isSymbolicLink()) return null;
    const file = path.join(dir, 'settings.json');
    if (!safeFile(file)) return null;
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof settings.enabled !== 'boolean' || typeof settings.key !== 'string' || !/^[0-9a-f]{64}$/i.test(settings.key)) return null;
    return { dir, key: Buffer.from(settings.key, 'hex'), enabled: settings.enabled };
  } catch { return null; }
}

export function localMetricsEnabled(): boolean {
  const config = configuration();
  if (!config?.enabled) return false;
  try { fs.accessSync(config.dir, fs.constants.W_OK); return true; } catch { return false; }
}

export function setLocalMetricsEnabled(enabled: boolean) {
  const existing = configuration();
  if (!enabled && !existing) return { enabled: false, localOnly: true };
  const dir = metricsDirectory();
  if (process.env.REPOTWIN_METRICS_DIR) {
    const parent = fs.lstatSync(path.dirname(dir));
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('Unsafe metrics directory parent.');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe metrics directory.');
  } else {
    ensureSafeDirectory(os.homedir(), '.repotwin/metrics');
  }
  const settingsPath = path.join(dir, 'settings.json');
  if (!safeFile(settingsPath)) throw new Error('Unsafe metrics settings file.');
  if (fs.existsSync(settingsPath) && !existing) throw new Error('Existing metrics settings are invalid; refusing to overwrite them.');
  const key = existing?.key ?? crypto.randomBytes(32);
  writeReportAtomically(settingsPath, JSON.stringify({ enabled, key: key.toString('hex') }) + '\n');
  return { enabled, localOnly: true, retentionDays: RETENTION_DAYS, note: enabled ? 'Collecting metadata for observed MCP calls only.' : 'Collection disabled; existing local records are retained until removed or retention cleanup runs.' };
}

export function projectMetricId(repo: string): string | undefined {
  const config = configuration();
  return config ? crypto.createHmac('sha256', config.key).update(repo).digest('hex').slice(0, 16) : undefined;
}

/** Only available while the user has opted into local metrics. */
export function enabledMetricsStorage(): { dir: string; pseudonym: (domain: string, value: string) => string } | null {
  const config = configuration();
  if (!config?.enabled) return null;
  return { dir: config.dir, pseudonym: (domain, value) => crypto.createHmac('sha256', config.key).update(domain).update('\0').update(value).digest('hex').slice(0, 24) };
}

export interface IdeMetric {
  source: 'codex' | 'cursor' | 'antigravity';
  kind: 'response_usage' | 'session_start' | 'session_end' | 'tool' | 'tool_failure' | 'task_start' | 'agent_response' | 'compaction' | 'model_invocation' | 'stop';
  time: string;
  eventId: string;
  sessionId?: string;
  taskId?: string;
  projectId?: string;
  toolCategory?: 'read' | 'write' | 'search' | 'shell' | 'mcp' | 'other';
  durationMs?: number;
  success?: boolean;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  contextTokens?: number;
  contextWindowTokens?: number;
}

const IDE_SOURCES = new Set(['codex', 'cursor', 'antigravity']);
const IDE_KINDS = new Set(['response_usage', 'session_start', 'session_end', 'tool', 'tool_failure', 'task_start', 'agent_response', 'compaction', 'model_invocation', 'stop']);
const IDE_CATEGORIES = new Set(['read', 'write', 'search', 'shell', 'mcp', 'other']);

export function recordIdeMetric(input: IdeMetric): boolean {
  const storage = enabledMetricsStorage();
  if (!storage || !IDE_SOURCES.has(input.source) || !IDE_KINDS.has(input.kind) || !/^[0-9a-f]{24}$/.test(input.eventId)) return false;
  try {
    const parsed = Date.parse(input.time);
    if (!Number.isFinite(parsed) || parsed > Date.now() + 60_000 || parsed < Date.now() - RETENTION_DAYS * 86400_000) return false;
    const date = new Date(parsed).toISOString();
    const target = path.join(storage.dir, `ide-${date.slice(0, 10)}.jsonl`);
    if (!safeFile(target) || (fs.statSync(target, { throwIfNoEntry: false })?.size ?? 0) >= MAX_DAILY_BYTES) return false;
    const record: Record<string, unknown> = { source: input.source, kind: input.kind, time: date, eventId: input.eventId };
    if (typeof input.sessionId === 'string' && /^[0-9a-f]{24}$/.test(input.sessionId)) record.sessionId = input.sessionId;
    if (typeof input.taskId === 'string' && /^[0-9a-f]{24}$/.test(input.taskId)) record.taskId = input.taskId;
    if (typeof input.projectId === 'string' && /^[0-9a-f]{16}$/.test(input.projectId)) record.projectId = input.projectId;
    if (input.toolCategory && IDE_CATEGORIES.has(input.toolCategory)) record.toolCategory = input.toolCategory;
    if (typeof input.success === 'boolean') record.success = input.success;
    for (const field of ['durationMs', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens', 'contextTokens', 'contextWindowTokens'] as const) {
      const value = input[field];
      if (Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 10_000_000_000) record[field] = value;
    }
    const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try { const stat = fs.fstatSync(fd); if (!stat.isFile() || stat.nlink !== 1) return false; fs.writeSync(fd, JSON.stringify(record) + '\n'); }
    finally { fs.closeSync(fd); }
    // Retention is checked during collection. Never delete unrelated files.
    try {
      const cutoff = Date.now() - RETENTION_DAYS * 86400_000;
      for (const name of fs.readdirSync(storage.dir)) {
        const match = /^ide-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
        if (match && Date.parse(`${match[1]}T00:00:00Z`) < cutoff && safeFile(path.join(storage.dir, name))) fs.unlinkSync(path.join(storage.dir, name));
      }
    } catch { /* retention can retry on a later event */ }
    return true;
  } catch { return false; }
}

export function summarizeIdeMetrics(days: number, selectedProject?: string) {
  const storage = enabledMetricsStorage();
  if (!storage) return { available: false, note: 'IDE metrics are disabled or unavailable.' };
  const since = Date.now() - days * 86400_000;
  const totals: Record<string, { events: number; sessions: number; inputTokens: number | null; cachedInputTokens: number | null; cacheWriteInputTokens: number | null; outputTokens: number | null; reasoningOutputTokens: number | null; compactions: number }> = {};
  const byDay: Record<string, Record<string, { events: number; inputTokens: number | null; outputTokens: number | null }>> = {};
  const byProject: Record<string, Record<string, { events: number; inputTokens: number | null; outputTokens: number | null }>> = {};
  const sessions: Record<string, Set<string>> = {};
  const tasks: Record<string, Set<string>> = {};
  const activity: Record<string, { byKind: Record<string, number>; toolCategories: Record<string, number>; identifiedTasks: number }> = {};
  const seen = new Set<string>();
  for (const name of fs.readdirSync(storage.dir).sort()) {
    const match = /^ide-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!match || Date.parse(`${match[1]}T23:59:59.999Z`) < since) continue;
    const file = path.join(storage.dir, name);
    if (!safeFile(file) || fs.statSync(file).size > MAX_DAILY_BYTES + 4096) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      try {
        const e = JSON.parse(line);
        if (!IDE_SOURCES.has(e.source) || !IDE_KINDS.has(e.kind) || !/^[0-9a-f]{24}$/.test(e.eventId) || seen.has(e.eventId) || Date.parse(e.time) < since) continue;
        if (selectedProject && e.projectId !== selectedProject) continue;
        seen.add(e.eventId);
        const t = totals[e.source] ??= { events: 0, sessions: 0, inputTokens: null, cachedInputTokens: null, cacheWriteInputTokens: null, outputTokens: null, reasoningOutputTokens: null, compactions: 0 };
        t.events++; if (e.kind === 'compaction') t.compactions++;
        const a = activity[e.source] ??= { byKind: {}, toolCategories: {}, identifiedTasks: 0 };
        a.byKind[e.kind] = (a.byKind[e.kind] ?? 0) + 1;
        if ((e.kind === 'tool' || e.kind === 'tool_failure') && IDE_CATEGORIES.has(e.toolCategory)) a.toolCategories[e.toolCategory] = (a.toolCategories[e.toolCategory] ?? 0) + 1;
        if (typeof e.taskId === 'string' && /^[0-9a-f]{24}$/.test(e.taskId)) { (tasks[e.source] ??= new Set()).add(e.taskId); a.identifiedTasks = tasks[e.source].size; }
        if (e.sessionId) { (sessions[e.source] ??= new Set()).add(e.sessionId); t.sessions = sessions[e.source].size; }
        const day = (byDay[e.time.slice(0, 10)] ??= {});
        const dayEntry = day[e.source] ??= { events: 0, inputTokens: null, outputTokens: null }; dayEntry.events++;
        const projectId = typeof e.projectId === 'string' && /^[0-9a-f]{16}$/.test(e.projectId) ? e.projectId : 'unknown';
        const safeProject = projectId in byProject || Object.keys(byProject).length < 50 ? projectId : 'other';
        const project = (byProject[safeProject] ??= {});
        const projectEntry = project[e.source] ??= { events: 0, inputTokens: null, outputTokens: null }; projectEntry.events++;
        if (e.kind === 'response_usage') for (const field of ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens'] as const) {
          if (Number.isSafeInteger(e[field]) && e[field] >= 0) t[field] = (t[field] ?? 0) + e[field];
        }
        if (e.kind === 'response_usage') for (const field of ['inputTokens', 'outputTokens'] as const) {
          if (Number.isSafeInteger(e[field]) && e[field] >= 0) { dayEntry[field] = (dayEntry[field] ?? 0) + e[field]; projectEntry[field] = (projectEntry[field] ?? 0) + e[field]; }
        }
      } catch { /* ignore malformed entries */ }
    }
  }
  return { available: true, projectId: selectedProject ?? null, bySource: totals, activity, byDay, byProject, note: 'Local IDE observations only; missing providers or token fields are unknown, not zero. Identified tasks depend on client-provided identifiers and do not establish complete coverage or task success. Project filtering uses exact workspace paths and can omit sessions with missing or different workspace roots. Codex usage comes from per-response local records, not a billing or subscription statement. Cached input is included in input; reasoning is included in output. Context-window snapshots are not total consumption. No causal token saving is inferred.' };
}

/** Record only allowlisted metadata. Metrics failures must not break MCP use. */
export function recordLocalMetric(event: LocalMetricEvent): boolean {
  const config = configuration();
  if (!config || !config.enabled || !EVENTS.has(event.tool)) return false;
  try {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const target = path.join(config.dir, `events-${day}.jsonl`);
    if (!safeFile(target)) return false;
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (stat && stat.size >= MAX_DAILY_BYTES) return false;
    // Construct a fresh allowlisted record; never serialize task text, paths,
    // source, diagnostics, command output or arbitrary client arguments.
    const record: Record<string, unknown> = {
      time: now.toISOString(), tool: event.tool, durationMs: Math.max(0, Math.round(event.durationMs)),
      returnedBytes: Math.max(0, Math.round(event.returnedBytes)), success: event.success,
      sessionId: event.sessionId
    };
    for (const key of ['projectId', 'taskId', 'snippetCount', 'scannedFiles', 'scannedBytes', 'coverageLimited', 'hasDiagnostics', 'checksFailed', 'checksPassed', 'logTruncated', 'usefulness', 'taskOutcome'] as const) {
      if (event[key] !== undefined) record[key] = event[key];
    }
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(target, flags, 0o600);
    try {
      const current = fs.fstatSync(fd);
      if (!current.isFile() || current.nlink !== 1) return false;
      fs.writeSync(fd, JSON.stringify(record) + '\n');
    } finally { fs.closeSync(fd); }
    try {
      const cutoff = now.getTime() - RETENTION_DAYS * 86400_000;
      for (const name of fs.readdirSync(config.dir)) {
        const match = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
        if (!match || Date.parse(`${match[1]}T00:00:00Z`) >= cutoff) continue;
        const old = path.join(config.dir, name);
        if (safeFile(old)) fs.unlinkSync(old);
      }
    } catch { /* recording succeeded; cleanup can be retried later */ }
    return true;
  } catch { return false; /* opt-in observability must not affect the agent workflow */ }
}

export function summarizeLocalMetrics(days: number, repo?: string) {
  const config = configuration();
  if (!config) return { enabled: false, localOnly: true, note: 'Metrics are disabled. No task data is sent remotely.' };
  const since = Date.now() - days * 86400_000;
  const selectedProject = repo ? projectMetricId(repo) : undefined;
  const byTool: Record<string, { calls: number; errors: number; returnedBytes: number; durationMs: number }> = {};
  const byDay: Record<string, { calls: number; errors: number; returnedBytes: number }> = {};
  const byProject: Record<string, { calls: number; errors: number; returnedBytes: number }> = {};
  const daysSeen = new Set<string>();
  const sessions = new Set<string>();
  const feedback = { useful: 0, not_useful: 0, unknown: 0, completed: 0, incomplete: 0 };
  let storageWritable = true;
  try { fs.accessSync(config.dir, fs.constants.W_OK); } catch { storageWritable = false; }
  let records = 0, coverageLimited = 0, followUpReads = 0, emptyContexts = 0, contextsWithDiagnostics = 0, snippetsReturned = 0;
  let projectGroupsLimited = false;
  for (const name of fs.readdirSync(config.dir).sort()) {
    const match = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!match || Date.parse(`${match[1]}T23:59:59.999Z`) < since) continue;
    const file = path.join(config.dir, name);
    if (!safeFile(file) || fs.statSync(file).size > MAX_DAILY_BYTES + 4096) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (!EVENTS.has(event.tool) || !Number.isFinite(Date.parse(event.time)) || Date.parse(event.time) < since) continue;
        if (selectedProject && event.projectId !== selectedProject) continue;
        records++; daysSeen.add(event.time.slice(0, 10)); if (event.sessionId) sessions.add(event.sessionId);
        const item = byTool[event.tool] ??= { calls: 0, errors: 0, returnedBytes: 0, durationMs: 0 };
        item.calls++; if (event.success !== true) item.errors++;
        item.returnedBytes += Number(event.returnedBytes) || 0; item.durationMs += Number(event.durationMs) || 0;
        const day = byDay[event.time.slice(0, 10)] ??= { calls: 0, errors: 0, returnedBytes: 0 };
        day.calls++; if (event.success !== true) day.errors++; day.returnedBytes += Number(event.returnedBytes) || 0;
        let id = typeof event.projectId === 'string' && /^[0-9a-f]{16}$/.test(event.projectId) ? event.projectId : 'unknown';
        if (!(id in byProject) && Object.keys(byProject).length >= 50) { id = 'other'; projectGroupsLimited = true; }
        const project = byProject[id] ??= { calls: 0, errors: 0, returnedBytes: 0 };
        project.calls++; if (event.success !== true) project.errors++; project.returnedBytes += Number(event.returnedBytes) || 0;
        if (event.coverageLimited) coverageLimited++;
        if (event.tool === 'repotwin_read_context_file') followUpReads++;
        if (event.tool === 'repotwin_task_context' && event.success) {
          if (event.snippetCount === 0) emptyContexts++;
          if (event.hasDiagnostics === true) contextsWithDiagnostics++;
          snippetsReturned += Number(event.snippetCount) || 0;
        }
        if (event.tool === 'repotwin_task_feedback') {
          if (event.usefulness === 'useful' || event.usefulness === 'not_useful' || event.usefulness === 'unknown') feedback[event.usefulness as 'useful' | 'not_useful' | 'unknown']++;
          if (event.taskOutcome === 'completed' || event.taskOutcome === 'incomplete') feedback[event.taskOutcome as 'completed' | 'incomplete']++;
        }
      } catch { /* ignore invalid records */ }
    }
  }
  return {
    enabled: config.enabled, localOnly: true, storageWritable, daysRequested: days, retentionDays: RETENTION_DAYS,
    projectId: selectedProject ?? null, observedDays: daysSeen.size, sessions: sessions.size, records,
    byTool, byDay, byProject, projectGroupsLimited, coverageLimited, followUpReads, emptyContexts, contextsWithDiagnostics, snippetsReturned, feedbackAgentReported: feedback,
    tokenUsage: null, tokenSavings: null, taskSuccessRate: null,
    limitations: 'Only calls to this MCP server are observed. Bytes are not provider tokens. Other IDE actions, task completeness, cache, cost and quota are not observed. Feedback is optional and agent-reported, not independent verification. 30-day retention and a 5 MiB/day file cap apply. The write-access check cannot guarantee a later write succeeds.'
  };
}
