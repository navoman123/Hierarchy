/**
 * Evidence-Gated Swarm Distillation + Zero-LLM YAML `files[]` / `symbols[]` Staleness Pruner.
 *
 * - Distillation (CTIM-Rover safeguard): only distills verified worker outcomes
 *   (`verification.ok === true` with real `changedFiles`) into project memory notes,
 *   tagging them with `files: [...]` so they stay grounded and verifiable.
 * - Zero-LLM Staleness Pruning: inspects `notes/*.md` for YAML-style `files: [...]` and
 *   `symbols: [...]` metadata, verifies existence directly on disk against `projectRoot`,
 *   and archives notes whose referenced files or symbols were deleted/refactored away.
 */

import fs from 'node:fs';
import path from 'node:path';

function parseInlineList(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '');
  return cleaned
    .split(/[,;]/)
    .map((item) => item.trim().replace(/^['"`]+|['"`]+$/g, ''))
    .filter(Boolean);
}

/**
 * Extract `files: [...]` and `symbols: [...]` from either YAML frontmatter or inline metadata lines.
 */
export function extractNoteReferences(content) {
  const files = new Set();
  const symbols = new Set();
  const lines = String(content ?? '').split(/\r?\n/);

  for (const line of lines) {
    const filesMatch = /\bfiles\s*:\s*(\[[^\]]+\]|[^\n—–]+)$/i.exec(line) || /\bfiles\s*:\s*(\[[^\]]+\])/i.exec(line);
    if (filesMatch) {
      for (const f of parseInlineList(filesMatch[1])) {
        if (!f.includes(' ') && (f.includes('/') || /\.[a-z0-9]{1,6}$/i.test(f))) {
          files.add(f.replace(/\\/g, '/').replace(/^\.\//, ''));
        }
      }
    }
    const symMatch = /\bsymbols\s*:\s*(\[[^\]]+\]|[^\n—–]+)$/i.exec(line) || /\bsymbols\s*:\s*(\[[^\]]+\])/i.exec(line);
    if (symMatch) {
      for (const s of parseInlineList(symMatch[1])) {
        if (/^[A-Za-z_$][A-Za-z0-9_$.:]*$/.test(s)) {
          symbols.add(s);
        }
      }
    }
  }

  return { files: [...files], symbols: [...symbols] };
}

/**
 * Deterministically check `notes/*.md` against `projectRoot` with 0 LLM tokens.
 * Archives any unpinned note whose referenced `files[]` no longer exist on disk
 * or whose referenced `symbols[]` no longer appear in any of its referenced files.
 */
export function pruneStaleReferencedNotes({ memoryDir, projectRoot } = {}) {
  const result = { checked: 0, pruned: 0, staleNotes: [] };
  if (!memoryDir || !projectRoot || !fs.existsSync(projectRoot)) return result;
  const notesDir = path.join(memoryDir, 'notes');
  if (!fs.existsSync(notesDir)) return result;

  const archiveDir = path.join(memoryDir, 'archive');
  const entries = fs.readdirSync(notesDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const notePath = path.join(notesDir, entry.name);
    let content = '';
    try {
      content = fs.readFileSync(notePath, 'utf8');
    } catch {
      continue;
    }
    if (/\bpinned\s*:\s*true\b/i.test(content) || /\[pinned\]/i.test(content)) continue;

    const refs = extractNoteReferences(content);
    if (refs.files.length === 0 && refs.symbols.length === 0) continue;
    result.checked += 1;

    const missingFiles = [];
    const existingContents = [];
    for (const rel of refs.files) {
      const abs = path.resolve(projectRoot, rel);
      const rootResolved = path.resolve(projectRoot);
      if (abs !== rootResolved && !abs.startsWith(`${rootResolved}${path.sep}`)) continue;
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        missingFiles.push(rel);
      } else {
        try {
          existingContents.push(fs.readFileSync(abs, 'utf8'));
        } catch {
          // ignore unreadable
        }
      }
    }

    const missingSymbols = [];
    if (refs.symbols.length > 0 && existingContents.length > 0) {
      const combined = existingContents.join('\n');
      for (const sym of refs.symbols) {
        const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`\\b${escaped}\\b`);
        if (!re.test(combined)) missingSymbols.push(sym);
      }
    }

    const allFilesMissing = refs.files.length > 0 && missingFiles.length === refs.files.length;
    const allSymbolsMissing = refs.symbols.length > 0 && existingContents.length > 0 && missingSymbols.length === refs.symbols.length;

    if (allFilesMissing || allSymbolsMissing) {
      fs.mkdirSync(archiveDir, { recursive: true });
      const targetArchive = path.join(archiveDir, entry.name);
      const header = `<!-- pruned-stale: missingFiles=${JSON.stringify(missingFiles)} missingSymbols=${JSON.stringify(missingSymbols)} -->\n`;
      fs.writeFileSync(targetArchive, `${header}${content}`, 'utf8');
      fs.rmSync(notePath, { force: true });
      result.pruned += 1;
      result.staleNotes.push({
        note: `notes/${entry.name}`,
        archivedTo: `archive/${entry.name}`,
        missingFiles,
        missingSymbols,
      });
    }
  }

  return result;
}

/**
 * Evidence-gated post-swarm distillation: extracts up to 3 concise, verified lessons
 * ONLY from workers that passed deterministic verification with real changed files.
 */
export async function distillVerifiedSwarmRun({ memoryRepo, projectId, workers = [] } = {}) {
  const distilled = [];
  if (!memoryRepo || !projectId || typeof memoryRepo.recordLesson !== 'function') {
    return { distilledCount: 0, distilled };
  }

  const verifiedWorkers = workers.filter(
    (w) =>
      w &&
      w.status === 'done' &&
      w.verification &&
      w.verification.ok === true &&
      Array.isArray(w.verification.changedFiles) &&
      w.verification.changedFiles.length > 0 &&
      !w.verification.stallDetected &&
      !w.verification.specConflict,
  );

  for (const worker of verifiedWorkers.slice(0, 3)) {
    const files = worker.verification.changedFiles.slice(0, 4);
    const title = String(worker.taskTitle || 'Swarm task').replace(/\s+/g, ' ').trim().slice(0, 70);
    const detail = String(worker.summary || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const text = `Verified (${worker.modelFamily}) [${title}] files: [${files.join(', ')}] — ${detail}`;
    try {
      const recorded = await memoryRepo.recordLesson(projectId, {
        note: 'swarm-patterns',
        text,
        sourceLinks: files,
      });
      if (recorded && recorded.ok) {
        distilled.push({ taskId: worker.taskId, files, file: recorded.file });
      }
    } catch {
      // best-effort distillation never breaks a swarm
    }
  }

  return { distilledCount: distilled.length, distilled };
}
