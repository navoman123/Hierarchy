import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHierarchyHome } from '../server/contracts.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(scriptDir, '../server/mcp/hierarchy_mcp.js');

const config = {
  mcpServers: {
    hierarchy: {
      command: process.execPath,
      args: [serverEntry],
      env: {
        HIERARCHY_HOME: resolveHierarchyHome(process.env.HIERARCHY_HOME),
        HIERARCHY_UI_URL: 'http://127.0.0.1:4317',
      },
    },
  },
};

process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
