/**
 * Disjoint write_files[] & dependsOn Task DAG validator and scheduler.
 *
 * - Validates task dependency references and rejects cycles before spawning any worker.
 * - Normalizes `writeFiles` / `write_files` paths and enforces mutual exclusion so two
 *   parallel workers never simultaneously edit the same file.
 */

function normalizeWritePath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

export function normalizeWriteFiles(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = normalizeWritePath(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function normalizeDependsOn(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Resolve `dependsOn` references (by explicit task key/id or exact title) and detect cycles.
 * Returns a Map<taskId, Set<depTaskId>>. Throws an Error with statusCode 400 on cycle or bad ref.
 */
export function validateTaskDag(tasks) {
  const byKey = new Map();
  for (const task of tasks) {
    byKey.set(task.id, task.id);
    if (task.key) byKey.set(task.key, task.id);
    if (task.title && !byKey.has(task.title)) byKey.set(task.title, task.id);
  }

  const depMap = new Map();
  for (const task of tasks) {
    const resolved = new Set();
    for (const ref of task.dependsOn || []) {
      const targetId = byKey.get(ref);
      if (!targetId) {
        const err = new Error(`Task "${task.title}" depends on unknown task "${ref}".`);
        err.statusCode = 400;
        err.code = 'BAD_REQUEST';
        throw err;
      }
      if (targetId === task.id) {
        const err = new Error(`Task "${task.title}" cannot depend on itself.`);
        err.statusCode = 400;
        err.code = 'BAD_REQUEST';
        throw err;
      }
      resolved.add(targetId);
    }
    depMap.set(task.id, resolved);
  }

  // DFS 3-color cycle detection (0 = unvisited, 1 = visiting, 2 = visited)
  const color = new Map();
  const visit = (id, trail) => {
    const state = color.get(id) || 0;
    if (state === 1) {
      const err = new Error(`Cyclic task dependency detected: ${[...trail, id].join(' -> ')}`);
      err.statusCode = 400;
      err.code = 'BAD_REQUEST';
      throw err;
    }
    if (state === 2) return;
    color.set(id, 1);
    for (const dep of depMap.get(id) || []) {
      visit(dep, [...trail, id]);
    }
    color.set(id, 2);
  };

  for (const task of tasks) {
    if ((color.get(task.id) || 0) === 0) visit(task.id, []);
  }
  return depMap;
}

export class TaskDagScheduler {
  constructor(tasks) {
    this.tasks = tasks;
    this.depMap = validateTaskDag(tasks);
    this.pending = new Set(tasks.map((t) => t.id));
    this.running = new Set();
    this.completed = new Set();
    this.lockedFiles = new Map(); // normalizedPath -> taskId
    this.taskById = new Map(tasks.map((t) => [t.id, t]));
  }

  _hasFileConflict(task) {
    for (const file of task.writeFiles || []) {
      if (this.lockedFiles.has(file)) return true;
    }
    return false;
  }

  _depsSatisfied(taskId) {
    for (const depId of this.depMap.get(taskId) || []) {
      if (!this.completed.has(depId)) return false;
    }
    return true;
  }

  /**
   * Pick up to `limit` ready tasks whose dependencies are complete and whose `writeFiles[]`
   * do not overlap with any currently running worker or any other task picked in this batch.
   */
  acquireReady(limit) {
    const picked = [];
    if (limit <= 0) return picked;
    for (const task of this.tasks) {
      if (picked.length >= limit) break;
      if (!this.pending.has(task.id)) continue;
      if (!this._depsSatisfied(task.id)) continue;
      if (this._hasFileConflict(task)) continue;

      this.pending.delete(task.id);
      this.running.add(task.id);
      for (const file of task.writeFiles || []) {
        this.lockedFiles.set(file, task.id);
      }
      picked.push(task);
    }
    return picked;
  }

  markFinished(taskId) {
    this.running.delete(taskId);
    this.completed.add(taskId);
    for (const [file, owner] of this.lockedFiles.entries()) {
      if (owner === taskId) this.lockedFiles.delete(file);
    }
  }

  isDone() {
    return this.pending.size === 0 && this.running.size === 0;
  }
}
