import { API_ROUTES, ERROR_CODES } from '../contracts.js';
import { HttpError } from '../http_router.js';

export function registerProjectRoutes(router, orchestrator) {
  router.get('/api/v1/projects/git', ({ query }) => orchestrator.getProjectGitPayload(query?.projectId));
  router.get(API_ROUTES.PROJECTS, () => orchestrator.getProjectsPayload());
  router.post(API_ROUTES.PROJECTS, ({ body }) => orchestrator.handleCreateProject(body));

  router.get(API_ROUTES.PROJECT_ACTIVE, async () => {
    const project = await orchestrator.projectManager.getActiveProject();
    if (!project) {
      throw new HttpError(404, ERROR_CODES.NO_ACTIVE_PROJECT, 'No active project');
    }
    return { ok: true, project };
  });

  router.post(API_ROUTES.PROJECT_SWITCH, ({ body }) => orchestrator.handleSwitchProject(body));
  router.delete('/api/v1/projects/:id', ({ params }) => orchestrator.handleDeleteProject(params.id));
  router.post(API_ROUTES.PROJECT_WORKTREE, ({ body }) => orchestrator.handleCreateWorktree(body));
}
