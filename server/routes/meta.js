import { API_ROUTES } from '../contracts.js';
import { aggregateSwarmTelemetry } from '../swarm/telemetry_aggregator.js';

export function registerMetaRoutes(router, orchestrator) {
  const { sseHub } = orchestrator;

  function telemetryPayload() {
    return {
      ok: true,
      telemetry: {
        ...orchestrator.scopeRouter.getTelemetry(),
        realUsage: aggregateSwarmTelemetry(orchestrator.home),
      },
    };
  }

  router.get(API_ROUTES.HEALTH, () => orchestrator.getHealthPayload());
  router.get(API_ROUTES.BOOTSTRAP, () => orchestrator.getBootstrapPayload());

  router.get(API_ROUTES.EVENTS, ({ req, res, query, head }) => {
    if (head) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }
    const runId =
      typeof query.runId === 'string' && query.runId.trim() ? query.runId.trim() : null;
    sseHub.addClient(req, res, { runId });
    return undefined;
  });

  router.post(API_ROUTES.ROUTE_PREVIEW, ({ body }) => orchestrator.previewRoute(body));
  router.get(API_ROUTES.QUOTA, telemetryPayload);
  router.get(API_ROUTES.TELEMETRY, telemetryPayload);
}
