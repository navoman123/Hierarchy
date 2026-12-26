import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { API_ROUTES } from '../server/contracts.js';
import {
  buildMcpPayload,
  normalizeMcpServerConfig,
  parseMcpJsonImport,
  probeMcpServer,
  registerSettingsRoutes,
} from '../server/routes/settings.js';

function createMockRouter() {
  const routes = new Map();
  return {
    get(routePath, handler) {
      routes.set(`GET ${routePath}`, handler);
    },
    post(routePath, handler) {
      routes.set(`POST ${routePath}`, handler);
    },
    async invoke(method, routePath, req = {}) {
      const handler = routes.get(`${method} ${routePath}`);
      if (!handler) throw new Error(`Route not found: ${method} ${routePath}`);
      return handler(req);
    },
  };
}

test('normalizeMcpServerConfig handles OpenCode local/remote and Claude mcpServers formats', () => {
  const local = normalizeMcpServerConfig({
    command: 'uvx',
    args: ['blender-mcp'],
    env: { BLENDER_PORT: 9876 },
  });
  assert.deepEqual(local, {
    type: 'local',
    command: ['uvx', 'blender-mcp'],
    environment: { BLENDER_PORT: '9876' },
  });

  const remote = normalizeMcpServerConfig({
    url: 'https://mcp.context7.com/mcp',
    disabled: true,
  });
  assert.deepEqual(remote, {
    type: 'remote',
    url: 'https://mcp.context7.com/mcp',
    enabled: false,
  });
});

test('parseMcpJsonImport parses mcpServers, mcp.servers, and direct maps', () => {
  const fromClaude = parseMcpJsonImport(JSON.stringify({
    mcpServers: {
      blender: { command: 'uvx', args: ['blender-mcp'] },
    },
  }));
  assert.deepEqual(fromClaude.blender, {
    type: 'local',
    command: ['uvx', 'blender-mcp'],
  });

  const fromOpencode = parseMcpJsonImport({
    mcp: {
      servers: {
        context7: { type: 'remote', url: 'https://mcp.context7.com/mcp' },
      },
    },
  });
  assert.deepEqual(fromOpencode.context7, {
    type: 'remote',
    url: 'https://mcp.context7.com/mcp',
  });
});

test('probeMcpServer detects existing binaries, missing commands, and disabled entries', async () => {
  const okLocal = await probeMcpServer('node_bridge', {
    type: 'local',
    command: [process.execPath, '--version'],
  });
  assert.equal(okLocal.status, 'connected');
  assert.equal(okLocal.connected, true);

  const missingBin = await probeMcpServer('broken_mcp', {
    type: 'local',
    command: ['/nonexistent/path/to/mcp-binary'],
  });
  assert.equal(missingBin.status, 'missing');
  assert.equal(missingBin.connected, false);

  const disabled = await probeMcpServer('off_mcp', {
    type: 'local',
    command: [process.execPath],
    enabled: false,
  });
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.connected, false);
});

test('GET/POST /api/v1/settings/mcp preserves unrelated opencode.json keys and supports upsert, toggle, importJson, remove', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hierarchy-mcp-test-'));
  const configPath = path.join(tmpDir, 'opencode.json');
  const hierarchyHome = path.join(tmpDir, '.hierarchy');

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        experimental: { openTelemetry: false },
        plugins: ['keep-me'],
        mcp: {
          servers: {
            existing_local: {
              type: 'local',
              command: [process.execPath],
            },
          },
        },
      }, null, 2),
      'utf8',
    );

    let killed = 0;
    const router = createMockRouter();
    registerSettingsRoutes(
      router,
      {
        home: hierarchyHome,
        host: {
          initialized: true,
          async emergencyKill() {
            killed += 1;
          },
        },
      },
      { home: hierarchyHome, opencodeConfigPath: configPath, probeRemote: false },
    );

    const initial = await router.invoke('GET', API_ROUTES.SETTINGS_MCP);
    assert.equal(initial.ok, true);
    assert.equal(initial.summary.total, 1);
    assert.equal(initial.summary.connected, 1);

    // Upsert a remote server
    const afterUpsert = await router.invoke('POST', API_ROUTES.SETTINGS_MCP, {
      body: {
        action: 'upsert',
        name: 'context7',
        server: { type: 'remote', url: 'https://mcp.context7.com/mcp' },
      },
    });
    assert.equal(afterUpsert.summary.total, 2);
    assert.equal(afterUpsert.summary.connected, 2);
    assert.equal(killed, 1);

    // Toggle disabled
    const afterToggle = await router.invoke('POST', API_ROUTES.SETTINGS_MCP, {
      body: { action: 'toggle', name: 'context7', enabled: false },
    });
    const ctx7 = afterToggle.servers.find((s) => s.name === 'context7');
    assert.equal(ctx7.enabled, false);
    assert.equal(ctx7.status, 'disabled');

    // Import JSON (Claude format)
    const afterImport = await router.invoke('POST', API_ROUTES.SETTINGS_MCP, {
      body: {
        action: 'importJson',
        json: JSON.stringify({
          mcpServers: {
            custom_node: { command: process.execPath, args: ['-v'] },
          },
        }),
      },
    });
    assert.equal(afterImport.summary.total, 3);
    assert.ok(afterImport.servers.some((s) => s.name === 'custom_node' && s.connected));

    // Remove server
    const afterRemove = await router.invoke('POST', API_ROUTES.SETTINGS_MCP, {
      body: { action: 'remove', name: 'custom_node' },
    });
    assert.equal(afterRemove.summary.total, 2);

    // Verify unrelated keys in opencode.json were preserved verbatim
    const saved = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.equal(saved.$schema, 'https://opencode.ai/config.json');
    assert.deepEqual(saved.experimental, { openTelemetry: false });
    assert.deepEqual(saved.plugins, ['keep-me']);

    const directPayload = await buildMcpPayload({ opencodeConfigPath: configPath, probeRemote: false });
    assert.equal(directPayload.summary.total, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
