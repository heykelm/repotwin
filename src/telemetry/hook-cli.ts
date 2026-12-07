import { observeIdeHook } from './ide-hook.js';

// Hook contract: always respond with {}, never block or modify an IDE action.
// Arbitrary input (which may contain prompts and code) is held only in memory;
// the observer persists only explicitly allowlisted scalar metadata.
const [client, event] = process.argv.slice(2);
let data = '', oversized = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  if (data.length + chunk.length > 1024 * 1024) { oversized = true; data = ''; return; }
  if (!oversized) data += chunk;
});
process.stdin.on('end', () => {
  try {
    if (!oversized && (client === 'cursor' || client === 'antigravity')) observeIdeHook(client, event, JSON.parse(data));
  } catch { /* telemetry must never interfere with the client */ }
  process.stdout.write('{}\n');
});
process.stdin.on('error', () => process.stdout.write('{}\n'));
