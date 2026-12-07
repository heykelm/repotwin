import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpServer } from '../src/mcp/server.js';

const directories: string[] = [];
afterEach(() => {
  delete process.env.REPOTWIN_METRICS_DIR;
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function connect(repo: string) {
  const server = createMcpServer(repo);
  const client = new Client({ name: 'metrics-test', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right), client.connect(left)]);
  return client;
}

function payload(result: Awaited<ReturnType<Client['callTool']>>): any {
  const content = result.content[0];
  if (!content || content.type !== 'text') throw new Error('Expected text');
  return JSON.parse(content.text);
}

describe('local opt-in MCP metrics', () => {
  it('records only local metadata, reports agent feedback separately, persists across sessions and can be disabled', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repotwin-metrics-'));
    directories.push(root);
    const repo = path.join(root, 'private-project-name'); fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'invoice.ts'), 'export const invoice = "SOURCE_PRIVATE_SENTINEL";\n');
    const metricDir = path.join(root, 'metrics');
    process.env.REPOTWIN_METRICS_DIR = metricDir;
    const client = await connect(repo);
    try {
      expect(payload(await client.callTool({ name: 'repotwin_metrics_report', arguments: {} })).enabled).toBe(false);
      expect(fs.existsSync(metricDir)).toBe(false);
      const declined = await client.callTool({ name: 'repotwin_metrics_control', arguments: { enabled: true } });
      expect(declined.isError).toBe(true);
      expect(payload(await client.callTool({ name: 'repotwin_metrics_control', arguments: { enabled: true, confirm: true } })).enabled).toBe(true);
      fs.writeFileSync(path.join(metricDir, 'events-2020-01-01.jsonl'), '{}\n');

      const task = payload(await client.callTool({ name: 'repotwin_task_context', arguments: { task: 'Fix invoice REQUEST_PRIVATE_SENTINEL', diagnostics: 'src/invoice.ts:1: DIAGNOSTIC_PRIVATE_SENTINEL' } }));
      expect(task.taskId).toEqual(expect.any(String));
      expect(fs.existsSync(path.join(metricDir, 'events-2020-01-01.jsonl'))).toBe(false);
      const page = await client.callTool({ name: 'repotwin_read_context_file', arguments: { path: 'src/invoice.ts', taskId: task.taskId } });
      expect(page.isError).not.toBe(true);
      const feedback = await client.callTool({ name: 'repotwin_task_feedback', arguments: { taskId: task.taskId, usefulness: 'useful', taskOutcome: 'completed' } });
      expect(payload(feedback)).toMatchObject({ accepted: true, recorded: true });
      const duplicate = await client.callTool({ name: 'repotwin_task_feedback', arguments: { taskId: task.taskId, usefulness: 'useful', taskOutcome: 'completed' } });
      expect(duplicate.isError).toBe(true);
      const report = payload(await client.callTool({ name: 'repotwin_metrics_report', arguments: { repoPath: repo, days: 7 } }));
      expect(report.enabled).toBe(true);
      expect(report.byTool.repotwin_task_context.calls).toBe(1);
      expect(report.byTool.repotwin_read_context_file.calls).toBe(1);
      expect(Object.keys(report.byDay)).toHaveLength(1);
      expect(report.byProject[report.projectId].calls).toBeGreaterThanOrEqual(3);
      expect(report.feedbackAgentReported.useful).toBe(1);
      expect(report.feedbackAgentReported.completed).toBe(1);
      expect(report.tokenUsage).toBeNull();
      expect(report.tokenSavings).toBeNull();
      expect(report.taskSuccessRate).toBeNull();
      const logFile = fs.readdirSync(metricDir).find(name => name.startsWith('events-'))!;
      const log = fs.readFileSync(path.join(metricDir, logFile), 'utf8');
      for (const sensitive of ['SOURCE_PRIVATE_SENTINEL', 'REQUEST_PRIVATE_SENTINEL', 'DIAGNOSTIC_PRIVATE_SENTINEL', 'invoice.ts', 'private-project-name', repo]) expect(log).not.toContain(sensitive);
      expect(fs.statSync(path.join(metricDir, logFile)).mode & 0o077).toBe(0);
      expect(fs.statSync(path.join(metricDir, 'settings.json')).mode & 0o077).toBe(0);
      expect(payload(await client.callTool({ name: 'repotwin_metrics_control', arguments: { enabled: false, confirm: true } })).enabled).toBe(false);
      await client.callTool({ name: 'repotwin_task_context', arguments: { task: 'invoice' } });
      expect(fs.readFileSync(path.join(metricDir, logFile), 'utf8')).toBe(log);
    } finally { await client.close(); }
    const next = await connect(repo);
    try {
      const report = payload(await next.callTool({ name: 'repotwin_metrics_report', arguments: {} }));
      expect(report.enabled).toBe(false);
      expect(report.byTool.repotwin_task_context.calls).toBe(1);
    } finally { await next.close(); }
  });
});
