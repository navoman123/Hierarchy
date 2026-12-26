import { API_ROUTES, ERROR_CODES } from '../contracts.js';
import { HttpError, jsonResponse } from '../http_router.js';
import { createSwarmRunner } from '../swarm/swarm_runner.js';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampWorkerCount(raw) {
  let value = raw;
  if (Array.isArray(value)) value = value.length;
  let num = Number(value);
  if (!Number.isFinite(num)) num = 6;
  return Math.min(24, Math.max(1, Math.floor(num)));
}

export function registerSwarmRoutes(router, orchestrator, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const orch = isPlainObject(orchestrator) ? orchestrator : {};
  let runner =
    opts.swarmRunner ??
    opts.runner ??
    (orchestrator && typeof orchestrator.startSwarm === 'function' ? orchestrator : null) ??
    orch.swarmRunner ??
    null;

  function getRunner() {
    if (runner) return runner;
    runner = createSwarmRunner({
      host: opts.host ?? orch.host,
      scopeRouter: opts.scopeRouter ?? opts.router ?? orch.scopeRouter ?? orch.router,
      sseHub: opts.sseHub ?? orch.sseHub,
      broadcast: opts.broadcast,
      onEvent: opts.onEvent,
      emit: opts.emit,
      projectManager: opts.projectManager ?? orch.projectManager,
      memoryRepo: opts.memoryRepo ?? orch.memoryRepo,
      now: opts.now ?? orch.now,
      maxConcurrency: opts.maxConcurrency ?? opts.swarmMaxConcurrency,
    });
    try {
      if (orch && !orch.swarmRunner) orch.swarmRunner = runner;
    } catch {
      // orchestrator may be frozen; the closure still owns the runner
    }
    return runner;
  }

  router.post(API_ROUTES.SWARM_RUN, async ({ body }) => {
    if (!isPlainObject(body)) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'Request body must be a JSON object.');
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'prompt is required and must be a non-empty string.');
    }
    if (body.tasks !== undefined && body.tasks !== null && !Array.isArray(body.tasks)) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'tasks must be an array.');
    }
    if (body.projectId !== undefined && body.projectId !== null && typeof body.projectId !== 'string') {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'projectId must be a string.');
    }
    if (
      body.maxConcurrency !== undefined &&
      body.maxConcurrency !== null &&
      !Number.isFinite(Number(body.maxConcurrency))
    ) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'maxConcurrency must be a number.');
    }
    const attachments =
      body.attachments === undefined || body.attachments === null ? [] : body.attachments;
    if (!Array.isArray(attachments)) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'attachments must be an array.');
    }
    for (const attachment of attachments) {
      if (!isPlainObject(attachment)) {
        throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'Each attachment must be an object.');
      }
    }
    let resolvedProjectId = body.projectId ?? undefined;
    if (!resolvedProjectId) {
      const pm = opts.projectManager ?? orch.projectManager;
      if (pm && typeof pm.getActiveProject === 'function') {
        try {
          const active = await pm.getActiveProject();
          if (active?.id) resolvedProjectId = active.id;
        } catch {
          // keep undefined if no active project
        }
      }
    }
    let started;
    try {
      started = getRunner().startSwarm({
        prompt,
        tasks: Array.isArray(body.tasks) ? body.tasks : undefined,
        projectId: resolvedProjectId,
        maxConcurrency: body.maxConcurrency ?? undefined,
        ...(body.isolatedWorktrees !== undefined ? { isolatedWorktrees: Boolean(body.isolatedWorktrees) } : {}),
        attachments,
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.code === ERROR_CODES.BAD_REQUEST || error?.statusCode === 400) {
        throw new HttpError(400, ERROR_CODES.BAD_REQUEST, error.message || 'Invalid swarm request.');
      }
      throw error;
    }
    return jsonResponse(202, {
      ok: true,
      swarmId: started.swarmId,
      runId: started.runId,
      checklist: started.checklist,
    });
  });

  router.post(API_ROUTES.SWARM_INGEST, ({ body }) => {
    if (!isPlainObject(body)) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'Request body must be a JSON object.');
    }
    let result;
    try {
      result = getRunner().ingest(body);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        400,
        ERROR_CODES.BAD_REQUEST,
        error?.message || 'Invalid swarm event.',
      );
    }
    const events = Array.isArray(result?.events) ? result.events : [];
    return jsonResponse(200, {
      ok: true,
      ingested: events.length,
      events,
    });
  });

  router.post(API_ROUTES.SWARM_SIMULATE, ({ body }) => {
    if (!isPlainObject(body)) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'Request body must be a JSON object.');
    }
    const workerCount = clampWorkerCount(body.workers ?? body.workerCount ?? body.count ?? 6);
    const prompt = typeof body.prompt === 'string' ? body.prompt : undefined;
    let started;
    try {
      started = getRunner().simulate({
        workers: workerCount,
        workerCount,
        prompt,
        durationMs: body.durationMs,
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.code === ERROR_CODES.BAD_REQUEST || error?.statusCode === 400) {
        throw new HttpError(400, ERROR_CODES.BAD_REQUEST, error.message || 'Invalid simulate request.');
      }
      throw error;
    }
    return jsonResponse(202, {
      ok: true,
      swarmId: started.swarmId,
      runId: started.runId,
      workerCount: started.workerCount,
      checklist: started.checklist,
      durationMs: started.durationMs,
    });
  });

  router.post(API_ROUTES.SWARM_STOP_ONE, ({ params }) => {
    const swarmId = params.swarmId;
    const result = getRunner().stopSwarm(swarmId);
    return { ok: true, ...result };
  });

  router.post(API_ROUTES.SWARM_STOP, () => {
    const runner = getRunner();
    const result =
      typeof runner.stopAll === 'function'
        ? runner.stopAll()
        : { ok: true, stopped: 0, swarms: [] };
    return { ok: true, ...result };
  });

  router.get(API_ROUTES.SWARM_ACTIVE, () => {
    const active = getRunner().getActive();
    return {
      ok: true,
      ...active,
    };
  });
}
