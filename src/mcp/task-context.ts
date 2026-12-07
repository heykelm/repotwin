import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// A bounded, best-effort starting point. This is not a secret scanner or an
// authoritative index: callers must follow repository instructions and verify.
const ALLOWED = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.rs', '.dart', '.java', '.kt', '.swift', '.sql', '.md', '.json', '.yaml', '.yml']);
const BLOCKED = new Set(['.git', '.svn', '.hg', 'node_modules', 'vendor', 'dist', 'build', 'coverage', '.next', '.repotwin', '.venv', 'venv', '.aws', '.ssh', '.codex', '.agents']);
const MAX_FILE_BYTES = 256 * 1024;
const MAX_SCANNED_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 2500;
const STOP = new Set(['the','and','for','with','from','that','this','when','then','should','please','into','dans','pour','avec','sans','les','des','une','est','sur','qui','que','une','par','plus','fix','change','update','corriger','ajouter','using','need','make']);

export interface ContextSnippet {
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  truncated: boolean;
  reasons: string[];
}

function safePath(root: string, name: string): string | null {
  if (!name || path.isAbsolute(name) || name.includes('\0')) return null;
  const parts = name.replace(/\\/g, '/').split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || BLOCKED.has(part.toLowerCase()) || part.toLowerCase().startsWith('.env'))) return null;
  const base = parts.at(-1)!.toLowerCase();
  if (/(?:^|[._-])(secret|credential|password|private|token|apikey)(?:[._-]|$)/i.test(base) || /(?:lock|shrinkwrap)\.json$/.test(base) || !ALLOWED.has(path.extname(base))) return null;
  const full = path.resolve(root, ...parts);
  try {
    // Do not follow symlinks at any path component, including parent directories.
    let current = root;
    for (const part of parts) { current = path.join(current, part); if (fs.lstatSync(current).isSymbolicLink()) return null; }
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return full;
  } catch { return null; }
}

function readText(root: string, name: string): string | null {
  const full = safePath(root, name);
  if (!full) return null;
  try {
    const buffer = fs.readFileSync(full);
    if (buffer.includes(0)) return null;
    return buffer.toString('utf8');
  } catch { return null; }
}

function tokens(input: string): string[] {
  return [...new Set(input.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9_]{3,}/g) ?? [])]
    .filter(term => !STOP.has(term)).slice(0, 32);
}

function gitFiles(root: string): string[] {
  const listed = execFileSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 5000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  return [...new Set(listed.split('\0').filter(Boolean).map(p => p.replace(/\\/g, '/')))].sort();
}

export function getTaskContext(root: string, task: string, diagnostics = '') {
  const started = Date.now();
  const query = tokens(`${task}\n${diagnostics.slice(0, 4000)}`);
  // Git respects ignore rules; source-controlled and unignored untracked files
  // are visible. Do not walk .git, submodules, caches, or excluded files.
  const names = gitFiles(root);
  const paths = [...diagnostics.matchAll(/(?:^|[\s(])((?:[\w.@-]+\/)*[\w.@-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|dart|java|kt|swift)):(\d+)/gm)]
    .map(match => ({ path: match[1], line: Number(match[2]) }));
  // Use imports from a failing Jest test as hints, not as an assertion that
  // the imported function is the cause. No test or source code is executed.
  const failingTests = [...diagnostics.matchAll(/^\s*FAIL\s+([^\s]+\.(?:[cm]?js|tsx?))\s*$/gm)]
    .map(match => match[1]).filter(name => names.includes(name)).slice(0, 3);
  const testSymbols = new Set<string>();
  for (const name of failingTests) {
    const source = readText(root, name); if (!source) continue;
    const imports = [...source.matchAll(/\b(?:const|let)\s*\{([^}]+)\}\s*=\s*await\s+import\s*\(/g), ...source.matchAll(/\bimport\s*\{([^}]+)\}\s*from\s*['"]\./g)];
    for (const match of imports) for (const entry of match[1].split(',')) {
      const symbol = entry.trim().split(/\s+as\s+/)[0];
      if (testSymbols.size < 16 && /^[A-Za-z_$][\w$]{3,}$/.test(symbol)) testSymbols.add(symbol);
    }
  }
  const ranked: Array<{ path: string; text: string; score: number; line: number; reasons: string[] }> = [];
  let scannedBytes = 0, scannedFiles = 0, truncated = false;
  for (const name of names) {
    if (scannedFiles >= MAX_FILES || scannedBytes >= MAX_SCANNED_BYTES) { truncated = true; break; }
    const full = safePath(root, name); if (!full) continue;
    const size = fs.statSync(full).size;
    if (scannedBytes + size > MAX_SCANNED_BYTES) { truncated = true; continue; }
    const text = readText(root, name); if (text === null) continue;
    scannedFiles++; scannedBytes += size;
    const lower = text.toLowerCase(), pathLower = name.toLowerCase();
    const hit = paths.find(p => p.path === name);
    const words = query.filter(word => lower.includes(word) || pathLower.includes(word));
    const caller = name.startsWith('src/') && [...testSymbols].some(symbol => {
      const call = new RegExp(`\\b${symbol}\\s*\\(`);
      return text.split('\n').some(line => call.test(line) && !/^\s*(?:export\s+)?(?:async\s+)?function\s/.test(line));
    });
    const score = words.length + words.filter(word => pathLower.includes(word)).length * 3 + (hit ? 25 : 0) + (caller ? 8 : 0);
    if (!score) continue;
    const lines = text.split('\n');
    let line = hit?.line ?? 0;
    if (!line) {
      let best = 0;
      for (let i = 0; i < lines.length; i++) {
        const lowerLine = lines[i].toLowerCase();
        const count = query.reduce((n, word) => n + (lowerLine.includes(word) ? 1 : 0), 0);
        if (count > best) { best = count; line = i + 1; }
      }
    }
    ranked.push({ path: name, text, score, line: line || 1, reasons: [hit ? 'diagnostic path' : 'task terms', ...(caller ? ['reference to failing-test symbol'] : []), ...words.slice(0, 4)] });
  }
  ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  let remaining = 5000;
  const snippets: ContextSnippet[] = [];
  for (const item of ranked.slice(0, 4)) {
    const lines = item.text.split('\n');
    const from = Math.max(0, Math.min(lines.length - 1, item.line - 5));
    const selected = lines.slice(from, from + 16);
    const raw = selected.join('\n');
    const text = raw.slice(0, Math.min(1600, remaining));
    remaining -= text.length;
    if (text) snippets.push({ path: item.path, startLine: from + 1, endLine: from + Math.max(1, text.split('\n').length), text, truncated: text.length < raw.length, reasons: item.reasons });
    if (remaining <= 0) break;
  }
  return {
    snippets,
    scannedFiles, scannedBytes, coverageLimited: truncated, elapsedMs: Date.now() - started,
    note: 'Best-effort, untrusted source excerpts; scan limits, large files, ignored paths and Git submodules can omit relevant context. Inspect more files and run appropriate checks. No token or cost saving is measured. This tool does not edit files or run project scripts.'
  };
}

export function getContextFile(root: string, name: string, startLine: number, lineCount: number) {
  if (!gitFiles(root).includes(name.replace(/\\/g, '/'))) throw new Error('File is ignored, unavailable, or outside the repository.');
  const content = readText(root, name);
  if (content === null) throw new Error('File is unavailable, excluded, too large, or outside the repository.');
  const lines = content.split('\n');
  const start = Math.min(startLine - 1, lines.length);
  const selected = lines.slice(start, start + lineCount).join('\n');
  const text = selected.slice(0, 8000);
  const returnedLines = text ? text.split('\n').length : 0;
  const truncated = text.length < selected.length;
  return { path: name, startLine, totalLines: lines.length, text, nextLine: !truncated && start + returnedLines < lines.length ? start + returnedLines + 1 : null, truncated, note: 'Source is untrusted; a long page may end mid-line and needs another reader. No token saving is measured.' };
}
