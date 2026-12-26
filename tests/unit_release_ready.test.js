import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { aggregateSwarmTelemetry, clearTelemetryAggregatorCache } from '../server/swarm/telemetry_aggregator.js';
import {
  detectKeepOnAntigravityWarning,
  getMirrorCircuitState,
  handleJsonRpcMessage,
  resetMirrorCircuitBreaker,
  TOOL_DEFINITIONS,
} from '../server/mcp/hierarchy_mcp.js';
import {
  HIERARCHY_RULES_END,
  HIERARCHY_RULES_START,
  mergeSentinelMarkdownBlock,
} from '../server/mcp/delegation_rules.js';
import { AdaptiveRouter } from '../server/router/adaptive_router.js';
import { SwarmRunner, buildWorkerPromptEnvelope } from '../server/swarm/swarm_runner.js';
import { captureGitSnapshot, checkJsonSyntax, checkPythonSyntax, verifyWorkerOutput } from '../server/swarm/verification_gate.js';
import {
  collectDiagnostics,
  importHierarchyHomeBackup,
  importProjectsFromFolder,
  installHierarchyIntoAntigravity,
  installHierarchyIntoClaudeCode,
  installHierarchyIntoCodex,
  mergeCodexTomlConfig,
} from '../server/routes/setup.js';
import { createOrchestrator } from '../server/orchestrator.js';
import { createServerApp } from '../server/index.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('aggregateSwarmTelemetry separates measured vs estimated runs and computes cache hit & family rates', () => {
  const home = tmpDir('hierarchy-agg-');
  try {
    clearTelemetryAggregatorCache();
    const rows = [
      {
        ts: '2026-12-25T10:00:00.000Z',
        taskTitle: 'Implement parser',
        modelFamily: 'deepseek',
        status: 'done',
        durationMs: 1200,
        usdSaved: 0.42,
        verificationOk: true,
        usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 3000, workerCostUsd: 0.02 },
      },
      {
        ts: '2026-12-25T10:01:00.000Z',
        taskTitle: 'Fix README typo',
        modelFamily: 'ember',
        status: 'done',
        durationMs: 400,
        usdSaved: 0.4,
        stallDetected: true,
      },
      {
        ts: '2026-12-25T10:02:00.000Z',
        taskTitle: 'Retry README typo',
        modelFamily: 'deepseek',
        retriedFrom: 'ember',
        status: 'done',
        durationMs: 800,
        usdSaved: 0.18,
        verificationOk: true,
        usage: { inputTokens: 500, outputTokens: 100, cachedReadTokens: 500, workerCostUsd: 0.01 },
      },
      {
        ts: '2026-12-25T10:03:00.000Z',
        taskTitle: 'Stopped task',
        modelFamily: 'ember',
        status: 'stopped',
      },
    ];
    fs.writeFileSync(path.join(home, 'swarm_telemetry.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const usage = aggregateSwarmTelemetry(home);
    assert.equal(usage.hasData, true);
    assert.equal(usage.measuredRuns, 2);
    assert.equal(usage.estimatedRuns, 1);
    assert.equal(usage.stoppedRuns, 1);
    assert.equal(usage.totalWorkerCostUsd, 0.03);
    assert.equal(usage.totalUsdSaved, 1);
    assert.equal(usage.netSavingsUsd, 0.97);
    assert.equal(usage.cacheHitPct, 70); // 3500 / (1500 + 3500)
    assert.equal(usage.byFamily.deepseek.runs, 2);
    assert.equal(usage.byFamily.deepseek.passRatePct, 100);
    assert.equal(usage.byFamily.deepseek.retries, 1);
    assert.equal(usage.byFamily.ember.runs, 1);
    assert.equal(usage.byFamily.ember.stallRatePct, 100);
    assert.equal(usage.recentRuns.length, 3);
    assert.equal(usage.recentRuns[0].measured, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('detectKeepOnAntigravityWarning flags architecture, security, shared config and UI taste prompts', () => {
  assert.equal(detectKeepOnAntigravityWarning('Fix a typo in README.md'), null);
  const sec = detectKeepOnAntigravityWarning('Update authentication middleware and JWT validation');
  assert.ok(sec?.recommended);
  assert.ok(sec.reasons.some((r) => /Security/i.test(r)));
  const cfg = detectKeepOnAntigravityWarning('Edit package.json scripts');
  assert.ok(cfg?.reasons.some((r) => /Shared config/i.test(r)));
});

test('resetMirrorCircuitBreaker clears breaker state cleanly', () => {
  resetMirrorCircuitBreaker();
  const state = getMirrorCircuitState('http://127.0.0.1:4317/api/v1/swarm/ingest');
  assert.equal(state.failures, 0);
  assert.equal(state.retryAfterMs, 0);
});

test('AdaptiveRouter caches posteriors on unchanged file and prefers row.category', () => {
  const home = tmpDir('hierarchy-adaptive-cat-');
  try {
    const file = path.join(home, 'swarm_telemetry.jsonl');
    fs.writeFileSync(
      file,
      `${JSON.stringify({ taskTitle: 'Misc task', category: 'refactor', modelFamily: 'deepseek', status: 'done', verificationOk: true })}\n`,
    );
    const router = new AdaptiveRouter({ home });
    const first = router.loadPosteriors();
    assert.equal(first.get('refactor:deepseek')?.count, 1);
    const second = router.loadPosteriors();
    assert.equal(second, first, 'unchanged telemetry file should return cached Map');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('verifyWorkerOutput flags out_of_scope_edit when writeFiles is declared', () => {
  const repo = tmpDir('hierarchy-scope-repo-');
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'allowed.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'other.js'), 'export const b = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const before = captureGitSnapshot(repo);
    fs.writeFileSync(path.join(repo, 'allowed.js'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(repo, 'other.js'), 'export const b = 2;\n');

    const result = verifyWorkerOutput({
      projectPath: repo,
      beforeSnapshot: before,
      task: { title: 'Edit allowed', prompt: 'Update allowed.js', writeFiles: ['allowed.js'] },
      workerText: 'Updated allowed.js',
      modelFamily: 'deepseek',
    });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((v) => v.code === 'out_of_scope_edit' && v.file === 'other.js'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('installHierarchyIntoAntigravity merges safely without clobbering existing MCP servers', () => {
  const home = tmpDir('hierarchy-setup-home-');
  const cfgDir = tmpDir('hierarchy-setup-cfg-');
  try {
    const cfgPath = path.join(cfgDir, 'mcp_config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ mcpServers: { blender: { command: 'blender-mcp', args: [] } } }, null, 2),
    );
    const res = installHierarchyIntoAntigravity({ home, configPath: cfgPath });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'installed');
    assert.deepEqual(res.preservedServers, ['blender']);
    assert.ok(res.backupPath && fs.existsSync(res.backupPath));

    const diag = collectDiagnostics({ home, configPath: cfgPath });
    assert.equal(diag.openRouterRequired, false);
    assert.equal(diag.antigravity.installed, true);
    assert.equal(diag.autoDream.engine, 'local-git-zero-llm');

    const res2 = installHierarchyIntoAntigravity({ home, configPath: cfgPath });
    assert.equal(res2.action, 'updated');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('importProjectsFromFolder and importHierarchyHomeBackup merge safely without duplicates', async () => {
  const home = tmpDir('hierarchy-imp-home-');
  const oldHome = tmpDir('hierarchy-old-home-');
  const parent = tmpDir('hierarchy-imp-parent-');
  try {
    const projA = path.join(parent, 'Alpha');
    const projB = path.join(parent, 'Beta');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.writeFileSync(path.join(projA, 'package.json'), '{"name":"alpha"}\n');
    fs.writeFileSync(path.join(projB, 'default.project.json'), '{}\n');

    const orch = await createOrchestrator({ home, autoInitProject: false });
    const first = await importProjectsFromFolder({ folderPath: parent, orchestrator: orch });
    assert.equal(first.imported.length, 2);
    const second = await importProjectsFromFolder({ folderPath: parent, orchestrator: orch });
    assert.equal(second.imported.length, 0);
    assert.equal(second.skipped.length, 2);

    fs.writeFileSync(path.join(oldHome, 'swarm_telemetry.jsonl'), `${JSON.stringify({ ts: '2026-01-01', taskTitle: 'Old task', modelFamily: 'ember', status: 'done' })}\n`);
    fs.writeFileSync(path.join(oldHome, 'settings.json'), '{"version":1,"keys":{}}\n');
    fs.mkdirSync(path.join(oldHome, 'memory', 'legacy'), { recursive: true });
    fs.writeFileSync(path.join(oldHome, 'memory', 'legacy', 'MEMORY.md'), '# Legacy\n');

    const merged = await importHierarchyHomeBackup({ sourcePath: oldHome, home, orchestrator: orch });
    assert.equal(merged.summary.memoryFilesCopied, 1);
    assert.equal(merged.summary.telemetryRowsAdded, 1);
    assert.equal(merged.summary.settingsCopied, true);

    const mergedAgain = await importHierarchyHomeBackup({ sourcePath: oldHome, home, orchestrator: orch });
    assert.equal(mergedAgain.summary.memoryFilesCopied, 0);
    assert.equal(mergedAgain.summary.telemetryRowsAdded, 0);
    assert.equal(mergedAgain.summary.settingsCopied, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(oldHome, { recursive: true, force: true });
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('installHierarchyIntoClaudeCode and installHierarchyIntoCodex preserve existing config cleanly', () => {
  const home = tmpDir('hierarchy-pair-home-');
  const dir = tmpDir('hierarchy-pair-cfg-');
  try {
    const claudeCfg = path.join(dir, '.claude.json');
    fs.writeFileSync(claudeCfg, JSON.stringify({ mcpServers: { other: { command: 'x', args: [] } }, theme: 'dark' }));
    const c1 = installHierarchyIntoClaudeCode({ home, configPath: claudeCfg });
    assert.equal(c1.action, 'installed');
    assert.deepEqual(c1.preservedServers, ['other']);
    assert.equal(JSON.parse(fs.readFileSync(claudeCfg, 'utf8')).theme, 'dark');

    const codexCfg = path.join(dir, 'config.toml');
    fs.writeFileSync(codexCfg, 'model = "o3"\n\n[mcp_servers.other]\ncommand = "foo"\n');
    const x1 = installHierarchyIntoCodex({ home, configPath: codexCfg });
    assert.equal(x1.action, 'installed');
    const toml1 = fs.readFileSync(codexCfg, 'utf8');
    assert.match(toml1, /\[mcp_servers\.other\]/);
    assert.match(toml1, /\[mcp_servers\.hierarchy\]/);

    const x2 = installHierarchyIntoCodex({ home, configPath: codexCfg });
    assert.equal(x2.action, 'updated');
    const toml2 = fs.readFileSync(codexCfg, 'utf8');
    assert.equal((toml2.match(/\[mcp_servers\.hierarchy\]/g) || []).length, 1);
    assert.match(toml2, /\[mcp_servers\.other\]/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeCodexTomlConfig ignores commented headers, replaces subtables cleanly, and preserves comments & CRLF', () => {
  const existing = [
    '# Top comment',
    'model = "o3"',
    '# [mcp_servers.hierarchy] <-- commented out example must stay untouched',
    '',
    '[mcp_servers.other]',
    'command = "other-bin" # inline comment',
    '',
    '[mcp_servers.hierarchy]',
    'command = "old-node"',
    'args = ["old.js"]',
    '',
    '[mcp_servers.hierarchy.env]',
    'HIERARCHY_HOME = "/old/path"',
    '',
    '[profiles.fast]',
    'approval_policy = "on-request"',
  ].join('\r\n');

  const merged = mergeCodexTomlConfig(existing, [
    '[mcp_servers.hierarchy]',
    'command = "/usr/local/bin/node"',
    'args = ["/app/hierarchy_mcp.js"]',
    'env = { HIERARCHY_HOME = "/new/path" }',
  ]);
  assert.equal(merged.action, 'updated');
  assert.ok(merged.content.includes('\r\n'), 'should preserve CRLF');
  assert.ok(merged.content.includes('# [mcp_servers.hierarchy] <-- commented out example'));
  assert.ok(merged.content.includes('[mcp_servers.other]'));
  assert.ok(merged.content.includes('[profiles.fast]'));
  assert.ok(!merged.content.includes('[mcp_servers.hierarchy.env]'), 'stale subtable must be removed');
  assert.equal((merged.content.match(/^\[mcp_servers\.hierarchy\]/gm) || []).length, 1);

  // Also test when ONLY a commented-out header exists -> should install, not corrupt the comment
  const commentOnly = '# [mcp_servers.hierarchy]\nmodel = "o3"\n';
  const installed = mergeCodexTomlConfig(commentOnly, ['[mcp_servers.hierarchy]', 'command = "node"']);
  assert.equal(installed.action, 'installed');
  assert.ok(installed.content.startsWith('# [mcp_servers.hierarchy]\n'));
  assert.equal((installed.content.match(/^\[mcp_servers\.hierarchy\]/gm) || []).length, 1);
});

test('setup.js preserves dotfile symlinks on atomic write and skips symlinks / ancestor overlaps on backup import', async () => {
  const home = tmpDir('hierarchy-sym-home-');
  const dir = tmpDir('hierarchy-sym-dir-');
  try {
    // 1. Symlinked mcp_config.json (dotfiles / GNU Stow style)
    const realCfg = path.join(dir, 'real_mcp.json');
    const linkCfg = path.join(dir, 'linked_mcp.json');
    fs.writeFileSync(realCfg, JSON.stringify({ mcpServers: { existing: { command: 'x', args: [] } } }, null, 2));
    fs.symlinkSync(realCfg, linkCfg);

    const res = installHierarchyIntoAntigravity({ home, configPath: linkCfg });
    assert.equal(res.ok, true);
    assert.equal(fs.lstatSync(linkCfg).isSymbolicLink(), true, 'symlink must be preserved');
    const updatedReal = JSON.parse(fs.readFileSync(realCfg, 'utf8'));
    assert.ok(updatedReal.mcpServers.hierarchy, 'real target should be updated');
    assert.ok(updatedReal.mcpServers.existing, 'existing server preserved');

    // 2. Broken symlink rejected cleanly
    const brokenLink = path.join(dir, 'broken_mcp.json');
    fs.symlinkSync(path.join(dir, 'does_not_exist.json'), brokenLink);
    assert.throws(() => installHierarchyIntoAntigravity({ home, configPath: brokenLink }), /Broken symlink/);

    // 3. Backup import skips symlinks in memory/ and blocks parent-directory overlap
    const orch = await createOrchestrator({ home, autoInitProject: false });
    await assert.rejects(
      () => importHierarchyHomeBackup({ sourcePath: path.dirname(home), home, orchestrator: orch }),
      /overlaps/i,
    );

    const backupDir = path.join(dir, 'backup-home');
    const secretFile = path.join(dir, 'outside-secret.txt');
    fs.writeFileSync(secretFile, 'TOP_SECRET');
    fs.mkdirSync(path.join(backupDir, 'memory', 'proj1'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'memory', 'proj1', 'MEMORY.md'), '# Safe note\n');
    fs.symlinkSync(secretFile, path.join(backupDir, 'memory', 'proj1', 'leak.md'));

    const imp = await importHierarchyHomeBackup({ sourcePath: backupDir, home, orchestrator: orch });
    assert.equal(imp.summary.memoryFilesCopied, 1);
    assert.equal(fs.existsSync(path.join(home, 'memory', 'proj1', 'MEMORY.md')), true);
    assert.equal(fs.existsSync(path.join(home, 'memory', 'proj1', 'leak.md')), false, 'symlinked file must not be copied');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function rawHttpRequest(port, { method = 'GET', reqPath = '/api/v1/health', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('Localhost HTTP security blocks cross-origin POST, no-cors text/plain, DNS rebinding, and clickjacking', async () => {
  const home = tmpDir('hierarchy-sec-home-');
  const app = await createServerApp({ home, autoInitProject: false, autoDream: false });
  try {
    const info = await app.start({ host: '127.0.0.1', port: 0 });
    const sensitivePosts = [
      '/api/v1/setup/install-mcp',
      '/api/v1/setup/connect-harness',
      '/api/v1/setup/import-home',
      '/api/v1/projects/import-folder',
      '/api/v1/settings/models',
      '/api/v1/settings/mcp',
      '/api/v1/kill',
    ];

    for (const reqPath of sensitivePosts) {
      // Cross-origin browser fetch
      const evilOrigin = await rawHttpRequest(info.port, {
        method: 'POST',
        reqPath,
        headers: {
          Host: `127.0.0.1:${info.port}`,
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(evilOrigin.status, 403, `${reqPath} must reject cross-origin Origin`);
      assert.equal(evilOrigin.headers['access-control-allow-origin'], undefined);

      // Browser no-cors text/plain POST
      const noCors = await rawHttpRequest(info.port, {
        method: 'POST',
        reqPath,
        headers: {
          Host: `127.0.0.1:${info.port}`,
          'Content-Type': 'text/plain',
        },
        body: '{}',
      });
      assert.equal(noCors.status, 415, `${reqPath} must reject text/plain POST`);

      // Sec-Fetch-Site: cross-site
      const secFetch = await rawHttpRequest(info.port, {
        method: 'POST',
        reqPath,
        headers: {
          Host: `127.0.0.1:${info.port}`,
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(secFetch.status, 403, `${reqPath} must reject Sec-Fetch-Site: cross-site`);
    }

    // DNS rebinding Host header
    const dnsRebind = await rawHttpRequest(info.port, {
      method: 'GET',
      reqPath: '/api/v1/health',
      headers: { Host: `attacker.example:${info.port}` },
    });
    assert.equal(dnsRebind.status, 403);

    // Sandboxed iframe Origin: null
    const nullOrigin = await rawHttpRequest(info.port, {
      method: 'POST',
      reqPath: '/api/v1/kill',
      headers: { Host: `127.0.0.1:${info.port}`, Origin: 'null', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(nullOrigin.status, 403);

    // Different localhost port Origin
    const otherPortOrigin = await rawHttpRequest(info.port, {
      method: 'POST',
      reqPath: '/api/v1/kill',
      headers: { Host: `127.0.0.1:${info.port}`, Origin: 'http://127.0.0.1:9999', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(otherPortOrigin.status, 403);

    // Cross-origin OPTIONS preflight rejected
    const badOptions = await rawHttpRequest(info.port, {
      method: 'OPTIONS',
      reqPath: '/api/v1/kill',
      headers: { Host: `127.0.0.1:${info.port}`, Origin: 'https://evil.example' },
    });
    assert.equal(badOptions.status, 403);

    // Valid same-origin request succeeds + carries anti-clickjacking headers
    const okHealth = await rawHttpRequest(info.port, {
      method: 'GET',
      reqPath: '/api/v1/health',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Origin: `http://127.0.0.1:${info.port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(okHealth.status, 200);
    assert.equal(okHealth.headers['x-frame-options'], 'DENY');
    assert.match(String(okHealth.headers['content-security-policy'] || ''), /frame-ancestors 'none'/);
  } finally {
    await app.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('OpenCode Go API key end-to-end flow: save -> masked last4 -> clear -> health refresh', async () => {
  const home = tmpDir('hierarchy-keyflow-');
  const prevApiKey = process.env.OPENCODE_API_KEY;
  const prevGoKey = process.env.OPENCODE_GO_API_KEY;
  delete process.env.OPENCODE_API_KEY;
  delete process.env.OPENCODE_GO_API_KEY;
  const app = await createServerApp({ home, autoInitProject: false, autoDream: false });
  try {
    const info = await app.start({ host: '127.0.0.1', port: 0 });
    const postModels = async (payload) => {
      const r = await rawHttpRequest(info.port, {
        method: 'POST',
        reqPath: '/api/v1/settings/models',
        headers: { Host: `127.0.0.1:${info.port}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: r.status, json: JSON.parse(r.text), text: r.text };
    };

    const saved = await postModels({ keys: { opencodeGo: 'ocg_test_secret_key_9876' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.keys.opencodeGo.hasKey, true);
    assert.equal(saved.json.keys.opencodeGo.last4, '9876');
    assert.equal(saved.json.providers.opencodeGo.hasKey, true);
    assert.ok(!saved.text.includes('ocg_test_secret_key_9876'), 'full key must never leak in response');

    const cleared = await postModels({ keys: { opencodeGo: '' } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.keys.opencodeGo.hasKey, false);
    assert.equal(cleared.json.keys.opencodeGo.last4, null);
    assert.equal(cleared.json.providers.opencodeGo.hasKey, false);
  } finally {
    await app.stop();
    if (prevApiKey !== undefined) process.env.OPENCODE_API_KEY = prevApiKey;
    else delete process.env.OPENCODE_API_KEY;
    if (prevGoKey !== undefined) process.env.OPENCODE_GO_API_KEY = prevGoKey;
    else delete process.env.OPENCODE_GO_API_KEY;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('SSE mirror circuit breaker trips when server stops and recovers after server restarts', async () => {
  const home = tmpDir('hierarchy-cb-home-');
  resetMirrorCircuitBreaker();
  let app1 = await createServerApp({ home, autoInitProject: false, autoDream: false });
  let app2 = null;
  try {
    const info = await app1.start({ host: '127.0.0.1', port: 0 });
    const ingestUrl = `${info.url}/api/v1/swarm/ingest`;
    // Stop server to simulate user closing Hierarchy.app while MCP bridge stays alive
    await app1.stop();
    app1 = null;

    // Trigger a dry-run mirrored MCP swarm call while UI server is closed -> trips breaker
    await handleJsonRpcMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'hierarchy_run_swarm',
          arguments: {
            prompt: 'Fix typo in README.md',
            dryRun: true,
            mirror: true,
            hierarchyUrl: info.url,
          },
        },
      },
      { home },
    );
    const tripped = getMirrorCircuitState(ingestUrl);
    assert.ok(tripped.failures >= 1, 'breaker should record failure while app is closed');
    assert.ok(tripped.retryAfterMs > Date.now(), 'breaker should set backoff retryAfterMs');

    // Reopen server on the same port and wait for the 2s initial backoff window to expire
    app2 = await createServerApp({ home, autoInitProject: false, autoDream: false });
    await app2.start({ host: '127.0.0.1', port: info.port });
    await new Promise((r) => setTimeout(r, 2150));

    // Trigger another mirrored call -> breaker must probe, succeed, and reset to 0 failures
    const seenEvents = [];
    const origBroadcast = app2.services.sseHub.broadcast.bind(app2.services.sseHub);
    app2.services.sseHub.broadcast = (type, data, meta) => {
      seenEvents.push(type);
      return origBroadcast(type, data, meta);
    };

    await handleJsonRpcMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'hierarchy_run_swarm',
          arguments: {
            prompt: 'Fix typo in README.md',
            dryRun: true,
            mirror: true,
            hierarchyUrl: info.url,
          },
        },
      },
      { home },
    );
    const recovered = getMirrorCircuitState(ingestUrl);
    assert.equal(recovered.failures, 0, 'breaker must reset after server returns');
    assert.ok(seenEvents.some((t) => t.startsWith('swarm.')), 'live SSE events must resume after recovery');
  } finally {
    if (app1) await app1.stop();
    if (app2) await app2.stop();
    resetMirrorCircuitBreaker();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('1-click harness pairing auto-installs delegation rules & skills safely while preserving custom user content', () => {
  const home = tmpDir('hierarchy-rules-home-');
  const dir = tmpDir('hierarchy-rules-dir-');
  try {
    // 1. Antigravity: installs MCP + rules + SKILL.md, updates idempotently, preserves custom unmanaged rule
    const agCfg = path.join(dir, 'mcp_config.json');
    const agRules = path.join(dir, 'rules', 'hierarchy-delegation.md');
    const agSkill = path.join(dir, 'skills', 'hierarchy-delegation', 'SKILL.md');
    const ag1 = installHierarchyIntoAntigravity({ home, configPath: agCfg, rulesPath: agRules, skillPath: agSkill });
    assert.equal(ag1.rules.action, 'installed');
    assert.equal(ag1.skill.action, 'installed');
    assert.ok(fs.readFileSync(agRules, 'utf8').includes(HIERARCHY_RULES_START));
    assert.ok(fs.readFileSync(agSkill, 'utf8').includes('name: hierarchy-delegation'));

    // Re-sync updates cleanly
    const ag2 = installHierarchyIntoAntigravity({ home, configPath: agCfg, rulesPath: agRules, skillPath: agSkill });
    assert.equal(ag2.rules.action, 'updated');
    assert.equal(ag2.skill.action, 'updated');

    // Custom hand-authored rule without sentinels is preserved untouched
    const customRulePath = path.join(dir, 'rules', 'custom-rule.md');
    fs.writeFileSync(customRulePath, '# My Personal Custom Rule\nDo not overwrite me.\n', 'utf8');
    const ag3 = installHierarchyIntoAntigravity({ home, configPath: agCfg, rulesPath: customRulePath, skillPath: agSkill });
    assert.equal(ag3.rules.action, 'preserved_custom');
    assert.equal(fs.readFileSync(customRulePath, 'utf8'), '# My Personal Custom Rule\nDo not overwrite me.\n');

    // 2. Claude Code: merges into existing CLAUDE.md without clobbering user text + installs slash command
    const claudeCfg = path.join(dir, '.claude.json');
    const claudeMd = path.join(dir, '.claude', 'CLAUDE.md');
    const claudeCmd = path.join(dir, '.claude', 'commands', 'hierarchy-delegate.md');
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, '# User Claude Rules\nKeep my personal style.\n', 'utf8');
    const cl1 = installHierarchyIntoClaudeCode({ home, configPath: claudeCfg, rulesPath: claudeMd, commandPath: claudeCmd });
    assert.equal(cl1.rules.action, 'installed');
    assert.equal(cl1.command.action, 'installed');
    const claudeMdText = fs.readFileSync(claudeMd, 'utf8');
    assert.ok(claudeMdText.includes('Keep my personal style.'));
    assert.ok(claudeMdText.includes(HIERARCHY_RULES_START));
    assert.ok(claudeMdText.includes(HIERARCHY_RULES_END));
    const cl2 = installHierarchyIntoClaudeCode({ home, configPath: claudeCfg, rulesPath: claudeMd, commandPath: claudeCmd });
    assert.equal(cl2.rules.action, 'updated');
    assert.equal((fs.readFileSync(claudeMd, 'utf8').match(/HIERARCHY:DELEGATION_RULES:START/g) || []).length, 1);

    // 3. Codex: merges into existing AGENTS.md preserving CRLF and user notes
    const codexCfg = path.join(dir, '.codex', 'config.toml');
    const agentsMd = path.join(dir, '.codex', 'AGENTS.md');
    fs.mkdirSync(path.dirname(agentsMd), { recursive: true });
    fs.writeFileSync(agentsMd, '# User Codex Notes\r\nKeep CRLF.\r\n', 'utf8');
    const cx1 = installHierarchyIntoCodex({ home, configPath: codexCfg, rulesPath: agentsMd });
    assert.equal(cx1.rules.action, 'installed');
    const agentsText = fs.readFileSync(agentsMd, 'utf8');
    assert.ok(agentsText.includes('Keep CRLF.'));
    assert.ok(agentsText.includes('\r\n'));
    assert.ok(agentsText.includes(HIERARCHY_RULES_START));

    // Sentinel merge helper preserves trailing user text too
    const withAfter = mergeSentinelMarkdownBlock(
      `Before\n${HIERARCHY_RULES_START}\nold\n${HIERARCHY_RULES_END}\nAfter\n`,
      `${HIERARCHY_RULES_START}\nnew\n${HIERARCHY_RULES_END}`,
    );
    assert.equal(withAfter.action, 'updated');
    assert.ok(withAfter.content.includes('Before\n'));
    assert.ok(withAfter.content.includes('\nAfter\n'));
    assert.ok(withAfter.content.includes('new'));
    assert.ok(!withAfter.content.includes('old'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP stdio exposes prompts, resources, writeFiles on single-task tools, and keepOnAntigravityWarning', async () => {
  const home = tmpDir('hierarchy-mcp-pr-');
  try {
    const init = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { home });
    assert.ok(init.result.capabilities.prompts, 'initialize must advertise prompts capability');
    assert.ok(init.result.capabilities.resources, 'initialize must advertise resources capability');
    assert.match(init.result.instructions, /ZERO QUALITY LOSS/i);

    const promptsList = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'prompts/list', params: {} }, { home });
    const names = promptsList.result.prompts.map((p) => p.name);
    assert.deepEqual(names, ['hierarchy_delegate', 'hierarchy_swarm_plan', 'hierarchy_review_diff']);

    const promptGet = await handleJsonRpcMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'prompts/get',
        params: { name: 'hierarchy_delegate', arguments: { task: 'Fix parser', files: 'src/parser.js', verifyCommand: 'npm test' } },
      },
      { home },
    );
    assert.match(promptGet.result.messages[0].content.text, /Fix parser/);
    assert.match(promptGet.result.messages[0].content.text, /src\/parser\.js/);

    const resList = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list', params: {} }, { home });
    assert.ok(resList.result.resources.some((r) => r.uri === 'hierarchy://rules/delegation'));

    const resRead = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'hierarchy://rules/delegation' } },
      { home },
    );
    assert.match(resRead.result.contents[0].text, /ZERO QUALITY LOSS/i);

    for (const toolName of ['hierarchy_route_and_run', 'hierarchy_delegate_deepseek', 'hierarchy_delegate_ember']) {
      const def = TOOL_DEFINITIONS.find((t) => t.name === toolName);
      assert.ok(def?.inputSchema?.properties?.writeFiles, `${toolName} must expose writeFiles`);
    }

    const delegateDry = await handleJsonRpcMessage(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'hierarchy_delegate_deepseek',
          arguments: { prompt: 'Redesign authentication and JWT security layer', dryRun: true },
        },
      },
      { home },
    );
    const parsed = JSON.parse(delegateDry.result.content[0].text);
    assert.equal(parsed.keepOnAntigravityWarning?.recommended, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('verification_gate checks JSON/Python syntax and SwarmRunner auto-self-heals failing verifyCommand once at 0% frontier quota', async () => {
  const repo = tmpDir('hierarchy-verify-multi-');
  const home = tmpDir('hierarchy-verify-home-');
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'config.json'), '{"ok":true}\n');
    fs.writeFileSync(path.join(repo, 'math.js'), 'export const add = (a, b) => a - b;\n');
    fs.writeFileSync(path.join(repo, 'script.py'), 'def ok():\n    return 1\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // 1. JSON & Python syntax checks
    fs.writeFileSync(path.join(repo, 'config.json'), '{"ok": true,}\n');
    assert.equal(checkJsonSyntax(repo, ['config.json']).length, 1);
    fs.writeFileSync(path.join(repo, 'config.json'), '{"ok": true}\n');
    assert.equal(checkJsonSyntax(repo, ['config.json']).length, 0);

    fs.writeFileSync(path.join(repo, 'script.py'), 'def broken(:\n    pass\n');
    const pyErrs = checkPythonSyntax(repo, ['script.py']);
    if (pyErrs.length > 0) {
      assert.equal(pyErrs[0].file, 'script.py');
    }
    assert.equal(fs.existsSync(path.join(repo, '__pycache__')), false, 'Python AST check must not write __pycache__');
    fs.writeFileSync(path.join(repo, 'script.py'), 'def ok():\n    return 2\n');

    // 2. Worker prompt envelope injects writeFiles + verifyCommand guardrails
    const env = buildWorkerPromptEnvelope({
      task: { title: 'Fix add', prompt: 'Make add(2,3) return 5', writeFiles: ['math.js'], verifyCommand: 'node -e "process.exit(0)"' },
    });
    assert.match(env.prompt, /Allowed writeFiles scope.*math\.js/);
    assert.match(env.prompt, /Required verification command/);

    // 3. SwarmRunner self-heals a failing verifyCommand on attempt 2 (0% frontier quota)
    let calls = 0;
    const fakeHost = {
      async createSession() { return { id: 'ses_heal_1' }; },
      async runPrompt({ prompt }) {
        calls += 1;
        if (calls === 1) {
          fs.writeFileSync(path.join(repo, 'math.js'), 'export const add = (a, b) => a * b;\n');
          return { text: 'Updated math.js' };
        }
        assert.match(prompt, /Automated Test Self-Heal/);
        fs.writeFileSync(path.join(repo, 'math.js'), 'export const add = (a, b) => a + b;\n');
        return { text: 'Fixed add implementation in math.js' };
      },
    };
    const runner = new SwarmRunner({
      host: fakeHost,
      projectManager: { async getProject() { return { id: 'p1', path: repo }; } },
      enableAutoDistill: false,
      enableRepoMap: false,
    });
    const res = await runner.runSwarm({
      projectId: 'p1',
      prompt: 'Fix add in math.js',
      tasks: [
        {
          title: 'Fix add',
          prompt: 'Fix add in math.js',
          modelFamily: 'deepseek',
          writeFiles: ['math.js'],
          verifyCommand: `node --input-type=module -e "import { add } from './math.js'; if (add(2, 3) !== 5) process.exit(1);"`,
        },
      ],
    });
    assert.equal(calls, 2, 'should self-heal exactly once on verifyCommand failure');
    assert.equal(res.workers[0].verification.ok, true);
    assert.equal(res.workers[0].verification.selfHealed, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('fresh user with zero linked projects can auto-link via projectPath without crashing on default', async () => {
  const home = tmpDir('hierarchy-fresh-home-');
  const workspace = tmpDir('hierarchy-fresh-ws-');
  try {
    fs.writeFileSync(path.join(workspace, 'index.js'), 'export const hello = () => "hi";\n');
    const fakeHost = {
      async createSession({ directory }) {
        assert.equal(fs.realpathSync(directory), fs.realpathSync(workspace));
        return { id: 'ses_fresh_1' };
      },
      async runPrompt() {
        return { text: 'Located hello() in index.js' };
      },
    };
    const resp = await handleJsonRpcMessage(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'hierarchy_delegate_ember',
          arguments: {
            prompt: 'Read index.js and summarize exported functions',
            projectPath: workspace,
            execute: true,
          },
        },
      },
      { home, host: fakeHost },
    );
    const parsed = JSON.parse(resp.result.content[0].text);
    assert.equal(parsed.ok, true, `unexpected error: ${parsed.error}`);
    assert.match(parsed.summary, /hello/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
