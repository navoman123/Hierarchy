import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { MemoryRepo } from '../server/memory/memory_repo.js';
import { INSTRUCTIONS, TOOL_DEFINITIONS, handleToolCall } from '../server/mcp/hierarchy_mcp.js';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hierarchy-sem-cleanup-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('hierarchy_mcp instructions and dream schema expose semantic cleanup workflow', () => {
  assert.match(INSTRUCTIONS, /semanticCleanupRecommended/);
  assert.match(INSTRUCTIONS, /markSemanticCleanupDone/);

  const dreamTool = TOOL_DEFINITIONS.find((t) => t.name === 'hierarchy_memory_dream');
  assert.ok(dreamTool);
  assert.equal(dreamTool.inputSchema.properties.markSemanticCleanupDone.type, 'boolean');
});

test('semantic cleanup stays quiet for tiny projects, triggers at >=6 notes, and resets on markSemanticCleanupDone', async () => {
  await withTempDir(async (dir) => {
    let fakeNow = new Date('2026-12-23T12:00:00Z');
    const now = () => new Date(fakeNow.getTime());
    const memoryRepo = new MemoryRepo({ home: dir, now });
    const context = { home: dir, memoryRepo, now };

    // 2 notes -> should NOT spam semanticCleanupRecommended
    await memoryRepo.recordLesson('proj', { note: 'build', text: 'Use node --test for offline tests' });
    await memoryRepo.recordLesson('proj', { note: 'style', text: 'Keep CSS tokens in frame.css' });

    const smallLookup = await handleToolCall(
      'hierarchy_memory_lookup',
      { projectId: 'proj', query: 'tests' },
      context,
    );
    assert.equal(smallLookup.ok, true);
    assert.equal(smallLookup.semanticCleanupRecommended, undefined);

    // Add 4 more distinct notes -> 6 active notes with no prior semantic cleanup -> triggers!
    for (let i = 1; i <= 4; i += 1) {
      await memoryRepo.recordLesson('proj', { note: `topic_${i}`, text: `Durable lesson ${i}` });
    }

    const triggerLookup = await handleToolCall(
      'hierarchy_memory_lookup',
      { projectId: 'proj', query: 'lesson' },
      context,
    );
    assert.equal(triggerLookup.ok, true);
    assert.equal(triggerLookup.semanticCleanupRecommended, true);
    assert.equal(triggerLookup.activeNoteCount, 6);
    assert.ok(triggerLookup.memoryDir);
    assert.ok(Array.isArray(triggerLookup.semanticCleanupReasons) && triggerLookup.semanticCleanupReasons.length > 0);

    // Antigravity marks semantic cleanup done via hierarchy_memory_dream
    const dreamDone = await handleToolCall(
      'hierarchy_memory_dream',
      {
        projectId: 'proj',
        markSemanticCleanupDone: true,
        summary: 'Merged paraphrased lessons and verified rules',
      },
      context,
    );
    assert.equal(dreamDone.ok, true);
    assert.equal(dreamDone.semanticCleanupMarked, true);
    assert.equal(dreamDone.semanticCleanupRecommended, false);

    // Immediate next lookup is quiet again
    const afterLookup = await handleToolCall(
      'hierarchy_memory_lookup',
      { projectId: 'proj', query: 'lesson' },
      context,
    );
    assert.equal(afterLookup.ok, true);
    assert.equal(afterLookup.semanticCleanupRecommended, undefined);

    // Fast-forward 8 days -> triggers again cleanly
    fakeNow = new Date('2026-12-31T13:00:00Z');
    const agedLookup = await handleToolCall(
      'hierarchy_memory_lookup',
      { projectId: 'proj', query: 'lesson' },
      context,
    );
    assert.equal(agedLookup.ok, true);
    assert.equal(agedLookup.semanticCleanupRecommended, true);
    assert.ok(agedLookup.semanticCleanupReasons.some((r) => r.startsWith('age:')));
  });
});

test('semantic cleanup triggers immediately when contradictions are present', async () => {
  await withTempDir(async (dir) => {
    const memoryRepo = new MemoryRepo({ home: dir });
    await memoryRepo.recordLesson('proj', { note: 'build', text: 'Run npm test' });
    const status = memoryRepo.getSemanticCleanupStatus('proj', { contradictions: 2 });
    assert.equal(status.recommended, true);
    assert.ok(status.reasons.includes('contradictions:2'));
  });
});
