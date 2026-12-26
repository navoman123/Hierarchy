import { apiGet, apiPost, apiRequest, buildQuery, errorMessage } from '/components/api.js';

function slot(name) {
  return document.querySelector(`[data-slot="${name}"]`);
}

function getNativeBridge() {
  return globalThis.window?.webkit?.messageHandlers?.hierarchyApp || null;
}

function pickNativePaths(action) {
  return new Promise((resolve) => {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.postMessage !== 'function') {
      resolve([]);
      return;
    }
    const requestId = `pick_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const previous = globalThis.__hierarchyNativePickerResolve;
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (globalThis.__hierarchyNativePickerResolve === resolver) {
        if (typeof previous === 'function') {
          globalThis.__hierarchyNativePickerResolve = previous;
        } else {
          delete globalThis.__hierarchyNativePickerResolve;
        }
      }
    };
    function resolver(id, paths) {
      if (id !== requestId) {
        if (typeof previous === 'function') previous(id, paths);
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Array.isArray(paths) ? paths.map((item) => String(item)) : []);
    }
    globalThis.__hierarchyNativePickerResolve = resolver;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve([]);
    }, 120000);
    try {
      bridge.postMessage({ action, requestId });
    } catch {
      settled = true;
      cleanup();
      resolve([]);
    }
  });
}

function cleanProjectName(project) {
  if (!project || typeof project !== 'object') return 'No Project';
  const name = String(project.name || '').trim();
  if (name) return name;
  const rawPath = String(project.path || '').replace(/[\\/]+$/, '');
  if (rawPath) {
    const base = rawPath.split(/[\\/]/).pop();
    if (base) return base;
  }
  return project.id ? String(project.id) : 'No Project';
}

export function populateProjects(projects, activeProjectId) {
  const select = slot('project-select');
  const listEl = slot('project-list');
  const activeNameEl = slot('project-active-name');
  const pill = slot('project-pill');
  const quickAdd = slot('project-quick-add');
  const list = Array.isArray(projects) ? projects.filter((p) => p && p.id) : [];

  const active = list.find((p) => String(p.id) === String(activeProjectId)) || list[0] || null;
  const resolvedActiveId = active ? String(active.id) : '';
  const activeMissing = Boolean(active && active.missingPath === true);

  if (quickAdd) {
    quickAdd.hidden = Boolean(active && !activeMissing);
  }
  if (activeNameEl) {
    activeNameEl.textContent = active ? cleanProjectName(active) : 'No Project';
  }
  if (pill) {
    pill.title = active && active.path
      ? `${String(active.path)}${activeMissing ? ' (folder missing)' : ''}`
      : 'Select or add a project';
    pill.dataset.missing = activeMissing ? 'true' : 'false';
  }

  if (select) {
    select.replaceChildren();
    if (!list.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'No projects';
      select.append(option);
      select.disabled = true;
    } else {
      select.disabled = false;
      for (const project of list) {
        const option = document.createElement('option');
        option.value = String(project.id);
        option.textContent = project.name
          ? `${project.name} — ${project.path || project.id}`
          : String(project.path || project.id);
        select.append(option);
      }
      if (resolvedActiveId) select.value = resolvedActiveId;
    }
  }

  if (listEl) {
    listEl.replaceChildren();
    if (!list.length) {
      const empty = document.createElement('p');
      empty.className = 'project-list-empty';
      empty.textContent = 'No projects linked yet.';
      listEl.append(empty);
      return;
    }
    for (const project of list) {
      const id = String(project.id);
      const isActive = id === resolvedActiveId;
      const missing = project.missingPath === true;
      const row = document.createElement('div');
      row.className = 'project-item-row';
      row.dataset.missing = missing ? 'true' : 'false';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'project-item';
      btn.dataset.slot = 'project-option';
      btn.dataset.projectId = id;
      btn.dataset.active = isActive ? 'true' : 'false';
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');

      const title = document.createElement('span');
      title.className = 'project-item-name';
      title.textContent = cleanProjectName(project);
      btn.append(title);

      if (missing) {
        const badge = document.createElement('span');
        badge.className = 'project-missing-badge';
        badge.dataset.slot = 'project-missing-badge';
        badge.textContent = '⚠ Folder missing';
        btn.append(badge);
      }

      if (project.path) {
        const pathEl = document.createElement('span');
        pathEl.className = 'project-item-path';
        pathEl.textContent = String(project.path);
        btn.append(pathEl);
      }

      row.append(btn);
      if (missing) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'project-remove';
        remove.dataset.slot = 'project-remove';
        remove.dataset.projectId = id;
        remove.setAttribute('aria-label', `Remove missing project ${cleanProjectName(project)}`);
        remove.textContent = 'Remove';
        row.append(remove);
      }
      listEl.append(row);
    }
  }
}

export function updateGitPill(gitInfo) {
  const pill = slot('git-branch-pill');
  const branchEl = slot('git-branch-name');
  const dirtyDot = slot('git-dirty-dot');
  if (!pill && !branchEl) return;

  const info = gitInfo && typeof gitInfo === 'object' ? gitInfo : {};
  const isGitRepo = Boolean(info.isGitRepo);
  const branch = info.branch ? String(info.branch) : '';
  const dirtyCount = Number.isFinite(Number(info.dirtyCount)) ? Math.max(0, Number(info.dirtyCount)) : 0;

  if (!isGitRepo) {
    if (branchEl) branchEl.textContent = '';
    if (dirtyDot) dirtyDot.hidden = true;
    if (pill) {
      pill.hidden = true;
      pill.dataset.git = 'none';
    }
    return;
  }

  const label = branch || 'detached';
  if (branchEl) branchEl.textContent = label;
  if (dirtyDot) {
    dirtyDot.hidden = dirtyCount <= 0;
    dirtyDot.title = dirtyCount > 0 ? `${dirtyCount} uncommitted change${dirtyCount === 1 ? '' : 's'}` : '';
  }
  if (pill) {
    pill.hidden = false;
    pill.dataset.git = dirtyCount > 0 ? 'dirty' : 'clean';
    pill.title = dirtyCount > 0
      ? `${label} · ${dirtyCount} uncommitted change${dirtyCount === 1 ? '' : 's'} (click to refresh)`
      : `${label} · clean working tree (click to refresh)`;
  }
}

export async function refreshGitStatus(ctx) {
  const fallback = { branch: null, dirtyCount: 0, isGitRepo: false };
  const projectId = ctx?.state?.activeProjectId || undefined;
  if (!projectId) {
    if (ctx?.state) ctx.state.gitStatus = fallback;
    updateGitPill(fallback);
    return fallback;
  }
  try {
    const result = await apiGet(`/api/v1/projects/git${buildQuery({ projectId })}`);
    const next = {
      branch: result && result.branch ? String(result.branch) : null,
      dirtyCount: result && Number.isFinite(Number(result.dirtyCount)) ? Number(result.dirtyCount) : 0,
      isGitRepo: Boolean(result && result.isGitRepo),
    };
    if (ctx?.state) ctx.state.gitStatus = next;
    updateGitPill(next);
    return next;
  } catch {
    if (ctx?.state) ctx.state.gitStatus = fallback;
    updateGitPill(fallback);
    return fallback;
  }
}

export function initProjectSwitcher(ctx) {
  const container = slot('project-switcher');
  const pill = slot('project-pill');
  const popover = slot('project-popover');
  const listEl = slot('project-list');
  const select = slot('project-select');
  const form = slot('project-form');
  const modeSelect = slot('project-mode');
  const nameInput = slot('project-name');
  const pathInput = slot('project-path');
  const errorEl = slot('project-error');
  const gitPill = slot('git-branch-pill');
  const linkFolderButton = slot('project-link-folder');
  const quickAddButton = slot('project-quick-add');

  let isOpen = false;
  let switching = false;

  function setError(message) {
    if (!errorEl) return;
    errorEl.textContent = message ? String(message) : '';
    errorEl.hidden = !message;
  }

  function setPopoverOpen(open) {
    const next = Boolean(open);
    const wasOpen = isOpen;
    isOpen = next;
    if (popover) popover.hidden = !isOpen;
    if (pill) pill.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isOpen && !wasOpen) setError('');
  }

  async function linkProjectPath(rawPath) {
    const original = String(rawPath || '').trim();
    const projectPath = original.replace(/[\\/]+$/, '') || original;
    if (!projectPath) return;
    setError('');
    try {
      const result = await apiPost('/api/v1/projects', { mode: 'link', path: projectPath });
      if (Array.isArray(result?.projects)) {
        ctx.state.projects = result.projects;
      }
      const newId = result && (result.activeProjectId || (result.project && result.project.id));
      if (newId) ctx.state.activeProjectId = String(newId);
      populateProjects(ctx.state.projects, ctx.state.activeProjectId);
      if (nameInput) nameInput.value = '';
      if (pathInput) pathInput.value = '';
      setPopoverOpen(false);
      await ctx.reloadBootstrap?.();
      ctx.showNotice?.('Project linked.');
    } catch (err) {
      setPopoverOpen(true);
      setError(errorMessage(err, 'Could not link folder.'));
    }
  }

  async function removeProject(projectId) {
    const id = String(projectId || '').trim();
    if (!id || switching) return;
    switching = true;
    setError('');
    try {
      const result = await apiRequest(`/api/v1/projects/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (Array.isArray(result?.projects)) {
        ctx.state.projects = result.projects;
      } else {
        ctx.state.projects = (ctx.state.projects || []).filter((project) => String(project.id) !== id);
      }
      if (result && result.activeProjectId) {
        ctx.state.activeProjectId = String(result.activeProjectId);
      } else if (String(ctx.state.activeProjectId || '') === id) {
        ctx.state.activeProjectId = null;
      }
      populateProjects(ctx.state.projects, ctx.state.activeProjectId);
      await ctx.reloadBootstrap?.();
      ctx.showNotice?.('Project removed.');
    } catch (err) {
      setError(errorMessage(err, 'Could not remove project.'));
    } finally {
      switching = false;
    }
  }

  async function pickAndLinkFolder() {
    if (switching) return;
    if (!getNativeBridge()) {
      setPopoverOpen(true);
      if (modeSelect) modeSelect.value = 'link';
      pathInput?.focus();
      return;
    }
    switching = true;
    setError('');
    try {
      const paths = await pickNativePaths('pickProjectFolder');
      const chosen = Array.isArray(paths)
        ? paths.find((item) => String(item || '').trim()) || ''
        : '';
      if (chosen) await linkProjectPath(chosen);
    } finally {
      switching = false;
    }
  }

  async function switchToProject(projectId) {
    const targetId = String(projectId || '').trim();
    if (!targetId || switching) return;
    if (String(ctx.state.activeProjectId || '') === targetId) {
      setPopoverOpen(false);
      return;
    }
    switching = true;
    setError('');
    try {
      await apiPost('/api/v1/projects/switch', { projectId: targetId });
      ctx.state.activeProjectId = targetId;
      setPopoverOpen(false);
      await ctx.reloadBootstrap?.();
    } catch (err) {
      setError(errorMessage(err, 'Could not switch project.'));
      if (select && ctx.state.activeProjectId) select.value = String(ctx.state.activeProjectId);
    } finally {
      switching = false;
    }
  }

  const onPillClick = (event) => {
    event.stopPropagation();
    setPopoverOpen(!isOpen);
  };

  const onListClick = (event) => {
    const removeBtn = event.target?.closest?.('[data-slot="project-remove"]');
    if (removeBtn) {
      event.preventDefault();
      event.stopPropagation();
      void removeProject(removeBtn.dataset.projectId);
      return;
    }
    const btn = event.target?.closest?.('[data-slot="project-option"]');
    if (!btn) return;
    const projectId = btn.dataset.projectId;
    if (projectId) void switchToProject(projectId);
  };

  const onLinkFolderClick = () => {
    void pickAndLinkFolder();
  };

  const onQuickAddClick = (event) => {
    event.stopPropagation();
    void pickAndLinkFolder();
  };

  const onSelectChange = () => {
    if (select && select.value) void switchToProject(select.value);
  };

  const onFormSubmit = async (event) => {
    event.preventDefault();
    setError('');
    const mode = modeSelect && modeSelect.value === 'create' ? 'create' : 'link';
    const name = nameInput ? String(nameInput.value || '').trim() : '';
    const path = pathInput ? String(pathInput.value || '').trim() : '';
    if (mode === 'link' && !path) {
      setError('Enter a path to link an existing project.');
      pathInput?.focus();
      return;
    }
    if (mode === 'create' && !name && !path) {
      setError('Enter a name (and optionally a path) to create a project.');
      nameInput?.focus();
      return;
    }
    try {
      const body = { mode };
      if (name) body.name = name;
      if (path) body.path = path;
      const result = await apiPost('/api/v1/projects', body);
      if (nameInput) nameInput.value = '';
      if (pathInput) pathInput.value = '';
      const newId = result && (result.activeProjectId || (result.project && result.project.id));
      if (newId) ctx.state.activeProjectId = String(newId);
      setPopoverOpen(false);
      await ctx.reloadBootstrap?.();
      ctx.showNotice?.(mode === 'create' ? 'Project created.' : 'Project linked.');
    } catch (err) {
      setError(errorMessage(err, 'Could not add project.'));
    }
  };

  const onDocumentClick = (event) => {
    if (!isOpen) return;
    if (container && container.contains(event.target)) return;
    setPopoverOpen(false);
  };

  const onDocumentKeydown = (event) => {
    if (isOpen && event.key === 'Escape') {
      event.preventDefault();
      setPopoverOpen(false);
      pill?.focus();
    }
  };

  const onGitPillClick = async () => {
    if (gitPill) gitPill.dataset.refreshing = 'true';
    try {
      const status = await refreshGitStatus(ctx);
      if (status.isGitRepo && status.branch) {
        const suffix = status.dirtyCount > 0 ? ` (${status.dirtyCount} dirty)` : ' (clean)';
        ctx.showNotice?.(`Git refreshed: ${status.branch}${suffix}`);
      } else {
        ctx.showNotice?.('Git refreshed: not a Git repository.');
      }
    } finally {
      if (gitPill) delete gitPill.dataset.refreshing;
    }
  };

  const syncFormMode = () => {
    const isCreate = modeSelect?.value === 'create';
    if (nameInput) nameInput.hidden = !isCreate;
    if (pathInput) {
      pathInput.placeholder = isCreate ? '/path/to/new/project (optional)' : '/path/to/project';
    }
  };
  modeSelect?.addEventListener('change', syncFormMode);
  syncFormMode();

  pill?.addEventListener('click', onPillClick);
  quickAddButton?.addEventListener('click', onQuickAddClick);
  linkFolderButton?.addEventListener('click', onLinkFolderClick);
  listEl?.addEventListener('click', onListClick);
  select?.addEventListener('change', onSelectChange);
  form?.addEventListener('submit', onFormSubmit);
  gitPill?.addEventListener('click', onGitPillClick);
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onDocumentKeydown);

  ctx.populateProjects = populateProjects;
  ctx.refreshGitStatus = () => refreshGitStatus(ctx);

  setPopoverOpen(false);
  populateProjects(ctx.state.projects, ctx.state.activeProjectId);
  updateGitPill(ctx.state.gitStatus);

  return {
    closePopover: () => setPopoverOpen(false),
    refreshGit: () => refreshGitStatus(ctx),
    destroy() {
      pill?.removeEventListener('click', onPillClick);
      modeSelect?.removeEventListener('change', syncFormMode);
      quickAddButton?.removeEventListener('click', onQuickAddClick);
      linkFolderButton?.removeEventListener('click', onLinkFolderClick);
      listEl?.removeEventListener('click', onListClick);
      select?.removeEventListener('change', onSelectChange);
      form?.removeEventListener('submit', onFormSubmit);
      gitPill?.removeEventListener('click', onGitPillClick);
      document.removeEventListener('click', onDocumentClick);
      document.removeEventListener('keydown', onDocumentKeydown);
    },
  };
}
