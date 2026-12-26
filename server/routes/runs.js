export function registerRunRoutes(router, orchestrator) {
  router.get('/api/v1/runs/:runId', ({ params }) => orchestrator.getRunPayload(params.runId));
  router.post('/api/v1/runs/:runId/stop', ({ params }) => orchestrator.handleRunStop(params.runId));
  router.post('/api/v1/runs/:runId/rollback', ({ params }) =>
    orchestrator.rollbackRun(params.runId),
  );
  router.post('/api/v1/kill', () => orchestrator.handleEmergencyKill());
}
