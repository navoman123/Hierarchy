import { API_ROUTES } from '../contracts.js';

export function registerMemoryRoutes(router, orchestrator) {
  router.get(API_ROUTES.MEMORY, ({ query }) =>
    orchestrator.getMemoryPayload(query.projectId || undefined),
  );
  router.get(API_ROUTES.MEMORY_FILE, ({ query }) =>
    orchestrator.getMemoryFilePayload(query.projectId || undefined, query.path),
  );
  router.post(API_ROUTES.MEMORY_LESSONS, ({ body }) => orchestrator.recordLessonPayload(body));
  router.post(API_ROUTES.MEMORY_DREAM, ({ body }) => orchestrator.runDreamPayload(body));
  router.get(API_ROUTES.MEMORY_DREAMS, ({ query }) =>
    orchestrator.getDreamsPayload(query.projectId || undefined, query.limit),
  );
}
