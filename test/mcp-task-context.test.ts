import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpServer } from '../src/mcp/server.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

describe('MCP task context', () => {
  it('provides bounded task-specific context and safe follow-up pages without changing the repository', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'repotwin-task-'));
    directories.push(repo);
    execFileSync('git', ['init', '-q', repo]);
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.js\n');
    fs.writeFileSync(path.join(repo, 'src', 'billing.ts'), 'export function calculateInvoiceTotal() {\n  return 200;\n}\n');
    fs.writeFileSync(path.join(repo, 'src', 'other.ts'), 'export const other = true;\n');
    fs.writeFileSync(path.join(repo, '.env'), 'INVOICE_SECRET=do-not-return');
    fs.writeFileSync(path.join(repo, 'ignored.js'), 'calculateInvoiceTotal SECRET_IGNORED');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'repotwin-outside-'));
    directories.push(outside);
    fs.writeFileSync(path.join(outside, 'escaped.ts'), 'calculateInvoiceTotal SECRET_OUTSIDE');
    fs.symlinkSync(path.join(outside, 'escaped.ts'), path.join(repo, 'src', 'escaped.ts'));
    const before = fs.readFileSync(path.join(repo, 'src', 'billing.ts'), 'utf8');
    const server = createMcpServer(repo);
    const client = new Client({ name: 'task-context-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      expect(client.getInstructions()).toContain('repotwin_task_context');
      const tools = await client.listTools();
      expect(tools.tools.find(t => t.name === 'repotwin_task_context')?.annotations?.readOnlyHint).toBe(true);
      const response = await client.callTool({ name: 'repotwin_task_context', arguments: { task: 'Fix invoice total', diagnostics: 'src/billing.ts:2: incorrect total' } });
      expect(response.isError).not.toBe(true);
      const text = (response.content[0] as { text: string }).text;
      const result = JSON.parse(text);
      expect(result.snippets[0].path).toBe('src/billing.ts');
      expect(result.snippets[0].text).toContain('calculateInvoiceTotal');
      expect(text).not.toContain('SECRET_IGNORED');
      expect(text).not.toContain('SECRET_OUTSIDE');
      expect(text).not.toContain('INVOICE_SECRET');
      expect(result.note).toContain('No token or cost saving is measured');

      const page = await client.callTool({ name: 'repotwin_read_context_file', arguments: { path: 'src/billing.ts', startLine: 2, lineCount: 1 } });
      expect(JSON.parse((page.content[0] as { text: string }).text).text).toContain('return 200');
      for (const blocked of ['.env', 'ignored.js', 'src/escaped.ts', '../outside.ts']) {
        const result = await client.callTool({ name: 'repotwin_read_context_file', arguments: { path: blocked } });
        expect(result.isError).toBe(true);
      }
      expect(fs.readFileSync(path.join(repo, 'src', 'billing.ts'), 'utf8')).toBe(before);
    } finally { await client.close(); }
  });
});
