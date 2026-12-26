/**
 * Hierarchy v4 Frame - server entrypoint.
 *
 * createServerApp(options) wires services, routes and SSE without listening;
 * call app.start({ port, host }) to bind the HTTP server.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_NAME,
  DEFAULT_HOST,
  DEFAULT_PORT,
  HIERARCHY_HOME_ENV,
  SSE_EVENTS,
  resolveHierarchyHome,
} from './contracts.js';
import { createSseHub } from './sse_hub.js';
import { createHttpRouter } from './http_router.js';
import { createOrchestrator } from './orchestrator.js';
import { registerMetaRoutes } from './routes/meta.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerMemoryRoutes } from './routes/memory.js';
import { registerSwarmRoutes } from './routes/swarm.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSetupRoutes } from './routes/setup.js';
import { createSwarmRunner } from './swarm/swarm_runner.js';

function pickDuration(optionValue, envName, fallback) {
  if (optionValue !== undefined && optionValue !== null) {
    const num = Number(optionValue);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  const raw = process.env[envName];
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const num = Number(raw);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return fallback;
}

function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(
      (value) => finish(value),
      () => finish(fallback),
    );
  });
}

function envDefaultPort() {
  for (const key of ['HIERARCHY_PORT', 'PORT']) {
    const raw = process.env[key];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const num = Number(raw);
      if (Number.isInteger(num) && num >= 0 && num <= 65535) return num;
    }
  }
  return DEFAULT_PORT;
}

function envDefaultHost() {
  const raw = process.env.HIERARCHY_HOST;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') return String(raw).trim();
  return DEFAULT_HOST;
}

function formatUrlHost(host) {
  const value = String(host || DEFAULT_HOST);
  if (value.includes(':') && !value.startsWith('[')) return `[${value}]`;
  return value;
}

export async function createServerApp(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const home = resolveHierarchyHome(opts.home ?? process.env[HIERARCHY_HOME_ENV]);
  const sseHub = opts.sseHub ?? createSseHub({ heartbeatMs: opts.heartbeatMs, now: opts.now });
  const orchestrator = await createOrchestrator({
    ...opts,
    home,
    sseHub,
  });

  const swarmRunner =
    opts.swarmRunner ??
    createSwarmRunner({
      host: orchestrator.host,
      scopeRouter: orchestrator.scopeRouter,
      sseHub,
      projectManager: orchestrator.projectManager,
      memoryRepo: orchestrator.memoryRepo,
      now: opts.now,
      maxConcurrency: opts.swarmMaxConcurrency ?? opts.maxSwarmConcurrency,
    });
  try {
    orchestrator.swarmRunner = swarmRunner;
  } catch {
    // keep going; services still exposes the runner
  }

  const services = {
    projectManager: orchestrator.projectManager,
    memoryRepo: orchestrator.memoryRepo,
    dreamer: orchestrator.dreamer,
    scopeRouter: orchestrator.scopeRouter,
    swarmRunner,
    sseHub,
    host: orchestrator.host,
    orchestrator,
  };

  const router = createHttpRouter({
    webRoot: opts.webRoot,
    context: { orchestrator, services },
  });
  registerMetaRoutes(router, orchestrator);
  registerProjectRoutes(router, orchestrator);
  registerRunRoutes(router, orchestrator);
  registerMemoryRoutes(router, orchestrator);
  registerSwarmRoutes(router, orchestrator, { swarmRunner });
  registerSettingsRoutes(router, orchestrator, { home, swarmRunner });
  registerSetupRoutes(router, orchestrator, { home });

  const httpServer = router.createServer();
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 0;
  httpServer.keepAliveTimeout = 0;
  httpServer.setTimeout(0);

  const autoDreamEnabled =
    opts.autoDream !== false && process.env.HIERARCHY_DISABLE_AUTO_DREAM !== '1';
  if (autoDreamEnabled && typeof orchestrator.dreamer?.startIdleTimer === 'function') {
    const intervalMs = pickDuration(opts.dreamIntervalMs, 'HIERARCHY_DREAM_INTERVAL_MS', 60000);
    const idleMs = pickDuration(opts.dreamIdleMs, 'HIERARCHY_DREAM_IDLE_MS', 300000);
    try {
      orchestrator.dreamer.startIdleTimer({
        getProjectId: async () => {
          try {
            const project = await orchestrator.projectManager.getActiveProject();
            return project?.id ?? null;
          } catch {
            return null;
          }
        },
        intervalMs,
        idleMs,
        onDream: (record) => {
          const projectId = record?.projectId ?? null;
          try {
            sseHub.broadcast(SSE_EVENTS.DREAM_DONE, { projectId, dream: record });
            sseHub.broadcast(SSE_EVENTS.MEMORY_UPDATED, {
              projectId,
              reason: 'dream',
              commitSha: record?.commitSha ?? null,
              files: Array.isArray(record?.files) ? record.files : [],
            });
          } catch {
            // heartbeat/broadcast errors are best-effort
          }
        },
      });
    } catch {
      // Auto-dream timer failures must not block boot.
    }
  }

  let startInfo = null;
  let stopPromise = null;

  async function start({ port, host } = {}) {
    if (startInfo) return { ...startInfo };
    let wantPort;
    if (port !== undefined && port !== null) {
      const num = typeof port === 'number' ? port : Number(String(port).trim());
      if (!Number.isInteger(num) || num < 0 || num > 65535) {
        throw new Error(`Invalid port: ${port}`);
      }
      wantPort = num;
    } else {
      wantPort = envDefaultPort();
    }
    const wantHost =
      host !== undefined && host !== null && String(host).trim() !== ''
        ? String(host).trim()
        : envDefaultHost();

    if (!httpServer.listening) {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          httpServer.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          httpServer.removeListener('error', onError);
          resolve();
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        try {
          httpServer.listen(wantPort, wantHost);
        } catch (error) {
          httpServer.removeListener('error', onError);
          httpServer.removeListener('listening', onListening);
          reject(error);
        }
      });
    }

    const address = httpServer.address();
    const actualPort =
      address && typeof address === 'object' && Number.isInteger(address.port)
        ? address.port
        : wantPort;
    const actualHost =
      address && typeof address === 'object' && address.address ? address.address : wantHost;
    const url = `http://${formatUrlHost(actualHost)}:${actualPort}`;
    startInfo = { port: actualPort, host: actualHost, url };
    return { ...startInfo };
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try {
        await orchestrator.dreamer.stopIdleTimer();
      } catch {
        // ignore
      }
      try {
        swarmRunner.stopAll();
      } catch {
        // ignore
      }
      for (const run of orchestrator.runs.values()) {
        if (run.stopped || run._finalized) continue;
        run.stopped = true;
        if (!run.stopReason) run.stopReason = 'server_shutdown';
        const controller = run._controller;
        if (controller && typeof controller.abort === 'function') {
          try {
            controller.abort();
          } catch {
            // ignore
          }
        }
      }
      try {
        sseHub.close();
      } catch {
        // ignore
      }
      if (typeof orchestrator.host?.dispose === 'function') {
        await withTimeout(
          Promise.resolve()
            .then(() => orchestrator.host.dispose())
            .catch(() => {}),
          5000,
          undefined,
        );
      }
      if (httpServer.listening) {
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, 2000);
          if (typeof timer.unref === 'function') timer.unref();
          try {
            httpServer.close(finish);
          } catch {
            finish();
          }
          try {
            if (typeof httpServer.closeAllConnections === 'function') {
              httpServer.closeAllConnections();
            }
          } catch {
            // ignore
          }
          try {
            if (typeof httpServer.closeIdleConnections === 'function') {
              httpServer.closeIdleConnections();
            }
          } catch {
            // ignore
          }
        });
      }
      startInfo = null;
    })();
    return stopPromise;
  }

  return {
    server: httpServer,
    httpServer,
    services,
    start,
    stop,
    get url() {
      return startInfo ? startInfo.url : null;
    },
    get port() {
      return startInfo ? startInfo.port : null;
    },
    get home() {
      return home;
    },
  };
}

async function runCli() {
  const app = await createServerApp();
  let info;
  try {
    info = await app.start();
  } catch (error) {
    try {
      await app.stop();
    } catch {
      // ignore cleanup failure while boot failed
    }
    throw error;
  }
  const pidFile = path.join(app.home, 'server.pid');
  try {
    fs.mkdirSync(app.home, { recursive: true });
    fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
  } catch {
    // non-fatal
  }
  const removePidFile = () => {
    try {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {
      // ignore
    }
  };
  console.log(`${APP_NAME} listening on ${info.url}`);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const force = setTimeout(() => {
      removePidFile();
      process.exit(0);
    }, 5000);
    if (typeof force.unref === 'function') force.unref();
    Promise.resolve(app.stop()).then(
      () => {
        removePidFile();
        clearTimeout(force);
        process.exit(0);
      },
      () => {
        removePidFile();
        clearTimeout(force);
        process.exit(1);
      },
    );
  };
  process.once('exit', removePidFile);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const argvPath = path.resolve(process.argv[1]);
    const selfPath = fileURLToPath(import.meta.url);
    if (argvPath === selfPath) return true;
    return fs.realpathSync(argvPath) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
})();

if (isMain) {
  runCli().catch((error) => {
    try {
      console.error(`Hierarchy failed to start: ${error?.message || error}`);
    } catch {
      // ignore
    }
    process.exit(1);
  });
}

export { createSseHub, createHttpRouter, createOrchestrator, createSwarmRunner };
export default createServerApp;
