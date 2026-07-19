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
  constructor(readonly kind: NotificationDeliveryKind, message: string, readonly retryAfterMs?: number, options?: ErrorOptions) {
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
  if (error instanceof DOMException && error.name === "AbortError") return new NotificationDeliveryError("timeout", "Notification delivery timed out", undefined, { cause: error });
  return new NotificationDeliveryError("ambiguous", error instanceof Error ? error.message : String(error), undefined, { cause: error });
}

async function sendBounded(transport: NotificationTransport, message: NotificationMessage, timeoutMs: number): Promise<void> {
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
  send(message: NotificationMessage, options?: NotificationSendOptions): Promise<void>;
}

export class DiscordTransport implements NotificationTransport {
  readonly name = "discord";
  constructor(private readonly webhookUrl: string, private readonly fetchImpl: typeof fetch = fetch) {}
  async send(message: NotificationMessage, options: NotificationSendOptions = {}): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.webhookUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: renderMessage(message) }), ...(options.signal === undefined ? {} : { signal: options.signal }) });
    } catch (error) {
      throw deliveryFailure(error);
    }
    if (!response.ok) throw deliveryError(response, "Discord");
  }
}

export class TelegramTransport implements NotificationTransport {
  readonly name = "telegram";
  constructor(private readonly botToken: string, private readonly chatId: string, private readonly fetchImpl: typeof fetch = fetch) {}
  async send(message: NotificationMessage, options: NotificationSendOptions = {}): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(this.botToken)}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: this.chatId, text: renderMessage(message) }), ...(options.signal === undefined ? {} : { signal: options.signal }) });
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
  constructor(private readonly store: OutboxStore, private readonly transports: readonly NotificationTransport[], options: Omit<OutboxDispatcherOptions, "transports"> = {}) {
    if (transports.length === 0) throw new Error("At least one notification transport is required");
    this.retryDelayMs = options.retryDelayMs ?? defaultRetryDelay;
    this.maxAttempts = options.maxAttempts ?? 5;
    if (!Number.isSafeInteger(this.maxAttempts) || this.maxAttempts < 1) throw new TypeError("maxAttempts must be a positive safe integer");
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) throw new TypeError("timeoutMs must be a positive safe integer");
  }

  async dispatchOne(): Promise<DispatchResult> {
    const claimed = this.store.claimNextOutboxMessage();
    if (!claimed) return { state: "empty" };
    let payload: unknown;
    try { payload = JSON.parse(claimed.payloadJson); } catch {
      const error = "Outbox payload is not valid JSON";
      this.store.failOutboxMessage(claimed.id, claimed.claimToken, error);
      return { state: "invalid", id: claimed.id, error };
    }
    const message: NotificationMessage = { id: claimed.id, topic: claimed.topic, payload, attempts: claimed.attempts };
    try {
      for (const transport of this.transports) {
        if (this.store.hasOutboxTransportDelivery(claimed.id, transport.name)) continue;
        this.store.heartbeatOutboxMessage(claimed.id, claimed.claimToken);
        await sendBounded(transport, message, this.timeoutMs);
        this.store.markOutboxTransportSent(claimed.id, transport.name);
      }
      this.store.markOutboxSent(claimed.id, claimed.claimToken);
      return { state: "sent", id: claimed.id };
    } catch (error) {
      const failure = deliveryFailure(error);
      const detail = failure.message;
      if (failure.kind === "permanent" || claimed.attempts >= this.maxAttempts) {
        this.store.failOutboxMessage(claimed.id, claimed.claimToken, detail);
        return { state: "failed", id: claimed.id, error: detail };
      }
      this.store.retryOutboxMessage(claimed.id, claimed.claimToken, detail, this.retryAt(claimed.attempts, failure.retryAfterMs));
      return { state: "retry", id: claimed.id, error: detail };
    }
  }

  private retryAt(attempts: number, minimumDelayMs?: number): string {
    return new Date(this.now().getTime() + Math.max(this.retryDelayMs(attempts), minimumDelayMs ?? 0)).toISOString();
  }
}

function renderMessage(message: NotificationMessage): string {
  return `[${message.topic}] ${JSON.stringify(message.payload)}`;
}
