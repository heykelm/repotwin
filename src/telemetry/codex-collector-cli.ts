import { collectCodexMetrics, initializeCodexCollector } from './codex-collector.js';
import { writeMetricsDashboard } from './dashboard.js';

try {
  const result = process.argv[2] === '--initialize' ? initializeCodexCollector() : collectCodexMetrics();
  // A display failure must not interfere with collection or print private paths.
  try { writeMetricsDashboard(); } catch { /* retried on a later run */ }
  process.stdout.write(JSON.stringify(result) + '\n');
} catch {
  // Do not print raw paths or IDE contents to service logs.
  process.stdout.write(JSON.stringify({ error: 'collector_unavailable' }) + '\n');
  process.exitCode = 1;
}
