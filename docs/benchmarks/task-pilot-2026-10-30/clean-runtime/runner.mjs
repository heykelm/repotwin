#!/usr/bin/env node
// Experimental renderer adapter for the task pilot. Not a RepoTwin MCP integration.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sieveCommandOutput } from '../../../../dist/verification/compact-sieve.js';

const [action, mode, ...rest] = process.argv.slice(2);
const REQUIRED_NODE = '/Users/hmannai/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node';
if (process.version !== 'v24.22.1' || fs.realpathSync(process.execPath) !== fs.realpathSync(REQUIRED_NODE)) throw new Error('Pilot requires the pinned Node 24.22.1 runtime');
const root = process.cwd();
const logDir = path.join(root, '.pilot-logs');
const MAX_LOG_BYTES = 8 * 1024 * 1024;
function ensureLogs() { fs.mkdirSync(logDir, { mode: 0o700, recursive: true }); }
function nextRun() {
  ensureLogs();
  const names = fs.readdirSync(logDir).filter(x => /^run-\d+\.log$/.test(x));
  return names.length + 1;
}
function saveLog(run, output) {
  ensureLogs();
  const bytes = Buffer.from(output);
  const retained = bytes.subarray(0, MAX_LOG_BYTES);
  fs.writeFileSync(path.join(logDir, `run-${run}.log`), retained, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(path.join(logDir, 'latest'), String(run), { mode: 0o600 });
  return bytes.length > retained.length;
}
function appendAudit(record) {
  ensureLogs();
  fs.appendFileSync(path.join(logDir, 'audit.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 });
}
if (action === 'check') {
  if (!['normal', 'silent-failures', 'two-tier'].includes(mode)) throw new Error('Invalid mode');
  const run = nextRun();
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'test/pricing.test.mjs'], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1', CI: 'true' }
  });
  const output = `${child.stdout || ''}${child.stderr || ''}`;
  const truncated = saveLog(run, output);
  appendAudit({ action: 'check', mode, run, runtime: process.version, exitCode: child.status, outputBytes: Buffer.byteLength(output), retainedTruncated: truncated });
  let rendered = '';
  if (mode === 'normal') rendered = output;
  if (mode === 'silent-failures') {
    // Preserve every failure and summary line exactly; omit only successful case announcements.
    rendered = output.split('\n').filter(line => !/^\s*✔\s/u.test(line)).join('\n');
  }
  if (mode === 'two-tier') {
    const sieve = sieveCommandOutput(output, 'test', child.status === 0 ? 'passed' : 'failed');
    rendered = JSON.stringify({ run, status: child.status === 0 ? 'passed' : 'failed',
      summary: sieve.compactOutput, extractedFailures: sieve.failures,
      logHandle: run, retainedTruncated: truncated,
      getLog: `${REQUIRED_NODE} ${fileURLToPath(import.meta.url)} get-log ${run} <offset> <limit>` }, null, 2) + '\n';
  }
  fs.writeFileSync(path.join(logDir, `run-${run}.rendered.txt`), rendered, { mode: 0o600, flag: 'wx' });
  process.stdout.write(rendered);
  process.exit(child.status ?? 1);
} else if (action === 'get-log') {
  const run = Number(mode), offset = Number(rest[0] ?? 0), limit = Number(rest[1] ?? 80);
  if (![run, offset, limit].every(Number.isSafeInteger) || run < 1 || offset < 0 || limit < 1) throw new Error('Invalid page arguments');
  const safeLimit = Math.min(limit, 200);
  const log = fs.readFileSync(path.join(logDir, `run-${run}.log`), 'utf8');
  const lines = log.split('\n');
  const page = lines.slice(offset, offset + safeLimit);
  const text = page.join('\n');
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error('Page exceeds 64 KiB; request fewer lines');
  appendAudit({ action: 'get-log', run, offset, limit: safeLimit, returnedLines: page.length, returnedBytes: Buffer.byteLength(text) });
  process.stdout.write(JSON.stringify({ run, totalLines: lines.length, offset, returnedLines: page.length,
    nextOffset: offset + page.length < lines.length ? offset + page.length : null, log: text }, null, 2) + '\n');
} else {
  throw new Error('Usage: runner.mjs check MODE | get-log RUN OFFSET LIMIT');
}
