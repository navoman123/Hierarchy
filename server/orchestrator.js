/**
 * Monitor Orchestrator: owns core services for the MCP-first Hierarchy Monitor:
 * project management, Git-backed memory & auto-dreaming, scope routing,
 * swarm emergency-kill, rollback, and bootstrap/health payloads.
 */

import {
  APP_NAME,
  APP_VERSION,
  ERROR_CODES,
  RUN_STATES,
  SSE_EVENTS,
  resolveHierarchyHome,
} from './contracts.js';
import { HttpError, jsonResponse } from './http_router.js';
import { createSseHub } from './sse_hub.js';
import { ProjectManager, rollbackProjectFiles } from './projects/project_manager.js';
import { MemoryRepo } from './memory/memory_repo.js';
import { Dreamer } from './memory/dreamer.js';
import { ScopeRouter } from './router/scope_router.js';
import { createOpenCodeHost } from './engine/opencode_host.js';

const MAX_ATTACHMENTS = 20;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function envMs(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function resolveMs(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return 0;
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

function parseDiffFiles(rawDiff) {
  const files = [];
  const seen = new Set();
  for (const line of String(rawDiff ?? '').split(/\r?\n/)) {
    const match = line.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (!match) continue;
    const filePath = match[2].trim();
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    files.push({ path: filePath, status: 'modified' });
  }
  return files;
}

export async function createOrchestrator(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const home = resolveHierarchyHome(opts.home);
  const rawNow = typeof opts.now === 'function' ? opts.now : () => new Date();
  const clockDate = () => {
    try {
      const value = rawNow();
      const date = value instanceof Date ? value : new Date(value);
      return Number.isNaN(date.getTime()) ? new Date() : date;
    } catch {
      return new Date();
    }
  };
  const isoNow = () => clockDate().toISOString();
  const msNow = () => clockDate().getTime();

  const startedAtMs = Date.now();
  const sseHub = opts.sseHub ?? createSseHub({ now: rawNow, heartbeatMs: opts.heartbeatMs });
  const projectManager = opts.projectManager ?? new ProjectManager({ home, clock: clockDate });
  const memoryRepo = opts.memoryRepo ?? new MemoryRepo({ home, now: clockDate, projectManager });
  const dreamIdleMs = resolveMs(opts.dreamIdleMs, envMs('HIERARCHY_DREAM_IDLE_MS'), 300000);
  const dreamIntervalMs = resolveMs(opts.dreamIntervalMs, envMs('HIERARCHY_DREAM_INTERVAL_MS'), 60000);
  const dreamer =
    opts.dreamer ??
    new Dreamer({
      memoryRepo,
      projectManager,
      now: clockDate,
      idleMs: dreamIdleMs,
      idleCheckIntervalMs: dreamIntervalMs,
    });
  const scopeRouter = opts.scopeRouter ?? new ScopeRouter({ home, now: msNow });
  const host = opts.host ?? createOpenCodeHost({
    home,
    ...(isPlainObject(opts.hostOptions) ? opts.hostOptions : {}),
  });
  const autoInitProject = opts.autoInitProject !== false;
  const runs = new Map();

  function badRequest(message, details) {
    return new HttpError(400, ERROR_CODES.BAD_REQUEST, message, details);
  }

  function notFound(message) {
    return new HttpError(404, ERROR_CODES.NOT_FOUND, message);
  }

  function broadcast(type, data, broadcastOpts = {}) {
    try {
      sseHub.broadcast(type, data, broadcastOpts);
    } catch {
      // Broadcast errors must never crash callers.
    }
  }

  function ensureProjectMemory(project, { forceInit = false } = {}) {
    if (!project || !project.id) return;
    if (project.path) memoryRepo.setProjectRoot(project.id, project.path);
    if (forceInit || !memoryRepo.isInitialized(project.id)) {
      memoryRepo.initProject(project.id, {
        projectName: project.name ?? null,
        projectRoot: project.path ?? null,
      });
    }
  }

  async function ensureDefaultProject() {
    const project = await projectManager.ensureDefaultProject();
    try {
      ensureProjectMemory(project, { forceInit: true });
    } catch {
      // Memory initialization failure must not prevent the server from booting.
    }
    return project;
  }

  async function resolveActiveProject() {
    let project = await projectManager.getActiveProject();
    if (!project) project = await ensureDefaultProject();
    if (!project) {
      throw new HttpError(404, ERROR_CODES.NO_ACTIVE_PROJECT, 'No active project');
    }
    return project;
  }

  async function resolveProject(projectId) {
    if (projectId !== undefined && projectId !== null) {
      if (typeof projectId !== 'string' || !projectId.trim()) {
        throw badRequest('projectId must be a non-empty string');
      }
      const project = await projectManager.getProject(projectId.trim());
      if (!project) throw notFound(`Project not found: ${projectId}`);
      return project;
    }
    return resolveActiveProject();
  }

  async function handleEmergencyKill() {
    let swarmResult = { ok: true, stopped: 0, swarms: [] };
    const swarmRunner = orchestrator.swarmRunner ?? opts.swarmRunner;
    if (swarmRunner && typeof swarmRunner.stopAll === 'function') {
      try {
        swarmResult = swarmRunner.stopAll() || swarmResult;
      } catch {
        // Swarm stop failures must not prevent emergency kill.
      }
    }
    let hostResult = null;
    if (typeof host.emergencyKill === 'function') {
      hostResult = await withTimeout(
        Promise.resolve()
          .then(() => host.emergencyKill())
          .catch(() => null),
        5000,
        null,
      );
    }
    const stoppedSwarms = Array.isArray(swarmResult?.swarms)
      ? swarmResult.swarms.filter((item) => item?.stopped)
      : [];
    return {
      ok: true,
      killed: true,
      runIds: [],
      swarmsStopped: stoppedSwarms.length || Number(swarmResult?.stopped) || 0,
      swarmIds: stoppedSwarms.map((item) => item.swarmId).filter(Boolean),
      orphansCleaned: Number.isFinite(Number(hostResult?.orphansCleaned))
        ? Number(hostResult.orphansCleaned)
        : 0,
      state: RUN_STATES.IDLE,
    };
  }

  async function previewRoute(body) {
    if (!isPlainObject(body)) throw badRequest('Request body must be a JSON object.');
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      throw badRequest('prompt is required');
    }
    const attachments =
      body.attachments === undefined || body.attachments === null ? [] : body.attachments;
    if (!Array.isArray(attachments)) throw badRequest('attachments must be an array');
    if (attachments.length > MAX_ATTACHMENTS) {
      throw badRequest(`attachments must contain at most ${MAX_ATTACHMENTS} entries`);
    }
    let route;
    try {
      route = await scopeRouter.preview({
        prompt: body.prompt,
        attachments,
        override: body.override ?? null,
        failureCount: body.failureCount,
      });
    } catch (error) {
      if (error?.code === ERROR_CODES.BAD_REQUEST) {
        throw new HttpError(400, ERROR_CODES.BAD_REQUEST, error.message);
      }
      throw error;
    }
    return { ok: true, route };
  }

  async function getEngineHealth() {
    if (typeof host.getHealth !== 'function') return { ok: true, mode: 'injected' };
    try {
      const raw = await host.getHealth();
      if (!isPlainObject(raw)) return { ok: true, mode: 'injected' };
      return {
        ...raw,
        ok: typeof raw.ok === 'boolean' ? raw.ok : true,
        mode: raw.mode || 'injected',
      };
    } catch (error) {
      return {
        ok: false,
        mode: 'unavailable',
        lastError: error?.message ? String(error.message) : 'Engine health check failed',
      };
    }
  }

  async function getHealthPayload() {
    const engine = await getEngineHealth();
    return {
      ok: true,
      status: 'ok',
      version: APP_VERSION,
      uptimeSec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      timestamp: isoNow(),
      engine,
    };
  }

  async function getBootstrapPayload() {
    const activeProject = await resolveActiveProject();
    try {
      ensureProjectMemory(activeProject);
    } catch {
      // best effort
    }
    const [projects, health] = await Promise.all([
      projectManager.listProjects(),
      getHealthPayload(),
    ]);
    const quota = scopeRouter.getTelemetry();
    let memory = null;
    try {
      memory = memoryRepo.getSummary(activeProject.id);
    } catch {
      memory = null;
    }
    let git = { branch: null, dirtyCount: 0 };
    try {
      if (typeof projectManager.getGitSummary === 'function') {
        const summary = await projectManager.getGitSummary(activeProject.id);
        git = {
          branch: summary?.branch ?? null,
          dirtyCount: Number.isFinite(summary?.dirtyCount) ? summary.dirtyCount : 0,
        };
      }
    } catch {
      git = { branch: null, dirtyCount: 0 };
    }
    return {
      ok: true,
      version: APP_VERSION,
      app: APP_NAME,
      mode: 'monitor',
      health,
      projects,
      activeProjectId: activeProject.id,
      activeProject,
      git,
      quota,
      memory,
      autoDream: {
        engine: 'local-git-zero-llm',
        semanticCleanupOwner: 'antigravity',
        idleMs: dreamIdleMs,
        intervalMs: dreamIntervalMs,
      },
    };
  }

  async function getProjectGitPayload(projectId) {
    let project = null;
    if (projectId !== undefined && projectId !== null) {
      if (typeof projectId !== 'string' || !projectId.trim()) {
        throw badRequest('projectId must be a non-empty string');
      }
      project = await projectManager.getProject(projectId.trim());
      if (!project) throw notFound(`Project not found: ${projectId}`);
    } else {
      project = await projectManager.getActiveProject();
      if (!project) {
        throw new HttpError(404, ERROR_CODES.NO_ACTIVE_PROJECT, 'No active project');
      }
    }
    const status = await projectManager.getGitStatus(project.id);
    return { ok: true, ...status };
  }

  async function rollbackRun(runId) {
    const run = runs.get(String(runId));
    const swarmRunner = orchestrator.swarmRunner ?? opts.swarmRunner;
    const diff = run?.diff ?? (typeof swarmRunner?.getRunDiff === 'function' ? swarmRunner.getRunDiff(String(runId)) : null);
    if (!run && !diff) throw notFound(`Run not found: ${runId}`);
    const activeProject = await projectManager.getActiveProject();
    if (!activeProject) {
      throw new HttpError(404, ERROR_CODES.NO_ACTIVE_PROJECT, 'No active project');
    }
    if (run?.projectId && run.projectId !== activeProject.id) {
      throw new HttpError(
        409,
        ERROR_CODES.CONFLICT,
        'Run belongs to a different project than the active project',
      );
    }
    const gitStatus = await projectManager.getGitStatus(activeProject.id);
    if (!gitStatus?.isGitRepo) {
      throw badRequest('Active project is not a Git repository');
    }
    let entries = [];
    if (diff && typeof diff === 'object' && !Array.isArray(diff) && Array.isArray(diff.files)) {
      entries = diff.files.map((file) => ({ path: file?.path, status: file?.status }));
    } else if (diff) {
      const raw =
        typeof diff === 'string'
          ? diff
          : typeof diff.raw === 'string'
            ? diff.raw
            : typeof diff.diff === 'string'
              ? diff.diff
              : '';
      if (raw) entries = parseDiffFiles(raw);
    }
    if (!entries.length) return { ok: true, revertedFiles: [] };
    try {
      return await rollbackProjectFiles(activeProject.path, entries);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.code === ERROR_CODES.BAD_REQUEST) {
        throw badRequest(error.message || 'Invalid rollback request');
      }
      throw error;
    }
  }

  function getRunPayload(runId) {
    const run = runs.get(String(runId));
    if (!run) throw notFound(`Run not found: ${runId}`);
    return { ok: true, run };
  }

  async function handleRunStop(runId) {
    const swarmRunner = orchestrator.swarmRunner ?? opts.swarmRunner;
    if (swarmRunner && typeof swarmRunner.stopSwarm === 'function') {
      const res = swarmRunner.stopSwarm(String(runId));
      return { ok: true, ...res };
    }
    return { ok: true, stopped: false, runId: String(runId) };
  }

  async function getProjectsPayload() {
    const projects = await projectManager.listProjects();
    const activeProject = await projectManager.getActiveProject();
    return {
      ok: true,
      projects,
      activeProjectId: activeProject?.id ?? null,
      activeProject: activeProject ?? null,
    };
  }

  async function handleCreateProject(body) {
    if (!isPlainObject(body)) throw badRequest('Request body must be a JSON object.');
    const mode = body.mode;
    if (mode !== undefined && mode !== null && mode !== 'create' && mode !== 'link') {
      throw badRequest(`Invalid project mode: ${String(mode)}. Expected create or link.`);
    }
    if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') {
      throw badRequest('name must be a string');
    }
    if (body.path !== undefined && body.path !== null && typeof body.path !== 'string') {
      throw badRequest('path must be a string');
    }
    let project;
    if (mode === 'link') {
      project = await projectManager.linkProject({ path: body.path, name: body.name });
    } else if (mode === 'create') {
      project = await projectManager.createProject({ name: body.name, path: body.path });
    } else if (body.path !== undefined && body.path !== null && String(body.path).trim()) {
      project = await projectManager.linkProject({ path: body.path, name: body.name });
    } else {
      project = await projectManager.createProject({ name: body.name, path: body.path });
    }
    if (autoInitProject) {
      try {
        ensureProjectMemory(project);
      } catch {
        // best effort
      }
    }
    const projects = await projectManager.listProjects();
    return jsonResponse(201, {
      ok: true,
      project,
      projects,
      activeProjectId: project.id,
    });
  }

  async function handleSwitchProject(body) {
    if (!isPlainObject(body)) throw badRequest('Request body must be a JSON object.');
    if (typeof body.projectId !== 'string' || !body.projectId.trim()) {
      throw badRequest('projectId is required');
    }
    const project = await projectManager.switchProject(body.projectId.trim());
    if (autoInitProject) {
      try {
        ensureProjectMemory(project);
      } catch {
        // best effort
      }
    }
    const projects = await projectManager.listProjects();
    return {
      ok: true,
      project,
      projects,
      activeProjectId: project.id,
    };
  }

  async function handleDeleteProject(projectId) {
    if (typeof projectId !== 'string' || !projectId.trim()) {
      throw badRequest('projectId is required');
    }
    const result = await projectManager.removeProject(projectId.trim());
    const projects = await projectManager.listProjects();
    const activeProject = await projectManager.getActiveProject();
    return {
      ok: true,
      removed: true,
      projectId: result.project.id,
      project: result.project,
      projects,
      activeProjectId: activeProject?.id ?? null,
    };
  }

  async function handleCreateWorktree(body) {
    if (!isPlainObject(body)) throw badRequest('Request body must be a JSON object.');
    let projectId = body.projectId;
    if (projectId !== undefined && projectId !== null) {
      if (typeof projectId !== 'string' || !projectId.trim()) {
        throw badRequest('projectId must be a non-empty string');
      }
      projectId = projectId.trim();
    } else {
      const active = await projectManager.getActiveProject();
      if (!active) throw new HttpError(404, ERROR_CODES.NO_ACTIVE_PROJECT, 'No active project');
      projectId = active.id;
    }
    if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') {
      throw badRequest('name must be a string');
    }
    if (body.runId !== undefined && body.runId !== null && typeof body.runId !== 'string') {
      throw badRequest('runId must be a string');
    }
    const worktree = await projectManager.createWorktree(projectId, {
      name: body.name,
      runId: body.runId,
    });
    return jsonResponse(201, { ok: true, worktree });
  }

  async function getMemoryPayload(projectId) {
    const project = await resolveProject(projectId);
    ensureProjectMemory(project);
    const summary = memoryRepo.getSummary(project.id);
    return { ok: true, ...summary };
  }

  async function getMemoryFilePayload(projectId, filePath) {
    const project = await resolveProject(projectId);
    ensureProjectMemory(project);
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw badRequest('path is required');
    }
    const cleanPath = filePath.trim();
    let content;
    try {
      content = memoryRepo.readFile(project.id, cleanPath);
    } catch (error) {
      const message = String(error?.message || 'Could not read memory file');
      if (/\bnot found\b|ENOENT/i.test(message)) {
        throw new HttpError(404, ERROR_CODES.NOT_FOUND, message);
      }
      if (/invalid|not allowed|absolute|traversal|backslash|required/i.test(message)) {
        throw new HttpError(400, ERROR_CODES.BAD_REQUEST, message);
      }
      throw error;
    }
    return { ok: true, path: cleanPath, content };
  }

  async function recordLessonPayload(body) {
    if (!isPlainObject(body)) throw badRequest('Request body must be a JSON object.');
    const project = await resolveProject(body.projectId);
    ensureProjectMemory(project);
    let entry;
    if (isPlainObject(body.entry)) {
      entry = { ...body.entry };
      for (const key of ['note', 'text', 'pinned', 'sourceLinks', 'expectedBaseSha', 'tags', 'lesson', 'source', 'sources', 'links']) {
        if (body[key] !== undefined) entry[key] = body[key];
      }
    } else {
      entry = { ...body };
    }
    delete entry.projectId;
    if (entry.text === undefined && entry.lesson !== undefined) entry.text = entry.lesson;
    if (entry.text === undefined) entry.text = '';
    const expectedBaseSha =
      body.expectedBaseSha !== undefined ? body.expectedBaseSha : entry.expectedBaseSha;

    let result;
    try {
      result = await memoryRepo.recordLesson(project.id, entry, { expectedBaseSha });
    } catch (error) {
      if (error?.code === 'BAD_REQUEST' || error?.code === 'NOT_FOUND') {
        throw new HttpError(error.code === 'NOT_FOUND' ? 404 : 400, error.code, error.message);
      }
      throw error;
    }

    if (!result || result.ok !== true) {
      if (result?.rejected) {
        const reason = result.reason || 'Lesson rejected.';
        return jsonResponse(400, {
          ok: false,
          rejected: true,
          ruleId: result.ruleId ?? 'rejected',
          reason,
          error: { code: ERROR_CODES.BAD_REQUEST, message: reason },
        });
      }
      if (result?.conflict) {
        const reason = result.reason || 'Memory conflict.';
        const rest = { ...result };
        delete rest.ok;
        delete rest.conflict;
        delete rest.error;
        return jsonResponse(409, {
          ok: false,
          conflict: true,
          expectedBaseSha: result.expectedBaseSha ?? null,
          actualHeadSha: result.actualHeadSha ?? null,
          file: result.file ?? null,
          reason,
          ...rest,
          error: { code: ERROR_CODES.CONFLICT, message: reason },
        });
      }
      return jsonResponse(400, {
        ok: false,
        ...(isPlainObject(result) ? result : {}),
        error: {
          code: ERROR_CODES.BAD_REQUEST,
          message: result?.reason || 'Could not record lesson.',
        },
      });
    }

    broadcast(SSE_EVENTS.MEMORY_UPDATED, {
      projectId: project.id,
      reason: 'lesson',
      commitSha: result.commitSha ?? null,
      files: result.file ? [result.file] : [],
    });
    return jsonResponse(201, { ok: true, ...result });
  }

  async function runDreamPayload(body) {
    const source = body === undefined || body === null ? {} : body;
    if (!isPlainObject(source)) throw badRequest('Request body must be a JSON object.');
    const project = await resolveProject(source.projectId);
    ensureProjectMemory(project);
    const trigger =
      typeof source.trigger === 'string' && source.trigger.trim() ? source.trigger.trim() : 'manual';
    const dream = await dreamer.dream(project.id, { trigger });
    broadcast(SSE_EVENTS.DREAM_DONE, { projectId: project.id, dream });
    broadcast(SSE_EVENTS.MEMORY_UPDATED, {
      projectId: project.id,
      reason: 'dream',
      commitSha: dream?.commitSha ?? null,
      files: Array.isArray(dream?.files) ? dream.files : [],
    });
    return { ok: true, dream };
  }

  async function getDreamsPayload(projectId, rawLimit) {
    const project = await resolveProject(projectId);
    let limit = 20;
    if (rawLimit !== undefined && rawLimit !== null && String(rawLimit).trim() !== '') {
      const num = Number(rawLimit);
      if (Number.isFinite(num)) limit = Math.min(100, Math.max(1, Math.floor(num)));
    }
    const dreams = await dreamer.getDreams(project.id, { limit });
    return { ok: true, dreams };
  }

  await ensureDefaultProject();

  const orchestrator = {
    home,
    sseHub,
    projectManager,
    memoryRepo,
    dreamer,
    scopeRouter,
    host,
    runs,
    ensureDefaultProject,
    ensureProjectMemory,
    resolveProject,
    broadcast,
    handleEmergencyKill,
    previewRoute,
    getHealthPayload,
    getEngineHealth,
    getBootstrapPayload,
    getProjectsPayload,
    getProjectGitPayload,
    rollbackRun,
    handleCreateProject,
    handleSwitchProject,
    handleDeleteProject,
    handleCreateWorktree,
    getRunPayload,
    handleRunStop,
    getMemoryPayload,
    getMemoryFilePayload,
    recordLessonPayload,
    runDreamPayload,
    getDreamsPayload,
  };

  return orchestrator;
}
