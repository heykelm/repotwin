import fs from 'node:fs';
import crypto from 'node:crypto';
import { enabledMetricsStorage, projectMetricId, recordIdeMetric, IdeMetric } from '../mcp/local-metrics.js';

type ClientName = 'cursor' | 'antigravity';
const EVENTS: Record<ClientName, Record<string, IdeMetric['kind']>> = {
  cursor: { sessionStart: 'session_start', sessionEnd: 'session_end', beforeSubmitPrompt: 'task_start', afterAgentResponse: 'agent_response', stop: 'stop', postToolUse: 'tool', postToolUseFailure: 'tool_failure', preCompact: 'compaction' },
  antigravity: { SessionStart: 'session_start', PostToolUse: 'tool', PostInvocation: 'model_invocation', Stop: 'stop' }
};

function category(name: unknown): IdeMetric['toolCategory'] {
  if (typeof name !== 'string') return 'other';
  const value = name.toLowerCase().slice(0, 150);
  if (value.includes('mcp')) return 'mcp';
  if (/^(read|view|read_file|view_file|readfile)$/.test(value)) return 'read';
  if (/^(write|edit|write_file|edit_file|write_to_file|replace_file_content)$/.test(value)) return 'write';
  if (/^(grep|glob|search|search_files|find_by_name|grep_search)$/.test(value)) return 'search';
  if (/^(shell|bash|terminal|run_command|execute_command)$/.test(value)) return 'shell';
  return 'other';
}

export function observeIdeHook(client: ClientName, event: string, payload: unknown): boolean {
  const storage = enabledMetricsStorage();
  const kind = EVENTS[client]?.[event];
  if (!storage || !kind || !payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const data = payload as Record<string, unknown>;
  const session = client === 'cursor' ? data.session_id ?? data.conversation_id : data.conversationId;
  const workspaces = client === 'cursor' ? data.workspace_roots : data.workspacePaths;
  let projectId: string | undefined;
  if (Array.isArray(workspaces) && typeof workspaces[0] === 'string' && workspaces[0].length < 4096) {
    try { projectId = projectMetricId(fs.realpathSync(workspaces[0])); } catch { /* project is unavailable */ }
  }
  const metric: IdeMetric = {
    source: client, kind, time: new Date().toISOString(),
    eventId: storage.pseudonym('hook-event', crypto.randomUUID()),
    sessionId: typeof session === 'string' && session.length <= 200 ? storage.pseudonym(`session:${client}`, session) : undefined,
    projectId
  };
  if (client === 'cursor' && typeof data.generation_id === 'string' && data.generation_id.length <= 200) metric.taskId = storage.pseudonym('task:cursor', data.generation_id);
  if (kind === 'tool' || kind === 'tool_failure') {
    const toolCall = data.toolCall && typeof data.toolCall === 'object' ? data.toolCall as Record<string, unknown> : {};
    metric.toolCategory = category(client === 'cursor' ? data.tool_name : toolCall.name);
    if (client === 'cursor' && Number.isSafeInteger(data.duration) && Number(data.duration) >= 0) metric.durationMs = Number(data.duration);
    if (kind === 'tool_failure') metric.success = false;
    if (client === 'cursor' && kind === 'tool') metric.success = true;
    if (client === 'antigravity' && typeof data.error === 'string') metric.success = data.error.length === 0;
  }
  if (kind === 'session_end') {
    if (data.reason === 'completed') metric.success = true;
    if (data.reason === 'error' || data.reason === 'aborted') metric.success = false;
    if (Number.isSafeInteger(data.duration_ms) && Number(data.duration_ms) >= 0) metric.durationMs = Number(data.duration_ms);
  }
  if (kind === 'compaction') {
    if (Number.isSafeInteger(data.context_tokens) && Number(data.context_tokens) >= 0) metric.contextTokens = Number(data.context_tokens);
    if (Number.isSafeInteger(data.context_window_size) && Number(data.context_window_size) >= 0) metric.contextWindowTokens = Number(data.context_window_size);
  }
  return recordIdeMetric(metric);
}
