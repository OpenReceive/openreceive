/**
 * Everything that crosses the wire to a FixedFloat-compatible API: the
 * HMAC-signed `/api/v2` POST, envelope parsing into data or FixedFloatApiError,
 * request/response log surfacing, and weight-budget reserve / 429 accounting.
 * The unauthenticated XML rates GET lives in fixedfloat-rates.ts.
 */

import { createHmac } from "node:crypto";
import { compact, isRecord, readTextUpTo } from "@openreceive/core";

// A provider's answer is a few kilobytes; the Go and .NET engines stop at the
// same 4 MiB.
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
import { optionalCoercedString } from "./fixedfloat-fields.ts";
import type { SwapProviderApiRequestLog, SwapProviderApiResponseLog } from "./provider.ts";

/** The process-local request weight guard the service attaches (see weight-budget.ts). */
export interface FixedFloatWeightBudget {
  reserve(path: string): Promise<void>;
  /** Throws the denial `reserve` would, without using any budget. */
  assertAvailable?(path: string): Promise<void>;
  markRateLimited(notice?: {
    readonly path?: string;
    readonly retryAfterSeconds?: number;
  }): Promise<void>;
}

interface FixedFloatEnvelope {
  readonly code?: unknown;
  readonly msg?: unknown;
  readonly data?: unknown;
}

export class FixedFloatApiError extends Error {
  readonly path: string;
  readonly kind: "api" | "http" | "invalid_json" | "network" | "rate_limited" | "timeout";
  readonly status?: number;
  readonly fixedFloatCode?: unknown;
  readonly fixedFloatMessage?: string;

  constructor(input: {
    readonly path: string;
    readonly kind: FixedFloatApiError["kind"];
    readonly status?: number;
    readonly fixedFloatCode?: unknown;
    readonly fixedFloatMessage?: string;
    readonly message: string;
    readonly cause?: unknown;
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = "FixedFloatApiError";
    this.path = input.path;
    this.kind = input.kind;
    this.status = input.status;
    this.fixedFloatCode = input.fixedFloatCode;
    this.fixedFloatMessage = input.fixedFloatMessage;
  }

  static fromFetchError(path: string, error: unknown): FixedFloatApiError {
    const aborted =
      error instanceof Error &&
      (error.name === "AbortError" || error.message.toLowerCase().includes("abort"));
    return new FixedFloatApiError({
      path,
      kind: aborted ? "timeout" : "network",
      message: aborted
        ? `FixedFloat ${path} request timed out.`
        : `FixedFloat ${path} request failed before a response was received.`,
      cause: error,
    });
  }
}

export class FixedFloatTransport {
  /** Already stripped of trailing slashes; also the origin of the XML rates GET. */
  readonly baseUrl: string;
  readonly fetcher: typeof globalThis.fetch;
  readonly requestTimeoutMs: number;
  private readonly provider: string;
  private readonly key: string;
  private readonly secret: string;
  private apiRequestLogger: ((entry: SwapProviderApiRequestLog) => void) | undefined;
  private apiResponseLogger: ((entry: SwapProviderApiResponseLog) => void) | undefined;
  private weightBudget: FixedFloatWeightBudget | undefined;

  constructor(input: {
    /** Provider name stamped on every log entry. */
    readonly provider: string;
    readonly key: string;
    readonly secret: string;
    readonly baseUrl: string;
    readonly fetch: typeof globalThis.fetch;
    readonly requestTimeoutMs: number;
  }) {
    this.provider = input.provider;
    this.key = input.key;
    this.secret = input.secret;
    this.baseUrl = input.baseUrl;
    this.fetcher = input.fetch;
    this.requestTimeoutMs = input.requestTimeoutMs;
  }

  attachApiRequestLogger(log: (entry: SwapProviderApiRequestLog) => void): void {
    this.apiRequestLogger = log;
  }

  attachApiResponseLogger(log: (entry: SwapProviderApiResponseLog) => void): void {
    this.apiResponseLogger = log;
  }

  attachWeightBudget(budget: FixedFloatWeightBudget): void {
    this.weightBudget = budget;
  }

  /** Refuse now when the attached guard would refuse `path`; uses no budget. */
  async assertAvailable(path: string): Promise<void> {
    await this.weightBudget?.assertAvailable?.(path);
  }

  async post(path: string, body: Record<string, unknown>): Promise<unknown> {
    if (this.weightBudget !== undefined) {
      await this.weightBudget.reserve(path);
    }
    const bodyString = JSON.stringify(body);
    // Surface every outbound request before the call. The service sink sanitizes
    // nested secrets (e.g. the order token on status/refund bodies); the API key
    // and HMAC signature live in headers and are deliberately never logged.
    this.logApiRequest(path, body);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let response: Response;
    let text: string;
    // A bare call on a local, never `this.fetcher(...)`: Cloudflare Workers and
    // browsers refuse a fetch that is called as a method of another object
    // ("Illegal invocation"). Node's fetch does not mind.
    const fetcher = this.fetcher;
    try {
      response = await fetcher(`${this.baseUrl}/api/v2/${path}`, {
        method: "POST",
        // Accept is sent by name: FixedFloat's own host answers 403 with an
        // HTML page to a request that carries none. Node's fetch adds one, but
        // a host's own fetch need not.
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json; charset=UTF-8",
          "X-API-KEY": this.key,
          "X-API-SIGN": createHmac("sha256", this.secret).update(bodyString).digest("hex"),
        },
        body: bodyString,
        // The key and the signature must not follow a redirect: a followed 307
        // repeats this request to whatever address the answer names. "manual"
        // hands the 3xx back as the answer; Workers does not take "error".
        redirect: "manual",
        signal: controller.signal,
      });
      // Inside the timer: a server that sends headers and then stalls the
      // body is a timeout too, not a request that hangs forever.
      text = await readTextUpTo(response, MAX_ANSWER_BYTES);
    } catch (error) {
      const apiError = FixedFloatApiError.fromFetchError(path, error);
      this.logApiResponse({
        path,
        status: 0,
        ok: false,
        msg: apiError.message,
      });
      throw apiError;
    } finally {
      clearTimeout(timeout);
    }
    let parsed: FixedFloatEnvelope;
    try {
      parsed = text.length === 0 ? {} : (JSON.parse(text) as FixedFloatEnvelope);
    } catch (error) {
      this.logApiResponse({
        path,
        status: response.status,
        ok: false,
        msg: `FixedFloat ${path} returned invalid JSON.`,
      });
      throw new FixedFloatApiError({
        path,
        kind: "invalid_json",
        status: response.status,
        message: `FixedFloat ${path} returned invalid JSON.`,
        cause: error,
      });
    }
    // Surface every response (including API-error envelopes) before any throw. The
    // service sink sanitizes nested secrets — notably the order token in a
    // create/order response — so this must not pre-redact.
    this.logApiResponse({
      path,
      status: response.status,
      ok: response.ok,
      code: parsed.code,
      msg: parsed.msg,
      data: parsed.data,
    });
    if (!response.ok) {
      if (response.status === 429 && this.weightBudget !== undefined) {
        await this.weightBudget.markRateLimited(
          compact({ path, retryAfterSeconds: readRetryAfterSeconds(response, parsed.data) }),
        );
      }
      throw new FixedFloatApiError({
        path,
        kind: response.status === 429 ? "rate_limited" : "http",
        status: response.status,
        fixedFloatMessage: optionalCoercedString(parsed.msg),
        message: formatFixedFloatApiErrorMessage(path, response.status, parsed.msg),
      });
    }
    if (parsed.code !== 0) {
      throw new FixedFloatApiError({
        path,
        kind: "api",
        fixedFloatCode: parsed.code,
        fixedFloatMessage: optionalCoercedString(parsed.msg),
        message: typeof parsed.msg === "string" ? parsed.msg : `FixedFloat ${path} failed.`,
      });
    }
    return parsed.data;
  }

  logApiRequest(path: string, body: Record<string, unknown> = {}): void {
    try {
      this.apiRequestLogger?.({
        provider: this.provider,
        path,
        has_body: Object.keys(body).length > 0,
        has_token: body.token != null,
      });
    } catch {
      // Diagnostic sinks cannot interrupt provider operations.
    }
  }

  logApiResponse(input: {
    readonly path: string;
    readonly status: number;
    readonly ok: boolean;
    readonly code?: unknown;
    readonly msg?: unknown;
    readonly data?: unknown;
  }): void {
    const pairCount = isRecord(input.data) ? input.data.pair_count : undefined;
    try {
      this.apiResponseLogger?.({
        provider: this.provider,
        path: input.path,
        status: input.status,
        ok: input.ok,
        code: typeof input.code === "number" ? input.code : undefined,
        has_data: input.data != null,
        items: Array.isArray(input.data) ? input.data.length : undefined,
        pair_count: typeof pairCount === "number" ? pairCount : undefined,
      });
    } catch {
      // Diagnostic sinks cannot interrupt provider operations.
    }
  }
}

/**
 * How long a 429 asks the caller to wait: the `Retry-After` header in whole
 * seconds, else a `retry_after` number in the response data. Undefined when
 * the provider named no wait.
 */
function readRetryAfterSeconds(response: Response, data: unknown): number | undefined {
  const header = response.headers.get("retry-after")?.trim();
  if (header !== undefined && /^\d{1,9}$/.test(header)) return Number(header);
  const fromBody = isRecord(data) ? data.retry_after : undefined;
  return typeof fromBody === "number" && Number.isFinite(fromBody) && fromBody > 0
    ? fromBody
    : undefined;
}

function formatFixedFloatApiErrorMessage(path: string, status: number, msg: unknown): string {
  const fixedFloatMessage = optionalCoercedString(msg);
  return fixedFloatMessage === undefined
    ? `FixedFloat ${path} failed with HTTP ${status}.`
    : `FixedFloat ${path} failed with HTTP ${status}: ${fixedFloatMessage}`;
}
