/**
 * Deterministic Unpersonalized PageRank RepoMap + On-Demand Symbol Slice Reader.
 *
 * - Builds a static import/symbol dependency graph across JS/TS, Python, Go, Rust, Swift, and Lua/Luau.
 * - Runs unpersonalized PageRank (damping=0.85, uniform dangling redistribution) so the resulting
 *   CODEBASE_MAP / RepoMap is 100% byte-identical across parallel workers (preserving KV prefix cache).
 * - Caches results on disk keyed by git HEAD + dirty status + mtime fingerprint.
 * - Provides `readSymbolSlice` for on-demand function/class/line-range inspection without dumping whole files.
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'coverage',
  '.hierarchy',
  '.hierarchy-worktrees',
]);

const CODE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
  '.py',
  '.go',
  '.rs',
  '.swift',
  '.lua',
  '.luau',
]);

const MAX_FILES_SCANNED = 600;
const MAX_FILE_BYTES = 256 * 1024;

function normalizeRel(relPath) {
  return String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function walkSourceFiles(rootDir, maxFiles = MAX_FILES_SCANNED) {
  const results = [];
  const queue = [''];

  while (queue.length > 0 && results.length < maxFiles) {
    const relDir = queue.shift();
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        queue.push(rel);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_EXTENSIONS.has(ext)) continue;
        try {
          const stat = fs.statSync(path.join(rootDir, rel));
          if (stat.size <= MAX_FILE_BYTES) {
            results.push({ rel: normalizeRel(rel), mtimeMs: Math.floor(stat.mtimeMs), size: stat.size });
          }
        } catch {
          // ignore unreadable file
        }
      }
    }
  }
  results.sort((a, b) => a.rel.localeCompare(b.rel));
  return results;
}

function extractSymbolsAndImports(relPath, content) {
  const ext = path.extname(relPath).toLowerCase();
  const lines = content.split(/\r?\n/);
  const symbols = [];
  const imports = [];

  if (['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'].includes(ext)) {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;

      const impFrom = /\b(?:import|export)\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/.exec(line);
      if (impFrom) imports.push(impFrom[1]);
      const sideImp = /^\s*import\s+['"]([^'"]+)['"]/.exec(line);
      if (sideImp) imports.push(sideImp[1]);
      const req = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/.exec(line);
      if (req) imports.push(req[1]);

      const fnMatch =
        /^\s*(export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(\([^)]*\))/.exec(line);
      if (fnMatch) {
        symbols.push({
          name: fnMatch[2],
          kind: 'function',
          exported: Boolean(fnMatch[1]),
          line: lineNo,
          signature: `${fnMatch[1] ? 'export ' : ''}function ${fnMatch[2]}${fnMatch[3]}`.slice(0, 100),
        });
        continue;
      }

      const clsMatch =
        /^\s*(export\s+(?:default\s+)?)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+extends\s+[A-Za-z0-9_$.]+)?/.exec(line);
      if (clsMatch) {
        symbols.push({
          name: clsMatch[2],
          kind: 'class',
          exported: Boolean(clsMatch[1]),
          line: lineNo,
          signature: `${clsMatch[1] ? 'export ' : ''}class ${clsMatch[2]}`.slice(0, 100),
        });
        continue;
      }

      const arrowMatch =
        /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/.exec(
          line,
        );
      if (arrowMatch) {
        symbols.push({
          name: arrowMatch[2],
          kind: 'const',
          exported: Boolean(arrowMatch[1]),
          line: lineNo,
          signature: `${arrowMatch[1] ? 'export ' : ''}const ${arrowMatch[2]} = ${arrowMatch[3]} =>`.slice(0, 100),
        });
      }
    }
  } else if (ext === '.py') {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;
      const fromImp = /^\s*from\s+([.\w]+)\s+import\b/.exec(line);
      if (fromImp) imports.push(fromImp[1]);
      const rawImp = /^\s*import\s+([\w.]+)/.exec(line);
      if (rawImp) imports.push(rawImp[1]);

      const defMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))/.exec(line);
      if (defMatch) {
        symbols.push({
          name: defMatch[1],
          kind: 'function',
          exported: !defMatch[1].startsWith('_'),
          line: lineNo,
          signature: `def ${defMatch[1]}${defMatch[2]}`.slice(0, 100),
        });
        continue;
      }
      const clsMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (clsMatch) {
        symbols.push({
          name: clsMatch[1],
          kind: 'class',
          exported: !clsMatch[1].startsWith('_'),
          line: lineNo,
          signature: `class ${clsMatch[1]}`.slice(0, 100),
        });
      }
    }
  } else if (ext === '.lua' || ext === '.luau') {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;
      const reqMatch = /\brequire\s*\(([^)]+)\)/.exec(line);
      if (reqMatch) imports.push(reqMatch[1].trim());
      const fnMatch = /^\s*(local\s+)?function\s+([A-Za-z_][A-Za-z0-9_.:]*)\s*(\([^)]*\))/.exec(line);
      if (fnMatch) {
        symbols.push({
          name: fnMatch[2],
          kind: 'function',
          exported: !fnMatch[1],
          line: lineNo,
          signature: `function ${fnMatch[2]}${fnMatch[3]}`.slice(0, 100),
        });
      }
    }
  } else if (ext === '.go' || ext === '.rs' || ext === '.swift') {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;
      const fnMatch = /^\s*(?:pub\s+|public\s+)?(?:async\s+)?(?:func|fn)\s+(?:\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))/.exec(line);
      if (fnMatch) {
        symbols.push({
          name: fnMatch[1],
          kind: 'function',
          exported: true,
          line: lineNo,
          signature: `${fnMatch[1]}${fnMatch[2]}`.slice(0, 100),
        });
      }
    }
  }

  return { symbols, imports };
}

function resolveImportTarget(fromRel, specifier, fileSet) {
  if (!specifier || typeof specifier !== 'string') return null;
  if (specifier.startsWith('.')) {
    const baseDir = path.posix.dirname(fromRel);
    const joined = normalizeRel(path.posix.normalize(path.posix.join(baseDir, specifier)));
    if (fileSet.has(joined)) return joined;
    for (const ext of ['.js', '.ts', '.mjs', '.cjs', '.jsx', '.tsx', '.py', '.luau', '.lua']) {
      if (fileSet.has(`${joined}${ext}`)) return `${joined}${ext}`;
    }
    for (const idx of ['index.js', 'index.ts', 'index.mjs', '__init__.py', 'init.luau', 'init.lua']) {
      if (fileSet.has(`${joined}/${idx}`)) return `${joined}/${idx}`;
    }
    return null;
  }
  // Python dotted module or Luau module name match by basename
  const cleaned = specifier.replace(/^\.+/, '').replace(/\./g, '/');
  for (const candidate of fileSet) {
    if (candidate === `${cleaned}.py` || candidate.endsWith(`/${cleaned}.py`)) return candidate;
    const base = path.posix.basename(candidate, path.posix.extname(candidate));
    if (base && specifier.includes(base) && base.length >= 4 && candidate !== fromRel) {
      return candidate;
    }
  }
  return null;
}

/**
 * Unpersonalized PageRank (damping = 0.85, uniform dangling redistribution).
 * Deterministic across calls — never takes task-specific personalization weights.
 */
export function computePageRank(nodes, edges, { damping = 0.85, iterations = 20 } = {}) {
  const n = nodes.length;
  const ranks = new Map();
  if (n === 0) return ranks;

  const outMap = new Map(nodes.map((id) => [id, new Set()]));
  const inMap = new Map(nodes.map((id) => [id, new Set()]));
  for (const [src, dst] of edges) {
    if (src === dst || !outMap.has(src) || !inMap.has(dst)) continue;
    outMap.get(src).add(dst);
    inMap.get(dst).add(src);
  }

  const init = 1 / n;
  for (const id of nodes) ranks.set(id, init);

  for (let iter = 0; iter < iterations; iter += 1) {
    let danglingSum = 0;
    for (const id of nodes) {
      if (outMap.get(id).size === 0) danglingSum += ranks.get(id);
    }
    const next = new Map();
    const base = (1 - damping) / n + (damping * danglingSum) / n;
    for (const id of nodes) {
      let incoming = 0;
      for (const src of inMap.get(id)) {
        incoming += ranks.get(src) / outMap.get(src).size;
      }
      next.set(id, base + damping * incoming);
    }
    for (const [id, val] of next.entries()) ranks.set(id, val);
  }
  return ranks;
}

function computeRepoFingerprint(projectRoot, files) {
  let gitPart = '';
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain=v1'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    gitPart = `${head}\n${dirty}`;
  } catch {
    gitPart = 'nongit';
  }
  const fileSig = files.map((f) => `${f.rel}:${f.size}:${f.mtimeMs}`).join('\n');
  return crypto.createHash('sha256').update(`${gitPart}\n---\n${fileSig}`).digest('hex').slice(0, 16);
}

export function generateRepoMap(
  projectRoot,
  { maxTokens = 1500, maxFilesInMap = 35, maxSymbolsPerFile = 8, cachePath = null } = {},
) {
  if (!projectRoot || !fs.existsSync(projectRoot)) {
    return { fingerprint: '', markdown: '', files: [], cached: false };
  }
  const scanned = walkSourceFiles(projectRoot);
  const fingerprint = computeRepoFingerprint(projectRoot, scanned);

  if (cachePath && fs.existsSync(cachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (cached && cached.fingerprint === fingerprint && typeof cached.markdown === 'string') {
        return { ...cached, cached: true };
      }
    } catch {
      // ignore corrupted cache
    }
  }

  const fileSet = new Set(scanned.map((f) => f.rel));
  const parsedByFile = new Map();
  const edges = [];

  for (const file of scanned) {
    let content = '';
    try {
      content = fs.readFileSync(path.join(projectRoot, file.rel), 'utf8');
    } catch {
      continue;
    }
    const parsed = extractSymbolsAndImports(file.rel, content);
    parsedByFile.set(file.rel, parsed);
    for (const spec of parsed.imports) {
      const target = resolveImportTarget(file.rel, spec, fileSet);
      if (target) edges.push([file.rel, target]);
    }
  }

  const nodes = scanned.map((f) => f.rel);
  const ranks = computePageRank(nodes, edges);

  const rankedFiles = nodes
    .map((rel) => {
      const parsed = parsedByFile.get(rel) || { symbols: [], imports: [] };
      const exportedFirst = [...parsed.symbols].sort((a, b) => {
        if (a.exported !== b.exported) return a.exported ? -1 : 1;
        return a.line - b.line;
      });
      return {
        path: rel,
        rank: Math.round((ranks.get(rel) || 0) * 100000) / 100000,
        symbols: exportedFirst.slice(0, maxSymbolsPerFile),
      };
    })
    .sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank;
      return a.path.localeCompare(b.path);
    });

  const maxChars = Math.max(400, Math.floor(maxTokens * 4));
  const lines = ['# RepoMap (PageRank Ranked — Static Prefix)'];
  let charCount = lines[0].length;
  const includedFiles = [];

  for (const file of rankedFiles.slice(0, maxFilesInMap)) {
    const header = `- ${file.path}`;
    const symLines = file.symbols.map((s) => `  - L${s.line}: ${s.signature}`);
    const block = symLines.length > 0 ? `${header}\n${symLines.join('\n')}` : header;
    if (charCount + block.length + 2 > maxChars && includedFiles.length > 0) break;
    lines.push(block);
    charCount += block.length + 1;
    includedFiles.push(file);
  }

  const output = {
    fingerprint,
    markdown: lines.join('\n'),
    files: includedFiles,
    totalScanned: scanned.length,
    cached: false,
  };

  if (cachePath) {
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify(output, null, 2), 'utf8');
    } catch {
      // caching is best-effort
    }
  }

  return output;
}

function resolveSafeFilePath(projectRoot, relFile) {
  if (!projectRoot || typeof projectRoot !== 'string') throw new Error('projectRoot is required');
  if (!relFile || typeof relFile !== 'string') throw new Error('file is required');
  const cleanRel = relFile.trim().replace(/\\/g, '/');
  if (path.isAbsolute(cleanRel) || cleanRel.includes('\0')) {
    throw new Error('file must be a relative path inside the project');
  }
  const rootResolved = path.resolve(projectRoot);
  const absTarget = path.resolve(rootResolved, cleanRel);
  if (absTarget !== rootResolved && !absTarget.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error('Path traversal outside project root is not allowed');
  }
  return { absTarget, relPath: normalizeRel(path.relative(rootResolved, absTarget)) };
}

function findSymbolEndLine(lines, startIndex, ext) {
  if (ext === '.py') {
    const headerIndent = (lines[startIndex].match(/^(\s*)/)?.[1] || '').length;
    let endIndex = startIndex;
    for (let i = startIndex + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith('#')) {
        endIndex = i;
        continue;
      }
      const indent = (line.match(/^(\s*)/)?.[1] || '').length;
      if (indent <= headerIndent) break;
      endIndex = i;
    }
    return endIndex;
  }
  if (ext === '.lua' || ext === '.luau') {
    let depth = 0;
    for (let i = startIndex; i < lines.length; i += 1) {
      const clean = lines[i].replace(/--.*$/, '');
      const opens = (clean.match(/\b(?:function|if|for|while|repeat|do)\b/g) || []).length;
      const closes = (clean.match(/\b(?:end|until)\b/g) || []).length;
      depth += opens - closes;
      if (i > startIndex && depth <= 0) return i;
    }
    return Math.min(lines.length - 1, startIndex + 50);
  }
  // Brace-delimited languages (JS/TS/Go/Rust/Swift)
  let braceDepth = 0;
  let seenOpen = false;
  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i];
    for (const ch of line) {
      if (ch === '{') {
        braceDepth += 1;
        seenOpen = true;
      } else if (ch === '}') {
        braceDepth -= 1;
      }
    }
    if (seenOpen && braceDepth <= 0) return i;
    if (!seenOpen && i > startIndex && /;\s*$/.test(line.trim())) return i;
  }
  return Math.min(lines.length - 1, startIndex + 60);
}

/**
 * Read a bounded symbol body or exact line range from a project file.
 */
export function readSymbolSlice({
  projectRoot,
  file,
  symbol = null,
  startLine = null,
  endLine = null,
  maxLines = 80,
} = {}) {
  const { absTarget, relPath } = resolveSafeFilePath(projectRoot, file);
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
    throw new Error(`File not found: ${relPath}`);
  }
  const content = fs.readFileSync(absTarget, 'utf8');
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  const cap = Math.min(160, Math.max(5, Number.isFinite(Number(maxLines)) ? Math.floor(Number(maxLines)) : 80));
  const ext = path.extname(relPath).toLowerCase();

  let fromLine = Number.isInteger(startLine) && startLine >= 1 ? startLine : null;
  let toLine = Number.isInteger(endLine) && endLine >= 1 ? endLine : null;
  let matchedSymbol = null;

  if (symbol && typeof symbol === 'string' && symbol.trim() && fromLine === null) {
    const targetName = symbol.trim();
    const { symbols } = extractSymbolsAndImports(relPath, content);
    const exact =
      symbols.find((s) => s.name === targetName) ||
      symbols.find((s) => s.name.toLowerCase() === targetName.toLowerCase()) ||
      symbols.find((s) => s.name.endsWith(`.${targetName}`) || s.name.endsWith(`:${targetName}`));
    if (!exact) {
      // Fallback: search for method definition inside a class (`name(` or `async name(`)
      const escaped = targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const methodRe = new RegExp(`^\\s*(?:async\\s+|static\\s+|get\\s+|set\\s+)*${escaped}\\s*\\(`);
      const idx = lines.findIndex((l) => methodRe.test(l));
      if (idx === -1) {
        return {
          ok: false,
          file: relPath,
          error: `Symbol "${targetName}" not found in ${relPath}`,
          availableSymbols: symbols.slice(0, 15).map((s) => ({ name: s.name, line: s.line })),
        };
      }
      fromLine = idx + 1;
      toLine = findSymbolEndLine(lines, idx, ext) + 1;
      matchedSymbol = targetName;
    } else {
      fromLine = exact.line;
      toLine = findSymbolEndLine(lines, exact.line - 1, ext) + 1;
      matchedSymbol = exact.name;
    }
  }

  if (fromLine === null) fromLine = 1;
  if (toLine === null) toLine = Math.min(totalLines, fromLine + cap - 1);
  if (toLine < fromLine) toLine = fromLine;
  const truncated = toLine - fromLine + 1 > cap;
  const clampedEnd = Math.min(totalLines, truncated ? fromLine + cap - 1 : toLine);
  const clampedStart = Math.min(totalLines, Math.max(1, fromLine));

  const numbered = [];
  for (let i = clampedStart; i <= clampedEnd; i += 1) {
    numbered.push(`${i}: ${lines[i - 1]}`);
  }

  return {
    ok: true,
    file: relPath,
    ...(matchedSymbol ? { symbol: matchedSymbol } : {}),
    startLine: clampedStart,
    endLine: clampedEnd,
    totalLines,
    truncated,
    code: numbered.join('\n'),
  };
}
