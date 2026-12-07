import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enabledMetricsStorage, projectMetricId, recordIdeMetric, IdeMetric } from '../mcp/local-metrics.js';
import { writeReportAtomically } from '../report/safe-storage.js';

const MAX_FILES = 10000;
const CHUNK = 1024 * 1024;
interface Cursor { dev: number; ino: number; offset: number; skipping?: boolean; lastSeen: number }
interface State { version: 1; activatedAt: number; files: Record<string, Cursor>; lastRunAt?: number; lastRecords?: number; lastErrors?: number; listingLimited?: boolean; skippedOversizedChunks?: number }

function filesUnder(root: string): { files: string[]; limited: boolean } {
  const files: string[] = []; let limited = false;
  function visit(folder: string, depth: number) {
    if (depth > 8 || files.length >= MAX_FILES) { limited = true; return; }
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= MAX_FILES) { limited = true; break; }
      const p = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(p, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(p);
    }
  }
  if (fs.existsSync(root)) {
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe session directory');
    visit(root, 0);
  }
  return { files, limited };
}

function readMetadata(file: string): { sessionId?: string; projectId?: string } {
  const storage = enabledMetricsStorage(); if (!storage) return {};
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const buffer = Buffer.alloc(256 * 1024); const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const end = buffer.indexOf(10); if (end < 0 || end >= size) return {};
      const data = JSON.parse(buffer.subarray(0, end).toString('utf8'));
      if (data.type !== 'session_meta' || !data.payload || typeof data.payload !== 'object') return {};
      const session = data.payload.session_id ?? data.payload.id;
      let projectId: string | undefined;
      if (typeof data.payload.cwd === 'string') {
        try { projectId = projectMetricId(fs.realpathSync(data.payload.cwd)); } catch { /* directory unavailable */ }
      }
      return { sessionId: typeof session === 'string' && session.length <= 200 ? storage.pseudonym('session:codex', session) : undefined, projectId };
    } finally { fs.closeSync(fd); }
  } catch { return {}; }
}

function loadState(file: string): State | null {
  try {
    const stat = fs.lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) return null;
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.version !== 1 || !Number.isFinite(state.activatedAt) || !state.files || typeof state.files !== 'object') return null;
    return state as State;
  } catch { return null; }
}

export function initializeCodexCollector(root = path.join(os.homedir(), '.codex', 'sessions')) {
  const storage = enabledMetricsStorage(); if (!storage) throw new Error('Local metrics are disabled.');
  const file = path.join(storage.dir, 'codex-cursors.json');
  if (fs.existsSync(file)) throw new Error('Codex collector already initialized; refusing to reset offsets.');
  const listing = filesUnder(root), now = Date.now();
  const state: State = { version: 1, activatedAt: now, files: {} };
  for (const name of listing.files) {
    const stat = fs.lstatSync(name); if (!stat.isFile() || stat.isSymbolicLink()) continue;
    state.files[storage.pseudonym('codex-file', name)] = { dev: stat.dev, ino: stat.ino, offset: stat.size, lastSeen: now };
  }
  writeReportAtomically(file, JSON.stringify(state) + '\n');
  return { initialized: true, existingFiles: listing.files.length, limited: listing.limited, historicalContentImported: false };
}

export function collectCodexMetrics(root = path.join(os.homedir(), '.codex', 'sessions')) {
  const storage = enabledMetricsStorage(); if (!storage) return { enabled: false, records: 0 };
  const statePath = path.join(storage.dir, 'codex-cursors.json');
  const state = loadState(statePath); if (!state) return { enabled: true, initialized: false, records: 0 };
  const listing = filesUnder(root); let records = 0, skippedOversizedChunks = 0, errors = 0;
  const now = Date.now();
  for (const file of listing.files) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); } catch { errors++; continue; }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const id = storage.pseudonym('codex-file', file);
    let cursor = state.files[id];
    if (!cursor) {
      // Do not import old history if a previously unseen old session is resumed.
      cursor = state.files[id] = { dev: stat.dev, ino: stat.ino, offset: stat.birthtimeMs >= state.activatedAt ? 0 : stat.size, lastSeen: now };
    } else if (cursor.dev !== stat.dev || cursor.ino !== stat.ino || cursor.offset > stat.size) {
      cursor = state.files[id] = { dev: stat.dev, ino: stat.ino, offset: stat.birthtimeMs >= state.activatedAt ? 0 : stat.size, lastSeen: now };
    }
    cursor.lastSeen = now;
    if (cursor.offset >= stat.size) continue;
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const current = fs.fstatSync(fd); if (!current.isFile() || current.dev !== cursor.dev || current.ino !== cursor.ino) continue;
        const buffer = Buffer.alloc(Math.min(CHUNK, current.size - cursor.offset));
        const read = fs.readSync(fd, buffer, 0, buffer.length, cursor.offset); let position = 0;
        if (cursor.skipping) {
          const end = buffer.indexOf(10);
          if (end < 0 || end >= read) { cursor.offset += read; continue; }
          position = end + 1; cursor.skipping = false;
          if (position === read) { cursor.offset += position; continue; }
        }
        const meta = readMetadata(file);
        while (position < read) {
          const end = buffer.indexOf(10, position);
          if (end < 0 || end >= read) {
            // Only skip an oversized line once the chunk is full. A short
            // final line may still be in the process of being written.
            if (position === 0 && read === CHUNK) { cursor.offset += read; cursor.skipping = true; skippedOversizedChunks++; }
            else cursor.offset += position;
            break;
          }
          const line = buffer.subarray(position, end).toString('utf8');
          if (line.includes('"token_usage_record"')) {
            let data: any;
            try { data = JSON.parse(line); } catch { position = end + 1; if (position === read) cursor.offset += position; continue; }
            const payload = data?.payload, usage = payload?.usage;
            const timestamp = Date.parse(data.timestamp);
            if (data.type === 'token_usage_record' && typeof payload?.response_id === 'string' && payload.response_id.length <= 200 && usage && typeof usage === 'object' && Number.isFinite(timestamp) && timestamp <= now + 60_000 && timestamp >= now - 30 * 86400_000 && (Number.isSafeInteger(usage.input_tokens) || Number.isSafeInteger(usage.output_tokens))) {
              const metric: IdeMetric = {
                source: 'codex', kind: 'response_usage', time: data.timestamp,
                eventId: storage.pseudonym('codex-response', `${payload.session_id ?? ''}:${payload.response_id}`),
                sessionId: meta.sessionId, projectId: meta.projectId,
                inputTokens: usage.input_tokens, cachedInputTokens: usage.cached_input_tokens,
                cacheWriteInputTokens: usage.cache_write_input_tokens, outputTokens: usage.output_tokens,
                reasoningOutputTokens: usage.reasoning_output_tokens
              };
              if (!recordIdeMetric(metric)) { cursor.offset += position; errors++; break; }
              records++;
            }
          }
          position = end + 1;
          if (position === read) cursor.offset += position;
        }
      } finally { fs.closeSync(fd); }
    } catch { errors++; }
  }
  for (const [id, cursor] of Object.entries(state.files)) if (now - cursor.lastSeen > 30 * 86400_000) delete state.files[id];
  state.lastRunAt = now; state.lastRecords = records; state.lastErrors = errors;
  state.listingLimited = listing.limited; state.skippedOversizedChunks = skippedOversizedChunks;
  writeReportAtomically(statePath, JSON.stringify(state) + '\n');
  return { enabled: true, initialized: true, records, filesScanned: listing.files.length, listingLimited: listing.limited, skippedOversizedChunks, errors };
}

export function codexCollectorStatus() {
  const storage = enabledMetricsStorage();
  if (!storage) return { initialized: false, note: 'Local metrics are disabled or unavailable.' };
  const state = loadState(path.join(storage.dir, 'codex-cursors.json'));
  if (!state) return { initialized: false, note: 'Codex collection has not been initialized.' };
  return { initialized: true, activatedAt: new Date(state.activatedAt).toISOString(), lastRunAt: state.lastRunAt ? new Date(state.lastRunAt).toISOString() : null, lastRecords: state.lastRecords ?? null, lastErrors: state.lastErrors ?? null, listingLimited: state.listingLimited ?? null, skippedOversizedChunks: state.skippedOversizedChunks ?? null, note: 'Last collector run only; client log format is not a stable public API.' };
}
