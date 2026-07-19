import { createWebhookHandler, defaultMaxBodyBytes, type WebhookHandlerOptions } from "./handler.js";

export interface WebhookServerOptions extends WebhookHandlerOptions {
  readonly port: number;
  readonly hostname?: string;
}

/** Starts the minimal HTTP ingress; all application behavior remains dependency-injected. */
export function startWebhookServer(options: WebhookServerOptions) {
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new TypeError("Webhook server port must be between 1 and 65535");
  }
  const maxRequestBodySize = options.maxBodyBytes ?? defaultMaxBodyBytes;
  const fetch = createWebhookHandler(options);
  return Bun.serve({
    port: options.port,
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    maxRequestBodySize,
    fetch,
  });
}
