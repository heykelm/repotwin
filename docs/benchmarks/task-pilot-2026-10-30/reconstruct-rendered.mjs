// Reconstructs v1 renderer stdout from saved per-run raw logs. Derived artifact;
// v1 prompts, traces, adapter and results remain unchanged.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sieveCommandOutput } from './sieve-snapshot.js';
const here = path.dirname(fileURLToPath(import.meta.url));
const helper = path.join(here, 'runner.mjs');
const results = JSON.parse(fs.readFileSync(path.join(here, 'results.json'), 'utf8'));
const outDir = path.join(here, 'rendered');
fs.mkdirSync(outDir, { recursive: true });
const analysis = [];
for (const call of results.calls) {
  let total = 0;
  for (const check of call.checks.filter(entry => entry.action === 'check')) {
    const raw = fs.readFileSync(path.join(here, 'logs', `${call.arm}-run-${check.run}.log`), 'utf8');
    let rendered;
    if (call.arm === 'normal') rendered = raw;
    else if (call.arm === 'silent-failures') rendered = raw.split('\n').filter(line => !/^\s*✔\s/u.test(line)).join('\n');
    else {
      const status = check.exitCode === 0 ? 'passed' : 'failed';
      const sieve = sieveCommandOutput(raw, 'test', status);
      rendered = JSON.stringify({ run: check.run, status, summary: sieve.compactOutput,
        extractedFailures: sieve.failures, logHandle: check.run,
        retainedTruncated: check.retainedTruncated,
        getLog: `node ${helper} get-log ${check.run} <offset> <limit>` }, null, 2) + '\n';
    }
    fs.writeFileSync(path.join(outDir, `${call.arm}-run-${check.run}.rendered.txt`), rendered);
    total += Buffer.byteLength(rendered);
  }
  analysis.push({ arm: call.arm, rawCheckOutputBytes: call.diagnosticBytes, reconstructedRenderedCheckBytes: total,
    note: 'Reconstructed from saved raw logs and unchanged v1 adapter; tool JSONL outputs were not retained.' });
}
fs.writeFileSync(path.join(here, 'rendered-analysis.json'), JSON.stringify(analysis, null, 2) + '\n');
console.log(JSON.stringify(analysis));
