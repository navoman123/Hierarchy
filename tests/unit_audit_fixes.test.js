import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadSettings } from '../server/routes/settings.js';
import { AdaptiveRouter } from '../server/router/adaptive_router.js';
import { TOOL_DEFINITIONS } from '../server/mcp/hierarchy_mcp.js';

test('loadSettings reads array-format legacy keys.json and skips disabled keys', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-settings-'));
  try {
    fs.writeFileSync(
      path.join(tmpHome, 'keys.json'),
      JSON.stringify({
        version: 1,
        keys: [
          { id: 'disabled-oc', provider: 'opencodeGo', key: 'sk-disabled', enabled: false },
          { id: 'primary-oc', provider: 'opencodeGo', key: 'sk-active-1234', enabled: true },
        ],
      }),
      'utf8',
    );
    const settings = loadSettings(tmpHome);
    assert.equal(settings.keys.opencodeGo, 'sk-active-1234');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('AdaptiveRouter ignores user-stopped telemetry rows instead of counting them as failures', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-adaptive-'));
  try {
    const rows = [
      { taskTitle: 'Fix login bug', modelFamily: 'ember', status: 'stopped' },
      { taskTitle: 'Fix header bug', modelFamily: 'ember', status: 'stopped' },
      { taskTitle: 'Fix modal bug', modelFamily: 'ember', status: 'stopped' },
      { taskTitle: 'Fix button bug', modelFamily: 'ember', status: 'stopped' },
      { taskTitle: 'Fix footer bug', modelFamily: 'ember', status: 'done', verificationOk: true },
    ];
    fs.writeFileSync(
      path.join(tmpHome, 'swarm_telemetry.jsonl'),
      `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
    const router = new AdaptiveRouter({ home: tmpHome });
    const posteriors = router.loadPosteriors();
    const emberBugfix = posteriors.get('bugfix:ember');
    assert.ok(emberBugfix);
    assert.equal(emberBugfix.count, 1);
    assert.equal(emberBugfix.successes, 1);
    assert.equal(emberBugfix.failures, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Single-task MCP delegation tools expose verifyCommand in inputSchema', () => {
  for (const name of ['hierarchy_route_and_run', 'hierarchy_delegate_deepseek', 'hierarchy_delegate_ember']) {
    const tool = TOOL_DEFINITIONS.find((t) => t.name === name);
    assert.ok(tool, `Expected tool ${name}`);
    assert.equal(tool.inputSchema?.properties?.verifyCommand?.type, 'string');
  }
});
