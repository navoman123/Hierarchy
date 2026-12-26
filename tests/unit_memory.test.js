import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { extractWikiLinks, wikiTargetToPath } from '../server/contracts.js';
import { Dreamer } from '../server/memory/dreamer.js';
import {
  MemoryRepo,
  formatEntry,
  normalizeNoteSlug,
} from '../server/memory/memory_repo.js';
import { checkDoNotSave, prepareLesson, scrubSecrets, shouldSaveLesson } from '../server/memory/scrubber.js';
import { SwarmBlackboard, sanitizeRunId } from '../server/memory/swarm_blackboard.js';
import {
  FIXTURE_NOW_ISO,
  cleanupTempDir,
  fixedClock,
  initTempGitRepo,
  makeTempDir,
  mutableClock,
  withTempDir,
} from './fixtures/helpers.js';

const REDACTED = '[REDACTED]';

function assertScrubbed(input, secret) {
  const out = scrubSecrets(input);
  assert.ok(out.includes(REDACTED), `expected redaction in ${JSON.stringify(out)}`);
  assert.ok(!out.includes(secret), `raw secret ${JSON.stringify(secret)} leaked into ${JSON.stringify(out)}`);
  return out;
}

function writeNoteFile(repo, projectId, relPath, content) {
  const abs = path.join(repo.getProjectDir(projectId), ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function noteWithEntry(title, entry) {
  return `# ${title}\n\n${formatEntry(entry)}\n`;
}

describe('secret scrubber', () => {
  test('provider tokens are redacted and raw values absent', () => {
    // Construct synthetic fixture tokens dynamically so GitHub Push Protection
    // never flags unit-test literals while testing the exact same runtime strings.
    const t = (prefix, body) => `${prefix}${body}`;
    const cases = [
      ['OpenAI key', `The key ${t('sk-proj', 'AbC123xYz987secret')} is configured`, t('sk-proj', 'AbC123xYz987secret')],
      ['OpenRouter key', `Router uses ${t('sk-or-v1-', '9f8e7d6c5b4a3210fedcba')} for calls`, t('sk-or-v1-', '9f8e7d6c5b4a3210fedcba')],
      ['GitHub classic PAT', `Token ${t('ghp_', '1234567890abcXYZsecretvalue')} here`, t('ghp_', '1234567890abcXYZsecretvalue')],
      ['GitHub fine-grained PAT', `Token ${t('github_pat_', '11ABCDEFG0aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789')} here`, t('github_pat_', '11ABCDEFG0aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789')],
      ['AWS access key id', `Deployed with ${t('AKIA', 'IOSFODNN7SECRETKEY')} in env`, t('AKIA', 'IOSFODNN7SECRETKEY')],
      ['Slack token', `Posted to ${t('xoxb-', '123456789012-AbCdEfGhIjKlMnOpQrStUv')} here`, t('xoxb-', '123456789012-AbCdEfGhIjKlMnOpQrStUv')],
      ['Google API key', `Maps key ${t('AIzaSy', 'D1234567890abcdEFGHijklMNOPqx')} here`, t('AIzaSy', 'D1234567890abcdEFGHijklMNOPqx')],
      ['GitLab PAT', `Used ${t('glpat-', '9f8e7d6c5b4a3210fedc')} here`, t('glpat-', '9f8e7d6c5b4a3210fedc')],
    ];
    for (const [name, input, secret] of cases) {
      assertScrubbed(input, secret);
    }
  });

  test('assignments, bearer tokens, URL credentials and PEM blocks are redacted', () => {
    assertScrubbed('{"password": "hunter2supersecret"}', 'hunter2supersecret');
    assertScrubbed("password = 'correcthorsebattery'", 'correcthorsebattery');
    assertScrubbed('api_key=abc123supersecretvalue', 'abc123supersecretvalue');
    assertScrubbed('reset?token=toksecret123456&next=/home', 'toksecret123456');
    assertScrubbed('curl --api-key cliSecret98765 https://example.test', 'cliSecret98765');
    assertScrubbed('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9secretpayload', 'eyJhbGciOiJIUzI1NiJ9secretpayload');
    assertScrubbed('postgres://dbuser:s3cretPassw0rd@db.internal:5432/app', 's3cretPassw0rd');
    const pem = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7secretmaterial',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = assertScrubbed(`Key material:\n${pem}\nend`, 'secretmaterial');
    assert.ok(!out.includes('BEGIN PRIVATE KEY'));
  });

  test('scrubbing is idempotent and ordinary prose is preserved', () => {
    const prose = 'Always validate user input before saving records to the database.';
    assert.equal(scrubSecrets(prose), prose);
    const once = scrubSecrets('password = "hunter2secret" and Bearer abcdef123456');
    assert.equal(scrubSecrets(once), once);
    assert.ok(once.includes('password'));
  });

  test('do-not-save rules reject ephemeral content with rule ids', () => {
    const cases = [
      ['Session summary: we covered routing and memory today', 'session_summary'],
      ['PR #123 merged into main yesterday', 'task_status'],
      ['Currently running the temporary server workaround for debugging', 'temporary_state'],
      ['The app is served at http://localhost:4317 locally', 'ephemeral_localhost'],
      ['The server process has pid 4242 running in the background', 'ephemeral_pid'],
      ['The dev instance listens on port 51234 for debugging', 'temp_high_port'],
    ];
    for (const [text, ruleId] of cases) {
      const verdict = checkDoNotSave(text);
      assert.equal(verdict.allowed, false, text);
      assert.equal(verdict.ruleId, ruleId, text);
      assert.equal(shouldSaveLesson(text), false, text);
    }
  });

  test('empty, too-short, generic and secret-only lessons are rejected; good lessons pass', () => {
    for (const text of ['', '  ', 'ok', 'hi', 'test', 'sk-onlysecret123456']) {
      assert.equal(checkDoNotSave(text).allowed, false, JSON.stringify(text));
    }
    const good = [
      'Always validate webhook signatures before trusting payload contents',
      'Use transactions when a migration updates two related tables',
      'Retry idempotent workers with exponential backoff and jitter',
      'Never reuse a session token across different devices',
    ];
    for (const text of good) {
      assert.equal(shouldSaveLesson(text), true, text);
    }
  });

  test('prepareLesson scrubs, collapses whitespace and truncates to 400 chars', () => {
    const prepared = prepareLesson('First line\nsecond   line\twith password = "hunter2secret" inside');
    assert.equal(prepared.allowed, true);
    assert.ok(!prepared.text.includes('\n'));
    assert.ok(!prepared.text.includes('hunter2secret'));
    assert.ok(prepared.text.includes(REDACTED));

    const long = prepareLesson(`Engineering lesson about ${'durable systems '.repeat(80)}end`);
    assert.equal(long.allowed, true);
    assert.ok(long.text.length <= 400, `length ${long.text.length}`);

    const rejected = prepareLesson('Session summary: we shipped things today');
    assert.equal(rejected.allowed, false);
    assert.equal(rejected.text, '');
  });
});

describe('wiki-links', () => {
  test('extractWikiLinks is unique in first-seen order', () => {
    assert.deepEqual(
      extractWikiLinks('See [[notes/auth]] then [[metrics/query.sql]] and [[notes/auth]] plus [[CODEBASE_MAP]]'),
      ['notes/auth', 'metrics/query.sql', 'CODEBASE_MAP'],
    );
    assert.deepEqual(extractWikiLinks('no links here'), []);
    assert.deepEqual(extractWikiLinks(''), []);
  });

  test('wikiTargetToPath omits .md for markdown and keeps other extensions', () => {
    assert.equal(wikiTargetToPath('notes/auth'), 'notes/auth.md');
    assert.equal(wikiTargetToPath('CODEBASE_MAP'), 'CODEBASE_MAP.md');
    assert.equal(wikiTargetToPath('metrics/query.sql'), 'metrics/query.sql');
    assert.equal(wikiTargetToPath('scripts/deploy.sh'), 'scripts/deploy.sh');
    assert.equal(wikiTargetToPath('  /notes/gotchas  '), 'notes/gotchas.md');
  });

  test('MemoryRepo preserves wiki-linked markdown and sql targets on entries', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const result = await repo.recordLesson('proj1', {
        text: 'Auth refresh tokens rotate on every use, see [[notes/auth]]',
        note: 'auth',
        sourceLinks: ['[[metrics/query.sql]]'],
      });
      assert.equal(result.ok, true);
      const onDisk = repo.readFile('proj1', 'notes/auth.md');
      assert.ok(onDisk.includes('[[notes/auth]]'), onDisk);
      assert.ok(onDisk.includes('[[metrics/query.sql]]'), onDisk);
      const retrieved = await repo.retrieveForTask('proj1', 'auth refresh tokens');
      assert.ok(retrieved.notes[0].links.includes('metrics/query.sql'));
      assert.ok(retrieved.notes[0].links.includes('notes/auth'));
    });
  });
});

describe('MemoryRepo', () => {
  test('init creates a real git repo with starter files and is idempotent', async () => {
    await withTempDir(async (root) => {
      const home = path.join(root, 'home');
      const project = path.join(root, 'project');
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, 'package.json'), '{"name":"demo"}\n', 'utf8');
      const repo = new MemoryRepo({ home, now: fixedClock() });
      const first = repo.initProject('proj1', { projectName: 'Demo', projectRoot: project });
      const dir = repo.getProjectDir('proj1');
      assert.equal(fs.existsSync(path.join(dir, '.git')), true);
      for (const name of ['MEMORY.md', 'CODEBASE_MAP.md', 'notes', 'archive', 'swarms']) {
        assert.equal(fs.existsSync(path.join(dir, name)), true, name);
      }
      const mapLines = repo.readFile('proj1', 'CODEBASE_MAP.md').split('\n').length;
      assert.ok(mapLines <= 51, `CODEBASE_MAP lines ${mapLines}`);
      assert.ok(repo.getHead('proj1'), 'initial commit exists');
      const memoryBefore = repo.readFile('proj1', 'MEMORY.md');
      const second = repo.initProject('proj1', { projectRoot: project });
      assert.deepEqual(second.created, []);
      assert.equal(repo.readFile('proj1', 'MEMORY.md'), memoryBefore);
    });
  });

  test('recordLesson appends a bullet with metadata, sources and preserved pinned flag', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const result = await repo.recordLesson('proj1', {
        text: 'Always validate webhook signatures before trusting payloads',
        note: 'webhooks',
        pinned: true,
        sourceLinks: ['server/webhooks.js'],
      });
      assert.equal(result.ok, true);
      assert.equal(result.file, 'notes/webhooks.md');
      assert.equal(result.note, 'webhooks');
      assert.ok(result.commitSha);
      assert.equal(result.commitSha, repo.getHead('proj1'));
      const onDisk = repo.readFile('proj1', 'notes/webhooks.md');
      assert.ok(onDisk.includes('- Always validate webhook signatures'));
      assert.ok(onDisk.includes('[pinned: true]'), onDisk);
      assert.ok(onDisk.includes('[used: 0]'), onDisk);
      assert.ok(onDisk.includes('[last_used: null]'), onDisk);
      assert.ok(onDisk.includes(`[created: ${FIXTURE_NOW_ISO}]`), onDisk);
      assert.ok(onDisk.includes('[source: server/webhooks.js]'), onDisk);
    });
  });

  test('duplicate lessons are detected (normalized) and pinned upgrades apply', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const text = 'Use transactions when a migration touches two tables';
      await repo.recordLesson('proj1', { text, note: 'db' });
      const dup = await repo.recordLesson('proj1', {
        text: 'use transactions when a migration touches two tables!',
        note: 'db',
      });
      assert.equal(dup.ok, true);
      assert.equal(dup.duplicate, true);
      let onDisk = repo.readFile('proj1', 'notes/db.md');
      assert.equal(onDisk.split('\n').filter((l) => l.startsWith('- ')).length, 1, onDisk);
      const pinnedDup = await repo.recordLesson('proj1', { text, note: 'db', pinned: true });
      assert.equal(pinnedDup.duplicate, true);
      onDisk = repo.readFile('proj1', 'notes/db.md');
      assert.ok(onDisk.includes('[pinned: true]'), onDisk);
      assert.equal(onDisk.split('\n').filter((l) => l.startsWith('- ')).length, 1, onDisk);
    });
  });

  test('secrets are scrubbed before reaching disk', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const result = await repo.recordLesson('proj1', {
        text: 'The staging deploy used sk-livesecret123456789 for API calls',
        note: 'deploy',
      });
      assert.equal(result.ok, true);
      assert.ok(result.lesson.includes(REDACTED), result.lesson);
      const onDisk = repo.readFile('proj1', 'notes/deploy.md');
      assert.ok(!onDisk.includes('sk-livesecret123456789'), onDisk);
      assert.ok(onDisk.includes(REDACTED));
    });
  });

  test('do-not-save lessons are rejected without writing', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const headBefore = repo.getHead('proj1');
      const result = await repo.recordLesson('proj1', {
        text: 'Session summary: we covered routing in this session today',
        note: 'should-not-exist',
      });
      assert.equal(result.ok, false);
      assert.equal(result.rejected, true);
      assert.equal(fs.existsSync(path.join(repo.getProjectDir('proj1'), 'notes', 'should-not-exist.md')), false);
      assert.equal(repo.getHead('proj1'), headBefore);
      const empty = await repo.recordLesson('proj1', { text: 'ok', note: 'tiny' });
      assert.equal(empty.ok, false);
      assert.equal(empty.ruleId, 'empty');
    });
  });

  test('note normalization: auth, auth/gotchas, notes/auth.md', async () => {
    assert.equal(normalizeNoteSlug('auth'), 'auth');
    assert.equal(normalizeNoteSlug('auth/gotchas'), 'auth/gotchas');
    assert.equal(normalizeNoteSlug('notes/auth.md'), 'auth');
    assert.throws(() => normalizeNoteSlug('../evil'), /Invalid note path/);
    assert.throws(() => normalizeNoteSlug('/absolute/path'), /Invalid note path/);

    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const a = await repo.recordLesson('proj1', { text: 'Auth cookies must be httpOnly always', note: 'notes/auth.md' });
      assert.equal(a.file, 'notes/auth.md');
      assert.equal(a.note, 'auth');
      const b = await repo.recordLesson('proj1', { text: 'Refresh token reuse means compromise', note: 'auth/gotchas' });
      assert.equal(b.file, 'notes/auth/gotchas.md');
      assert.equal(b.note, 'auth/gotchas');
    });
  });

  test('concurrent recordLesson with same expectedBaseSha merges both lessons', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      await repo.recordLesson('proj1', { text: 'Baseline lesson about migrations and rollback safety', note: 'ops' });
      const baseSha = repo.getHead('proj1');
      const [first, second] = await Promise.all([
        repo.recordLesson('proj1', { text: 'Lesson one from the first concurrent writer', note: 'ops' }, { expectedBaseSha: baseSha }),
        repo.recordLesson('proj1', { text: 'Lesson two from the second concurrent writer', note: 'ops' }, { expectedBaseSha: baseSha }),
      ]);
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      assert.equal(first.merged, undefined);
      assert.equal(second.merged, true);
      assert.equal(second.rebasedFrom, baseSha);
      const onDisk = repo.readFile('proj1', 'notes/ops.md');
      assert.ok(onDisk.includes('Lesson one from the first concurrent writer'), onDisk);
      assert.ok(onDisk.includes('Lesson two from the second concurrent writer'), onDisk);
    });
  });

  test('base-SHA conflicts: invalid sha and conflict markers return structured conflict without overwrite', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      await repo.recordLesson('proj1', { text: 'Original durable lesson about backup rotation', note: 'ops' });
      const before = repo.readFile('proj1', 'notes/ops.md');

      const invalid = await repo.recordLesson(
        'proj1',
        { text: 'Another durable lesson about restore drills and checksums', note: 'ops' },
        { expectedBaseSha: 'a'.repeat(40) },
      );
      assert.equal(invalid.ok, false);
      assert.equal(invalid.conflict, true);
      assert.equal(invalid.expectedBaseSha, 'a'.repeat(40));
      assert.ok(invalid.actualHeadSha);
      assert.match(invalid.reason, /not a valid commit/);
      assert.equal(repo.readFile('proj1', 'notes/ops.md'), before);

      // Plant conflict markers in the working copy; the next write must refuse.
      const abs = path.join(repo.getProjectDir('proj1'), 'notes', 'ops.md');
      const marked = `${before}<<<<<<< HEAD\nconflicting line\n=======\n`;
      fs.writeFileSync(abs, marked, 'utf8');
      const markerConflict = await repo.recordLesson('proj1', {
        text: 'A further durable lesson about checksum verification steps',
        note: 'ops',
      });
      assert.equal(markerConflict.ok, false);
      assert.equal(markerConflict.conflict, true);
      assert.match(markerConflict.reason, /conflict markers/);
      assert.equal(fs.readFileSync(abs, 'utf8'), marked, 'markers file must not be overwritten');
    });
  });

  test('retrieveForTask returns memory + atlas + relevant notes and bumps usage on disk', async () => {
    await withTempDir(async (home) => {
      const clock = mutableClock(FIXTURE_NOW_ISO);
      const repo = new MemoryRepo({ home, now: clock });
      repo.initProject('proj1');
      await repo.recordLesson('proj1', {
        text: 'Auth refresh token rotation in src/auth.js prevents replay attacks',
        note: 'auth',
        sourceLinks: ['src/auth.js'],
      });
      await repo.recordLesson('proj1', {
        text: 'Database migrations should run inside transactions for atomicity',
        note: 'database',
      });
      await repo.recordLesson('proj1', {
        text: 'Frontend bundle images should be compressed before shipping',
        note: 'frontend',
      });
      const headBefore = repo.getHead('proj1');
      const result = await repo.retrieveForTask('proj1', 'auth refresh token rotation bug', ['src/auth.js']);
      assert.ok(result.memoryMd.includes('# Project Memory'));
      assert.ok(result.codebaseMap.includes('# Codebase Map'));
      assert.ok(result.notes.length >= 2 && result.notes.length <= 4, JSON.stringify(result.notes.map((n) => n.path)));
      assert.ok(result.retrievedPaths.includes('notes/auth.md'), result.retrievedPaths.join(','));
      assert.ok(result.tokenEstimate <= 1800, `tokenEstimate ${result.tokenEstimate}`);
      const onDisk = repo.readFile('proj1', 'notes/auth.md');
      assert.ok(onDisk.includes('[used: 1]'), onDisk);
      assert.ok(onDisk.includes(`[last_used: ${FIXTURE_NOW_ISO}]`), onDisk);
      assert.notEqual(repo.getHead('proj1'), headBefore, 'usage bump must be committed');
    });
  });

  test('retrieveForTask prioritizes prompt wiki-links and touched files', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      await repo.recordLesson('proj1', { text: 'Generic note about cooking pasta timings', note: 'cooking' });
      await repo.recordLesson('proj1', { text: 'Payments webhook signature checks in src/payments.js', note: 'payments' });
      await repo.recordLesson('proj1', { text: 'Auth session cookies expire after inactivity windows', note: 'auth' });
      const byWiki = await repo.retrieveForTask('proj1', 'investigate [[notes/payments]] handling');
      assert.equal(byWiki.retrievedPaths[0], 'notes/payments.md');
      const byTouch = await repo.retrieveForTask('proj1', 'unrelated words here', ['src/auth.js']);
      assert.ok(byTouch.retrievedPaths.includes('notes/auth.md'), byTouch.retrievedPaths.join(','));
    });
  });

  test('retrieveForTask caps tokenEstimate at 1800 with many large notes and excludes archive/swarms', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const filler = 'auth token rotation guidance for operators '.repeat(120);
      for (let i = 0; i < 6; i += 1) {
        writeNoteFile(repo, 'proj1', `notes/big-${i}.md`, noteWithEntry(`Big ${i}`, {
          text: `${filler} variant ${i}`,
          pinned: false, used: 0, lastUsed: null, created: FIXTURE_NOW_ISO, sources: [], links: [],
        }));
      }
      writeNoteFile(repo, 'proj1', 'archive/auth-old.md', noteWithEntry('Archived Auth', {
        text: 'auth token rotation archived guidance that must never be retrieved',
        pinned: false, used: 0, lastUsed: null, created: FIXTURE_NOW_ISO, sources: [], links: [],
      }));
      writeNoteFile(repo, 'proj1', 'swarms/run-1/findings.md', '# Swarm\n\n- auth token rotation swarm finding\n');
      const result = await repo.retrieveForTask('proj1', 'auth token rotation');
      assert.ok(result.tokenEstimate <= 1800, `tokenEstimate ${result.tokenEstimate}`);
      assert.ok(result.notes.length <= 4);
      assert.ok(!result.retrievedPaths.some((p) => p.startsWith('archive/') || p.startsWith('swarms/')));
      assert.ok(result.contextText.length <= 1800 * 4);
    });
  });

  test('retrieveForTask works with zero and one notes', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const empty = await repo.retrieveForTask('proj1', 'anything at all');
      assert.deepEqual(empty.notes, []);
      assert.ok(empty.memoryMd.includes('# Project Memory'));
      await repo.recordLesson('proj1', { text: 'Only durable lesson about backups and restore drills', note: 'ops' });
      const one = await repo.retrieveForTask('proj1', 'backup restore drills');
      assert.equal(one.notes.length, 1);
      assert.equal(one.notes[0].path, 'notes/ops.md');
    });
  });

  test('getSummary shape includes files, notes and stats', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      await repo.recordLesson('proj1', { text: 'Pinned lesson about backup rotation and checksums', note: 'ops', pinned: true });
      await repo.recordLesson('proj1', { text: 'Regular lesson about restore drills and verification', note: 'ops' });
      writeNoteFile(repo, 'proj1', 'archive/old.md', noteWithEntry('Old', {
        text: 'Archived lesson about legacy deploys', pinned: false, used: 0, lastUsed: null,
        created: FIXTURE_NOW_ISO, sources: [], links: [],
      }));
      const summary = repo.getSummary('proj1');
      assert.equal(summary.projectId, 'proj1');
      assert.ok(summary.memoryMd.includes('# Project Memory'));
      assert.ok(summary.codebaseMap.includes('# Codebase Map'));
      assert.ok(summary.files.some((f) => f.path === 'MEMORY.md' && f.type === 'memory'));
      assert.ok(summary.files.some((f) => f.path === 'CODEBASE_MAP.md' && f.type === 'atlas'));
      assert.ok(summary.files.some((f) => f.path === 'notes/ops.md' && f.type === 'note'));
      assert.ok(summary.files.some((f) => f.path === 'archive/old.md' && f.type === 'archive'));
      const ops = summary.notes.find((n) => n.path === 'notes/ops.md');
      assert.equal(ops.entries, 2);
      assert.equal(ops.pinned, true);
      assert.equal(summary.stats.notes, 1);
      assert.equal(summary.stats.archived, 1);
      assert.equal(summary.stats.pinned, 1);
      assert.ok(summary.stats.baseSha);
    });
  });

  test('readFile allows whitelisted paths and rejects traversal/absolute/backslash', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      await repo.recordLesson('proj1', { text: 'Durable lesson about backup checksum verification', note: 'ops' });
      assert.ok(repo.readFile('proj1', 'MEMORY.md').includes('# Project Memory'));
      assert.ok(repo.readFile('proj1', 'notes/ops.md').includes('backup checksum'));
      for (const bad of [
        '../projects.json',
        'notes/../../secrets.md',
        '/etc/passwd',
        'notes\\ops.md',
        'swarms/run-1/findings.md',
        'package.json',
        '',
        'notes/ops.txt',
      ]) {
        assert.throws(() => repo.readFile('proj1', bad), undefined, JSON.stringify(bad));
      }
      assert.throws(() => repo.readFile('proj1', 'notes/missing.md'), /not found/);
    });
  });
});

describe('Dreamer', () => {
  test('merges exact and near-duplicate lessons across notes, preserving pinned/sources/links', async () => {
    await withTempDir(async (root) => {
      const home = path.join(root, 'home');
      const project = initTempGitRepo({ files: { 'package.json': '{"name":"demo"}\n' } });
      try {
        const repo = new MemoryRepo({ home, now: fixedClock() });
        repo.initProject('proj1', { projectRoot: project.dir });
        await repo.recordLesson('proj1', {
          text: 'Always validate user input at the API boundary before saving records',
          note: 'input-a',
          sourceLinks: ['src/input.js'],
        });
        await repo.recordLesson('proj1', {
          text: 'Always validate user input at API boundary before saving records',
          note: 'input-b',
          pinned: true,
          sourceLinks: ['src/validation.js', '[[notes/input-a]]'],
        });
        await repo.recordLesson('proj1', {
          text: 'Always validate user input at the API boundary before saving records',
          note: 'input-c',
        });
        const dreamer = new Dreamer({ memoryRepo: repo, now: fixedClock() });
        const dream = await dreamer.dream('proj1', { trigger: 'manual', projectRoot: project.dir });
        assert.ok(dream.changes.merged >= 2, `merged=${dream.changes.merged}`);
        const occurrences = [];
        for (const rel of repo.listActiveNotePaths('proj1')) {
          const content = repo.readFile('proj1', rel);
          if (/validate user input/i.test(content)) occurrences.push({ rel, content });
        }
        assert.equal(occurrences.length, 1, JSON.stringify(occurrences.map((o) => o.rel)));
        const mergedLine = occurrences[0].content;
        assert.ok(mergedLine.includes('[pinned: true]'), mergedLine);
        assert.ok(mergedLine.includes('[source: src/input.js]'), mergedLine);
        assert.ok(mergedLine.includes('[source: src/validation.js]'), mergedLine);
        assert.ok(mergedLine.includes('[[notes/input-a]]'), mergedLine);
      } finally {
        project.cleanup();
      }
    });
  });

  test('archives stale unused notes older than 14 days; pinned and recently-used notes survive', async () => {
    await withTempDir(async (root) => {
      const home = path.join(root, 'home');
      const project = initTempGitRepo({ files: { 'package.json': '{"name":"demo"}\n' } });
      try {
        const repo = new MemoryRepo({ home, now: fixedClock() });
        repo.initProject('proj1', { projectRoot: project.dir });
        const old = '2026-05-01T12:00:00.000Z';
        const recent = '2026-06-14T12:00:00.000Z';
        writeNoteFile(repo, 'proj1', 'notes/stale.md', noteWithEntry('Stale', {
          text: 'Stale guidance about legacy deployment checklists',
          pinned: false, used: 0, lastUsed: null, created: old, sources: [], links: [],
        }));
        writeNoteFile(repo, 'proj1', 'notes/pinned-old.md', noteWithEntry('Pinned Old', {
          text: 'Pinned guidance about legacy deployment checklists forever',
          pinned: true, used: 0, lastUsed: null, created: old, sources: [], links: [],
        }));
        writeNoteFile(repo, 'proj1', 'notes/recently-used.md', noteWithEntry('Recent', {
          text: 'Recently used guidance about deployment checklists',
          pinned: false, used: 3, lastUsed: recent, created: old, sources: [], links: [],
        }));
        const dreamer = new Dreamer({ memoryRepo: repo, now: fixedClock() });
        const dream = await dreamer.dream('proj1', { trigger: 'manual', projectRoot: project.dir });
        assert.equal(dream.changes.archived, 1);
        assert.equal(fs.existsSync(path.join(repo.getProjectDir('proj1'), 'notes', 'stale.md')), false);
        assert.equal(fs.existsSync(path.join(repo.getProjectDir('proj1'), 'archive', 'stale.md')), true);
        assert.equal(fs.existsSync(path.join(repo.getProjectDir('proj1'), 'notes', 'pinned-old.md')), true);
        assert.equal(fs.existsSync(path.join(repo.getProjectDir('proj1'), 'notes', 'recently-used.md')), true);
        const retrieved = await repo.retrieveForTask('proj1', 'legacy deployment checklists');
        assert.ok(!retrieved.retrievedPaths.includes('notes/stale.md'));
      } finally {
        project.cleanup();
      }
    });
  });

  test('CODEBASE_MAP: dead path moved to live path, recent entry point added, <=50 lines', async () => {
    await withTempDir(async (root) => {
      const home = path.join(root, 'home');
      const project = initTempGitRepo({
        files: {
          'package.json': '{"name":"demo"}\n',
          'src/new/widget.js': 'export const widget = 1;\n',
          'src/main.js': 'export const main = true;\n',
        },
      });
      try {
        const repo = new MemoryRepo({ home, now: fixedClock() });
        repo.initProject('proj1', { projectRoot: project.dir });
        writeNoteFile(repo, 'proj1', 'CODEBASE_MAP.md', [
          '# Codebase Map',
          '',
          '- Widget -> src/old/widget.js (widget) [[notes/gotchas]]',
          '- Gone -> src/gone.js (gone) [[notes/gotchas]]',
          '',
        ].join('\n'));
        const dreamer = new Dreamer({ memoryRepo: repo, now: fixedClock() });
        const dream = await dreamer.dream('proj1', { trigger: 'manual', projectRoot: project.dir });
        assert.equal(dream.changes.mapUpdated, true);
        assert.ok(dream.changes.mapPathsChecked >= 2);
        const map = repo.readFile('proj1', 'CODEBASE_MAP.md');
        assert.ok(map.includes('src/new/widget.js'), map);
        assert.ok(map.includes('src/main.js'), map);
        assert.ok(!map.includes('src/old/widget.js'), map);
        assert.ok(!map.includes('src/gone.js'), map);
        assert.ok(map.split('\n').length <= 51, `lines ${map.split('\n').length}`);
      } finally {
        project.cleanup();
      }
    });
  });

  test('contradictions annotate unpinned lines only; pinned lines, sources and wiki-links preserved', async () => {
    await withTempDir(async (root) => {
      const home = path.join(root, 'home');
      const project = initTempGitRepo({
        files: { 'package.json': '{"name":"demo","dependencies":{"express":"^4.0.0"}}\n' },
      });
      try {
        const repo = new MemoryRepo({ home, now: fixedClock() });
        repo.initProject('proj1', { projectRoot: project.dir });
        const pinnedEntry = {
          text: 'The src/phantom.js module must stay documented for operators',
          pinned: true, used: 0, lastUsed: null, created: FIXTURE_NOW_ISO, sources: [], links: [],
        };
        const content = [
          '# Mixed',
          '',
          formatEntry({
            text: 'The src/ghost.js module uses leftpadzqx helpers',
            pinned: false, used: 0, lastUsed: null, created: FIXTURE_NOW_ISO,
            sources: ['src/ghost.js'], links: ['notes/other'],
          }),
          formatEntry(pinnedEntry),
          '',
        ].join('\n');
        writeNoteFile(repo, 'proj1', 'notes/mixed.md', content);
        const pinnedLineBefore = content.split('\n').find((l) => l.includes('phantom'));

        const dreamer = new Dreamer({ memoryRepo: repo, now: fixedClock() });
        const dream = await dreamer.dream('proj1', { trigger: 'manual', projectRoot: project.dir });
        assert.ok(Array.isArray(dream.changes.contradictions));
        assert.ok(
          dream.changes.contradictions.some((c) => c.kind === 'missing-path' && c.path === 'src/ghost.js'),
          JSON.stringify(dream.changes.contradictions),
        );
        assert.ok(
          dream.changes.contradictions.some((c) => c.kind === 'missing-dependency' && c.dependency === 'leftpadzqx'),
          JSON.stringify(dream.changes.contradictions),
        );
        const after = repo.readFile('proj1', 'notes/mixed.md');
        const unpinnedLine = after.split('\n').find((l) => l.includes('ghost'));
        assert.ok(unpinnedLine.includes('[contradiction: missing-path]'), unpinnedLine);
        assert.ok(unpinnedLine.includes('[source: src/ghost.js]'), unpinnedLine);
        assert.ok(unpinnedLine.includes('[[notes/other]]'), unpinnedLine);
        const pinnedLineAfter = after.split('\n').find((l) => l.includes('phantom'));
        assert.equal(pinnedLineAfter, pinnedLineBefore, 'pinned line must be untouched');
      } finally {
        project.cleanup();
      }
    });
  });

  test('every dream pass commits (including empty no-op) and getDreams decodes newest-first', async () => {
    await withTempDir(async (root) => {
      const home = path.join(root, 'home');
      const project = initTempGitRepo({ files: { 'package.json': '{"name":"demo"}\n' } });
      try {
        const repo = new MemoryRepo({ home, now: fixedClock() });
        repo.initProject('proj1', { projectRoot: project.dir });
        const dreamer = new Dreamer({ memoryRepo: repo, now: fixedClock() });
        const first = await dreamer.dream('proj1', { trigger: 'manual', projectRoot: project.dir });
        const second = await dreamer.dream('proj1', { trigger: 'command', projectRoot: project.dir });
        assert.ok(first.commitSha);
        assert.ok(second.commitSha);
        assert.notEqual(second.commitSha, first.commitSha, 'empty pass must still commit');
        assert.equal(second.commitSha, repo.getHead('proj1'));
        assert.equal(typeof second.diff, 'string');
        assert.ok(Array.isArray(second.files));

        const dreams = await dreamer.getDreams('proj1', { limit: 5 });
        assert.ok(dreams.length >= 2);
        assert.equal(dreams[0].commitSha, second.commitSha, 'newest first');
        assert.equal(dreams[0].trigger, 'command');
        assert.equal(dreams[1].commitSha, first.commitSha);
        assert.equal(dreams[1].trigger, 'manual');
        assert.equal(typeof dreams[0].changes.merged, 'number');
        assert.ok(Array.isArray(dreams[0].changes.contradictions));
        assert.equal(dreams[0].projectId, 'proj1');
      } finally {
        project.cleanup();
      }
    });
  });

  test('idle timer fires a dream after inactivity and stops cleanly', async () => {
    await withTempDir(async (root) => {
      const home = path.join(root, 'home');
      const project = initTempGitRepo({ files: { 'package.json': '{"name":"demo"}\n' } });
      try {
        const repo = new MemoryRepo({ home, now: fixedClock() });
        repo.initProject('proj1', { projectRoot: project.dir });
        repo.setProjectRoot('proj1', project.dir);
        const dreamer = new Dreamer({ memoryRepo: repo, now: fixedClock() });
        let idleDream = null;
        dreamer.startIdleTimer({
          getProjectId: async () => 'proj1',
          idleMs: 20,
          intervalMs: 10,
          onDream: (record) => { idleDream = record; },
        });
        try {
          for (let i = 0; i < 100 && !idleDream; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.ok(idleDream, 'idle dream should have fired');
          assert.equal(idleDream.trigger, 'idle');
        } finally {
          await dreamer.stopIdleTimer();
        }
      } finally {
        project.cleanup();
      }
    });
  });
});

describe('SwarmBlackboard', () => {
  test('start/postFinding/postQuestion/read round-trip; secrets scrubbed, do-not-save rejected', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      const board = new SwarmBlackboard({ memoryRepo: repo, home, now: fixedClock() });
      const started = await board.start('proj1', 'run-1');
      assert.ok(fs.existsSync(started.findingsPath));
      assert.ok(fs.existsSync(started.questionsPath));

      const finding = await board.postFinding('proj1', 'run-1', 'agent-a', 'Found retry storm in the webhook worker');
      assert.equal(finding.ok, true);
      assert.ok(finding.line.includes('agent-a'));
      const question = await board.postQuestion('proj1', 'run-1', 'agent-b', 'Should retries cap at five attempts?');
      assert.equal(question.ok, true);

      const secretFinding = await board.postFinding('proj1', 'run-1', 'agent-a', 'Staging used sk-secret987654321 in headers');
      assert.equal(secretFinding.ok, true);
      assert.ok(!secretFinding.line.includes('sk-secret987654321'));
      assert.ok(secretFinding.line.includes(REDACTED));

      const rejected = await board.postFinding('proj1', 'run-1', 'agent-a', 'Session summary: we covered retries today');
      assert.equal(rejected.ok, false);
      assert.equal(rejected.rejected, true);

      const read = await board.read('proj1', 'run-1');
      assert.ok(read.findings.some((f) => f.includes('retry storm')), read.findings.join('|'));
      assert.ok(read.questions.some((q) => q.includes('cap at five')), read.questions.join('|'));
      assert.ok(!read.findingsText.includes('sk-secret987654321'));
    });
  });

  test('distillAndCleanup adds exactly one MEMORY.md line, removes only that run dir, commits', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      repo.initProject('proj1');
      const board = new SwarmBlackboard({ memoryRepo: repo, home, now: fixedClock() });
      await board.start('proj1', 'run-a');
      await board.start('proj1', 'run-b');
      await board.postFinding('proj1', 'run-a', 'agent-a', 'Validated webhook signatures at the boundary');
      await board.postFinding('proj1', 'run-b', 'agent-b', 'Second run finding must survive cleanup');
      const memoryBefore = repo.readFile('proj1', 'MEMORY.md');
      const headBefore = repo.getHead('proj1');

      const result = await board.distillAndCleanup('proj1', 'run-a', { summary: 'Validated webhook signatures at the boundary' });
      assert.equal(result.cleaned, true);
      assert.ok(result.commitSha);
      assert.notEqual(result.commitSha, headBefore);
      const memoryAfter = repo.readFile('proj1', 'MEMORY.md');
      const swarmLines = memoryAfter.split('\n').filter((l) => l.startsWith('- Swarm run-a:'));
      assert.equal(swarmLines.length, 1, memoryAfter);
      assert.ok(swarmLines[0].includes('Validated webhook signatures'));
      assert.ok(memoryAfter.split('\n').length >= memoryBefore.split('\n').length);
      const swarmsRoot = path.join(repo.getProjectDir('proj1'), 'swarms');
      assert.equal(fs.existsSync(path.join(swarmsRoot, 'run-a')), false, 'run-a removed');
      assert.equal(fs.existsSync(path.join(swarmsRoot, 'run-b', 'findings.md')), true, 'run-b survives');
      const runB = await board.read('proj1', 'run-b');
      assert.ok(runB.findings.some((f) => f.includes('must survive')));
    });
  });

  test('run ids cannot traverse outside the swarms directory', async () => {
    await withTempDir(async (home) => {
      const repo = new MemoryRepo({ home, now: fixedClock() });
      const board = new SwarmBlackboard({ memoryRepo: repo, home, now: fixedClock() });
      assert.throws(() => sanitizeRunId('../evil'), /Invalid runId/);
      assert.throws(() => sanitizeRunId('..'), /Invalid runId/);
      assert.throws(() => sanitizeRunId(''), /Invalid runId/);
      await assert.rejects(() => board.start('proj1', '../evil'), /Invalid runId/);
      await assert.rejects(() => board.postFinding('proj1', '../../evil', 'a', 'Durable finding about retry storms'), /Invalid runId/);
      assert.equal(sanitizeRunId('run_1.2-3'), 'run_1.2-3');
      void makeTempDir;
      void cleanupTempDir;
    });
  });
});
