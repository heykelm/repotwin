import { defineConfig } from 'vitest/config';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export default defineConfig({
  test: {
    include: ['test/**/*.test.{js,mjs,cjs,ts,tsx}'],
    // Tests must never write to an opted-in developer's real metric store.
    env: { REPOTWIN_METRICS_DIR: path.join(os.tmpdir(), `repotwin-disabled-metrics-${crypto.randomUUID()}`) }
  }
});
