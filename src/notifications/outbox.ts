/** Whether any review notification target (Discord, Slack or Telegram) is configured in this environment. */
export function notificationTargetsConfigured(environment: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(
    environment.PARANG_DISCORD_WEBHOOK_URL ||
      environment.PARANG_SLACK_WEBHOOK_URL ||
      (environment.PARANG_TELEGRAM_BOT_TOKEN && environment.PARANG_TELEGRAM_CHAT_ID),
  );
}

export interface NotificationMessage {
  readonly id: string;
  readonly topic: string;
  readonly payload: unknown;
  readonly attempts: number;
}

export interface ClaimedOutboxMessage {
  readonly id: string;
  readonly topic: string;
  readonly payloadJson: string;
  readonly attempts: number;
  readonly claimToken: string;
}

export interface OutboxStore {
  claimNextOutboxMessage(): ClaimedOutboxMessage | null;
  heartbeatOutboxMessage(id: string, claimToken: string): void;
  markOutboxSent(id: string, claimToken: string): void;
  hasOutboxTransportDelivery(outboxId: string, transportName: string): boolean;
  markOutboxTransportSent(outboxId: string, transportName: string): void;
  retryOutboxMessage(id: string, claimToken: string, error: string, availableAt: string): void;
  failOutboxMessage(id: string, claimToken: string, error: string): void;
}

export type NotificationDeliveryKind = "permanent" | "transient" | "rate_limit" | "ambiguous" | "timeout";

export class NotificationDeliveryError extends Error {
  constructor(
    readonly kind: NotificationDeliveryKind,
    message: string,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "NotificationDeliveryError";
  }
}

export interface NotificationSendOptions {
  readonly signal?: AbortSignal;
}

function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function deliveryError(response: Response, transport: string): NotificationDeliveryError {
  const message = `${transport} delivery failed with HTTP ${response.status}`;
  if (response.status === 429) return new NotificationDeliveryError("rate_limit", message, retryAfterMs(response));
  if (response.status === 408) return new NotificationDeliveryError("timeout", message);
  if (response.status >= 500) return new NotificationDeliveryError("transient", message);
  return new NotificationDeliveryError("permanent", message);
}

function deliveryFailure(error: unknown): NotificationDeliveryError {
  if (error instanceof NotificationDeliveryError) return error;
  if (error instanceof DOMException && error.name === "AbortError")
    return new NotificationDeliveryError("timeout", "Notification delivery timed out", undefined, { cause: error });
  return new NotificationDeliveryError("ambiguous", error instanceof Error ? error.message : String(error), undefined, {
    cause: error,
  });
}

async function sendBounded(
  transport: NotificationTransport,
  message: NotificationMessage,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new NotificationDeliveryError("timeout", "Notification delivery timed out"));
    }, timeoutMs);
  });
  try {
    await Promise.race([transport.send(message, { signal: controller.signal }), timedOut]);
  } catch (error) {
    throw deliveryFailure(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface NotificationTransport {
  readonly name: string;
  accepts?(message: NotificationMessage): boolean;
  send(message: NotificationMessage, options?: NotificationSendOptions): Promise<void>;
}

export class DiscordTransport implements NotificationTransport {
  readonly name = "discord";
  constructor(
    private readonly webhookUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  accepts(message: NotificationMessage): boolean {
    return (
      message.topic !== "chat.command.result" &&
      (targetProvider(message) === undefined || targetProvider(message) === "discord")
    );
  }
  async send(message: NotificationMessage, options: NotificationSendOptions = {}): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: renderMessage(message) }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      throw deliveryFailure(error);
    }
    if (!response.ok) throw deliveryError(response, "Discord");
  }
}
export class SlackTransport implements NotificationTransport {
  readonly name = "slack";
  constructor(
    private readonly webhookUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  accepts(message: NotificationMessage): boolean {
    return (
      message.topic !== "chat.command.result" &&
      (targetProvider(message) === undefined || targetProvider(message) === "slack")
    );
  }
  async send(message: NotificationMessage, options: NotificationSendOptions = {}): Promise<void> {
    const response = await this.fetchImpl(this.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: renderMessage(message) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (!response.ok) throw deliveryError(response, "Slack");
  }
}

/** Delivers deferred Discord interaction results using the verified interaction token. */
export class DiscordInteractionReplyTransport implements NotificationTransport {
  readonly name = "discord-interaction-reply";
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}
  accepts(message: NotificationMessage): boolean {
    return replyTarget(message)?.provider === "discord";
  }
  async send(message: NotificationMessage, options: NotificationSendOptions = {}): Promise<void> {
    const target = replyTarget(message);
    if (!target || target.provider !== "discord")
      throw new NotificationDeliveryError("permanent", "Discord interaction reply target is absent");
    const response = await this.fetchImpl(
      `https://discord.com/api/v10/webhooks/${encodeURIComponent(target.applicationId)}/${encodeURIComponent(target.interactionToken)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: renderMessage(message) }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    if (!response.ok) throw deliveryError(response, "Discord interaction");
  }
}

/** Delivers Slack command results through response_url or the authenticated bot API. */
export class SlackReplyTransport implements NotificationTransport {
  readonly name = "slack-reply";
  constructor(
    private readonly botToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  accepts(message: NotificationMessage): boolean {
    const target = replyTarget(message);
    return target?.provider === "slack" && (target.responseUrl !== undefined || target.channelId !== undefined);
  }
  async send(message: NotificationMessage, options: NotificationSendOptions = {}): Promise<void> {
    const target = replyTarget(message);
    if (!target || target.provider !== "slack")
      throw new NotificationDeliveryError("permanent", "Slack reply target is absent");
    const response =
      target.responseUrl === undefined
        ? await this.fetchImpl("https://slack.com/api/chat.postMessage", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${this.botToken}` },
            body: JSON.stringify({
              channel: target.channelId,
              text: renderMessage(message),
              ...(target.threadTs === undefined ? {} : { thread_ts: target.threadTs }),
            }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          })
        : await this.fetchImpl(target.responseUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              response_type: "ephemeral",
              text: renderMessage(message),
              ...(target.threadTs === undefined ? {} : { thread_ts: target.threadTs }),
            }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
    if (!response.ok) throw deliveryError(response, "Slack response");
    if (target.responseUrl === undefined) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new NotificationDeliveryError("transient", "Slack chat.postMessage returned invalid JSON");
      }
      if (payload === null || typeof payload !== "object" || (payload as { ok?: unknown }).ok !== true) {
        throw new NotificationDeliveryError("transient", "Slack chat.postMessage did not accept the message");
      }
    }
  }
}

export class TelegramTransport implements NotificationTransport {
  readonly name = "telegram";
  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  accepts(message: NotificationMessage): boolean {
    return targetProvider(message) === undefined || targetProvider(message) === "telegram";
  }
  async send(message: NotificationMessage, options: NotificationSendOptions = {}): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(this.botToken)}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: this.chatId, text: renderMessage(message) }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      throw deliveryFailure(error);
    }
    if (!response.ok) throw deliveryError(response, "Telegram");
  }
}

export interface OutboxDispatcherOptions {
  readonly transports: readonly NotificationTransport[];
  readonly retryDelayMs?: (attempts: number) => number;
  readonly maxAttempts?: number;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
  /** Receives each failed delivery to one target, with its cause. */
  readonly diagnose?: (error: Error) => void;
}

export interface DispatchResult {
  readonly state: "empty" | "sent" | "retry" | "failed" | "invalid";
  readonly id?: string;
  readonly error?: string;
}

const defaultRetryDelay = (attempts: number): number => Math.min(60_000, 1_000 * 2 ** Math.min(attempts, 6));

export class OutboxDispatcher {
  private readonly retryDelayMs: (attempts: number) => number;
  private readonly maxAttempts: number;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly diagnose: ((error: Error) => void) | undefined;
  constructor(
    private readonly store: OutboxStore,
    private readonly transports: readonly NotificationTransport[],
    options: Omit<OutboxDispatcherOptions, "transports"> = {},
  ) {
    if (transports.length === 0) throw new Error("At least one notification transport is required");
    this.retryDelayMs = options.retryDelayMs ?? defaultRetryDelay;
    this.maxAttempts = options.maxAttempts ?? 5;
    if (!Number.isSafeInteger(this.maxAttempts) || this.maxAttempts < 1)
      throw new TypeError("maxAttempts must be a positive safe integer");
    this.now = options.now ?? (() => new Date());
    this.diagnose = options.diagnose;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1)
      throw new TypeError("timeoutMs must be a positive safe integer");
  }

  async dispatchOne(): Promise<DispatchResult> {
    const claimed = this.store.claimNextOutboxMessage();
    if (!claimed) return { state: "empty" };
    let payload: unknown;
    try {
      payload = JSON.parse(claimed.payloadJson);
    } catch {
      const error = "Outbox payload is not valid JSON";
      this.store.failOutboxMessage(claimed.id, claimed.claimToken, error);
      return { state: "invalid", id: claimed.id, error };
    }
    const message: NotificationMessage = { id: claimed.id, topic: claimed.topic, payload, attempts: claimed.attempts };
    // Every target gets its own attempt: one that fails does not stop the others,
    // and a retry sends only to the targets that have not received the message.
    const failures: { readonly transport: string; readonly failure: NotificationDeliveryError }[] = [];
    let accepted = false;
    for (const transport of this.transports) {
      if (transport.accepts !== undefined && !transport.accepts(message)) continue;
      accepted = true;
      if (this.store.hasOutboxTransportDelivery(claimed.id, transport.name)) continue;
      this.store.heartbeatOutboxMessage(claimed.id, claimed.claimToken);
      try {
        await sendBounded(transport, message, this.timeoutMs);
      } catch (error) {
        const failure = deliveryFailure(error);
        failures.push({ transport: transport.name, failure });
        this.diagnose?.(
          new Error(`Notification failed (${claimed.topic}) to ${transport.name}: ${failure.message}`, {
            cause: error,
          }),
        );
        continue;
      }
      this.store.markOutboxTransportSent(claimed.id, transport.name);
    }
    if (!accepted) {
      const error = "No notification transport accepts this outbox message";
      return this.retryOrFail(claimed, error, claimed.attempts >= this.maxAttempts);
    }
    if (failures.length === 0) {
      this.store.markOutboxSent(claimed.id, claimed.claimToken);
      return { state: "sent", id: claimed.id };
    }
    const detail = failures.map(({ transport, failure }) => `${transport}: ${failure.message}`).join("; ");
    const retryable = failures.filter(({ failure }) => failure.kind !== "permanent");
    return this.retryOrFail(
      claimed,
      detail,
      retryable.length === 0 || claimed.attempts >= this.maxAttempts,
      Math.max(0, ...retryable.map(({ failure }) => failure.retryAfterMs ?? 0)),
    );
  }

  private retryOrFail(
    claimed: ClaimedOutboxMessage,
    error: string,
    final: boolean,
    minimumDelayMs?: number,
  ): DispatchResult {
    if (final) {
      this.store.failOutboxMessage(claimed.id, claimed.claimToken, error);
      return { state: "failed", id: claimed.id, error };
    }
    this.store.retryOutboxMessage(
      claimed.id,
      claimed.claimToken,
      error,
      this.retryAt(claimed.attempts, minimumDelayMs),
    );
    return { state: "retry", id: claimed.id, error };
  }

  private retryAt(attempts: number, minimumDelayMs?: number): string {
    return new Date(this.now().getTime() + Math.max(this.retryDelayMs(attempts), minimumDelayMs ?? 0)).toISOString();
  }
}
function targetProvider(message: NotificationMessage): string | undefined {
  if (message.payload === null || typeof message.payload !== "object" || Array.isArray(message.payload))
    return undefined;
  const provider = (message.payload as Record<string, unknown>).provider;
  return typeof provider === "string" ? provider : undefined;
}
function replyTarget(message: NotificationMessage):
  | { readonly provider: "discord"; readonly applicationId: string; readonly interactionToken: string }
  | {
      readonly provider: "slack";
      readonly channelId: string;
      readonly responseUrl?: string;
      readonly threadTs?: string;
    }
  | undefined {
  if (
    message.topic !== "chat.command.result" ||
    message.payload === null ||
    typeof message.payload !== "object" ||
    Array.isArray(message.payload)
  )
    return undefined;
  const target = (message.payload as Record<string, unknown>).replyTarget;
  if (target === null || typeof target !== "object" || Array.isArray(target)) return undefined;
  const value = target as Record<string, unknown>;
  if (
    value.provider === "discord" &&
    typeof value.applicationId === "string" &&
    typeof value.interactionToken === "string"
  )
    return { provider: "discord", applicationId: value.applicationId, interactionToken: value.interactionToken };
  if (
    value.provider === "slack" &&
    typeof value.channelId === "string" &&
    (value.responseUrl === undefined || typeof value.responseUrl === "string") &&
    (value.threadTs === undefined || typeof value.threadTs === "string")
  )
    return {
      provider: "slack",
      channelId: value.channelId,
      ...(typeof value.responseUrl === "string" ? { responseUrl: value.responseUrl } : {}),
      ...(typeof value.threadTs === "string" ? { threadTs: value.threadTs } : {}),
    };
  return undefined;
}

function renderMessage(message: NotificationMessage): string {
  const payload = message.payload as Readonly<Record<string, unknown>> | null;
  // A chat reply is the command's answer; its payload holds the reply target (a Discord interaction token).
  if (message.topic === "chat.command.result") {
    const result = typeof payload?.result === "string" ? payload.result : "The command returned no result";
    return payload?.outcome === "error" ? `Error: ${result}` : result;
  }
  if (message.topic === "review.failed" && typeof payload?.pullRequestUrl === "string")
    return `Review failed: ${payload.pullRequestUrl} (job ${String(payload.jobId)}, ${String(payload.code)})`;
  return `[${message.topic}] ${JSON.stringify(message.payload)}`;
}
