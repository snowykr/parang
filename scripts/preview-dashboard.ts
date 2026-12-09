/**
 * Sanitized local dashboard preview for issue #253 browser verification.
 * Run: bun scripts/preview-dashboard.ts [port]
 * The fixture is in-memory only; no daemon, database, or network access.
 */
import { createDashboardPreview, dashboardPreviewAuth } from "../test/fixtures/dashboard-ui.js";

const port = Number(process.argv[2] ?? 4173);
const preview = createDashboardPreview();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  // Local-only verification server: the sanitized fixture itself is unauthenticated.
  fetch: (request) => {
    const headers = new Headers(request.headers);
    headers.set("authorization", dashboardPreviewAuth);
    return preview.handler(new Request(request, { headers }));
  },
});
console.log(`Dashboard preview: http://127.0.0.1:${server.port}/dashboard`);
