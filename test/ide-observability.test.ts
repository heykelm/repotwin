import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setLocalMetricsEnabled, summarizeIdeMetrics } from '../src/mcp/local-metrics.js';
import { initializeCodexCollector, collectCodexMetrics } from '../src/telemetry/codex-collector.js';
import { observeIdeHook } from '../src/telemetry/ide-hook.js';
import { writeMetricsDashboard } from '../src/telemetry/dashboard.js';

describe('local IDE observability', () => {
  it('starts at the current offset, deduplicates usage and excludes sensitive content', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repotwin-ide-test-'));
    const prior = process.env.REPOTWIN_METRICS_DIR;
    process.env.REPOTWIN_METRICS_DIR = path.join(root, 'metrics');
    try {
      setLocalMetricsEnabled(true);
      const sessions = path.join(root, 'sessions'); fs.mkdirSync(sessions);
      const project = path.join(root, 'project'); fs.mkdirSync(project);
      const log = path.join(sessions, 'session.jsonl');
      const usage = (response_id: string) => JSON.stringify({ type: 'token_usage_record', timestamp: new Date().toISOString(), payload: { response_id, session_id: 'session', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5, reasoning_output_tokens: 2 } } }) + '\n';
      fs.writeFileSync(log, JSON.stringify({ type: 'session_meta', payload: { id: 'session', cwd: project, secret: 'PRIVATE_SENTINEL' } }) + '\n' + usage('historical'));
      expect(initializeCodexCollector(sessions).historicalContentImported).toBe(false);
      expect(collectCodexMetrics(sessions).records).toBe(0);
      fs.appendFileSync(log, usage('new') + usage('new') + JSON.stringify({ type: 'message', secret: 'PRIVATE_SENTINEL' }) + '\n');
      expect(collectCodexMetrics(sessions).records).toBe(2);
      expect(collectCodexMetrics(sessions).records).toBe(0);
      const half = usage('partial'); const split = Math.floor(half.length / 2);
      fs.appendFileSync(log, half.slice(0, split));
      expect(collectCodexMetrics(sessions).records).toBe(0);
      fs.appendFileSync(log, half.slice(split));
      expect(collectCodexMetrics(sessions).records).toBe(1);
      expect(observeIdeHook('cursor', 'preCompact', { session_id: 's', context_tokens: 500, prompt: 'PRIVATE_SENTINEL', workspace_roots: [project] })).toBe(true);
      expect(observeIdeHook('antigravity', 'PostToolUse', { conversationId: 's', workspacePaths: [project], toolCall: { name: 'view_file', args: { content: 'PRIVATE_SENTINEL' } } })).toBe(true);
      expect(observeIdeHook('cursor', 'beforeSubmitPrompt', { conversation_id: 's', generation_id: 'task-one', prompt: 'PRIVATE_SENTINEL' })).toBe(true);
      expect(observeIdeHook('cursor', 'postToolUseFailure', { conversation_id: 's', generation_id: 'task-one', tool_name: 'Shell', error: 'PRIVATE_SENTINEL' })).toBe(true);
      const summary = summarizeIdeMetrics(7);
      expect(summary.bySource?.codex.inputTokens).toBe(200);
      expect(summary.bySource?.codex.cachedInputTokens).toBe(80);
      expect(summary.bySource?.cursor.inputTokens).toBeNull();
      expect(summary.bySource?.cursor.compactions).toBe(1);
      expect(summary.activity?.cursor.identifiedTasks).toBe(1);
      expect(summary.activity?.cursor.byKind.tool_failure).toBe(1);
      expect(summary.activity?.cursor.toolCategories.shell).toBe(1);
      const dashboard = writeMetricsDashboard();
      expect(dashboard).toBeTruthy();
      const html = fs.readFileSync(dashboard!, 'utf8');
      expect(html).toContain('Observatoire des activités IA');
      expect(html).toContain('tool_failure');
      expect(html).not.toContain('PRIVATE_SENTINEL');
      expect(html).not.toContain(project);
      const elements: Record<string, any> = {};
      for (const id of ['period', 'updated', 'cards', 'tokens', 'events', 'sources']) elements[id] = { value: '7', innerHTML: '', textContent: '', addEventListener: () => {} };
      const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1];
      expect(script).toBeTruthy();
      vm.runInNewContext(script!, { document: { getElementById: (id: string) => elements[id] }, Intl, Date });
      expect(elements.tokens.innerHTML).toContain('<svg');
      expect(elements.events.innerHTML).toContain('<svg');
      expect(elements.sources.innerHTML).toContain('Antigravity');
      for (const file of fs.readdirSync(process.env.REPOTWIN_METRICS_DIR!)) {
        const contents = fs.readFileSync(path.join(process.env.REPOTWIN_METRICS_DIR!, file), 'utf8');
        expect(contents).not.toContain('PRIVATE_SENTINEL');
        expect(contents).not.toContain(project);
      }
    } finally {
      if (prior === undefined) delete process.env.REPOTWIN_METRICS_DIR; else process.env.REPOTWIN_METRICS_DIR = prior;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
