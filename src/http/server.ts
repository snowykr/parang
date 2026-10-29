import { controlPath } from "../control/protocol.js";
import type { PrometheusMetrics } from "../observability/metrics.js";
import { dashboardSecurityHeaders } from "./dashboard.js";
import { createWebhookHandler, defaultMaxBodyBytes, type WebhookHandlerOptions } from "./handler.js";

export interface WebhookServerOptions extends Omit<WebhookHandlerOptions, "secret" | "dispatch"> {
  /** Optional: omit both secret and dispatch to run polling/dashboard-only. */
  readonly secret?: string;
  readonly dispatch?: WebhookHandlerOptions["dispatch"];
  readonly port: number;
  readonly hostname?: string;
  readonly tls?: { readonly cert: string; readonly key: string };
  /** Authenticated non-GitHub ingress adapters keyed by their fixed endpoint. */
  readonly adapters?: Readonly<Record<string, (request: Request) => Promise<Response>>>;
  /** Service-owned metrics registry, exposed at the fixed local endpoint. */
  readonly metrics?: PrometheusMetrics;
  /** Optional browser-authenticated review dashboard mounted on this listener. */
  readonly dashboard?: (request: Request) => Promise<Response>;
  /** Optional authenticated machine control API mounted at /control/v1. */
  readonly control?: (request: Request) => Promise<Response>;
}

/** Starts the minimal HTTP ingress; all application behavior remains dependency-injected. */
export function startWebhookServer(options: WebhookServerOptions) {
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new TypeError("Webhook server port must be between 1 and 65535");
  }
  const maxRequestBodySize = options.maxBodyBytes ?? defaultMaxBodyBytes;
  const secret = options.secret;
  const dispatch = options.dispatch;
  const github =
    secret === undefined || dispatch === undefined ? undefined : createWebhookHandler({ ...options, secret, dispatch });
  const fetch = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    let response: Response;
    if (path === "/metrics" && options.metrics !== undefined) {
      response =
        request.method !== "GET"
          ? new Response("Method not allowed", { status: 405 })
          : new Response(options.metrics.render(), {
              headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
            });
    } else if (options.dashboard !== undefined && (path === "/dashboard" || path.startsWith("/dashboard/"))) {
      response = await options.dashboard(request);
    } else if (options.control !== undefined && path === controlPath) {
      response = await options.control(request);
    } else if (path.startsWith("/control/")) {
      response = new Response("Not found", { status: 404 });
    } else {
      const adapter = options.adapters?.[path];
      response =
        adapter === undefined
          ? github === undefined
            ? new Response("Not found", { status: 404 })
            : await github(request)
          : await adapter(request);
    }
    return dashboardSecurityHeaders(response);
  };
  return Bun.serve({
    port: options.port,
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    maxRequestBodySize,
    fetch,
  });
}
