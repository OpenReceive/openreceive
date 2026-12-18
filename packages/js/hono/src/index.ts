import {
  type CreateHttpHandlerOptions,
  type CreateStackOptions,
  createHttpHandler,
  createProxyRateLimitingConfig,
  createRequestId,
  createStack,
  errorResponse,
  HttpError,
  type HttpHandler,
  isStackOptions,
  isUnderPrefix,
  mapHostRouteError,
} from "@openreceive/http";
import type { Context, Env, MiddlewareHandler } from "hono";

// @openreceive/hono — Hono middleware over @openreceive/http. All routing,
// authorization, host integration and error mapping live in @openreceive/http;
// Hono already speaks the Web Request/Response the handler takes, so this only
// decides which requests are OpenReceive's and hands them over.
//
//   app.use("/openreceive/*", openReceiveHono({
//     wallet: { nwc: process.env.NWC_URI },
//     storage: { db, onPaid },
//     amountFor,
//     authorize: ({ native }) => Boolean((native as Context).get("userId")),
//   }));
//
// The Hono Context is passed through as `native`, so what earlier middleware
// set with c.set() (a session, a user) and the runtime's bindings (c.env) are
// available to your policy.
//
// Prefixes: the middleware answers the paths under its prefix (default
// /openreceive), matched against the request's full path, and calls next() for
// everything else, so `app.use("*", ...)` composes with the rest of the app.
// Inside app.route("/api", sub) or a basePath("/api") app, pass the full path:
// `prefix: "/api/openreceive"`.
//
// Cloudflare Workers cannot keep a wallet connection or a database pool
// between requests. Pass a function of the Context instead of options: it runs
// once per OpenReceive request, and the stack it builds is closed before the
// response returns.

export * from "@openreceive/http/adapter-surface";

interface HonoAdapterExtras {
  /**
   * Opt-in client-IP attribution for `rateLimiting`: a Web Request has no
   * socket IP, so the Hono adapter must read a forwarded header — and that is
   * only safe when YOUR reverse proxy or platform sets it (a direct-to-origin
   * client can forge it). `true` reads the first hop of `x-forwarded-for`; a
   * string names another header (e.g. `"cf-connecting-ip"` on Cloudflare).
   * Alternatively pass `rateLimiting.ip`, for example with Hono's getConnInfo.
   */
  readonly trustProxyIpHeader?: boolean | string;
}

/** Composed form: a prebuilt `{ service, host, authorize }`. */
export interface HonoOptions extends CreateHttpHandlerOptions, HonoAdapterExtras {}

/** All-in-one form: host hooks + `wallet` + `storage`; the middleware builds service and host. */
export interface HonoStackOptions extends CreateStackOptions, HonoAdapterExtras {}

/** What a per-request function returns: either form, without `prefix`. */
export type HonoRequestOptions = Omit<HonoOptions, "prefix"> | Omit<HonoStackOptions, "prefix">;

/**
 * Per-request form, for runtimes that keep nothing between requests
 * (Cloudflare Workers): called with the Hono Context of each OpenReceive
 * request, after the prefix matched.
 */
export type HonoOptionsFactory<E extends Env = Env> = (
  c: Context<E>,
) => HonoRequestOptions | Promise<HonoRequestOptions>;

/** The per-request form's own settings. */
export interface HonoFactorySettings {
  /** Where the routes live, as a full path. Default `/openreceive`. */
  readonly prefix?: string;
}

export interface HonoMiddleware<E extends Env = Env> extends MiddlewareHandler<E> {
  /** The normalized prefix the middleware answers under ("" for a root mount). */
  readonly prefix: string;
  /**
   * All-in-one form only: settles when the first boot has finished. It rejects
   * only for a configuration that can never work (no code, a bad one, a wallet
   * that can spend). A relay that did not answer resolves it, and requests
   * check again, so it does not prove the wallet answered.
   */
  readonly ready?: Promise<void>;
  /** All-in-one form only: closes the service the middleware created. */
  readonly close?: () => Promise<void>;
}

/**
 * Build a Hono middleware that serves the OpenReceive routes under its prefix.
 *
 * Three forms:
 * - All-in-one (the happy path): host hooks + `wallet` + `storage`. The
 *   middleware builds the service and host once (the first request awaits
 *   boot) and exposes `ready`/`close`. It starts no background process:
 *   settlement of abandoned checkouts happens opportunistically through the
 *   durable reconcile gate in the host database.
 * - Composed: a prebuilt `{ service, host, authorize }`.
 * - Per request: a function of the Context returning either form, for
 *   Cloudflare Workers. The prefix comes from the second argument.
 */
export function openReceiveHono<E extends Env = Env>(
  options: HonoOptions | HonoStackOptions,
): HonoMiddleware<E>;
export function openReceiveHono<E extends Env = Env>(
  factory: HonoOptionsFactory<E>,
  settings?: HonoFactorySettings,
): HonoMiddleware<E>;
export function openReceiveHono<E extends Env = Env>(
  options: HonoOptions | HonoStackOptions | HonoOptionsFactory<E>,
  settings: HonoFactorySettings = {},
): HonoMiddleware<E> {
  if (typeof options === "function") return perRequestMiddleware(options, settings);
  if (isStackOptions(options)) {
    const { trustProxyIpHeader, ...stackOptions } = options;
    const stack = createStack({ ...stackOptions, ...ipSource(stackOptions, trustProxyIpHeader) });
    return Object.defineProperties(middlewareFor<E>(stack.handler), {
      ready: { value: stack.ready, enumerable: true },
      close: { value: stack.close, enumerable: true },
    });
  }
  const { trustProxyIpHeader, ...handlerOptions } = options;
  return middlewareFor<E>(
    createHttpHandler({ ...handlerOptions, ...ipSource(handlerOptions, trustProxyIpHeader) }),
  );
}

/**
 * Map a host/service error onto a JSON Response for one of your own routes.
 * Returns the Response to return, or `null` when the caller should rethrow.
 */
export function sendHostRouteError(error: unknown): Response | null {
  const mapped = mapHostRouteError(error);
  if (mapped === null) return null;
  return new Response(JSON.stringify(mapped.body), {
    status: mapped.status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function ipSource(
  options: Pick<CreateHttpHandlerOptions, "rateLimiting">,
  trustProxyIpHeader: boolean | string | undefined,
) {
  return createProxyRateLimitingConfig(options.rateLimiting, trustProxyIpHeader, {
    requireIpSource: "Hono",
  });
}

function middlewareFor<E extends Env>(handler: HttpHandler): HonoMiddleware<E> {
  const middleware: MiddlewareHandler<E> = async (c, next) => {
    if (!isUnderPrefix(new URL(c.req.url).pathname, handler.prefix)) {
      await next();
      return;
    }
    return await respond(handler, c);
  };
  return Object.defineProperty(middleware, "prefix", {
    value: handler.prefix,
    enumerable: true,
  }) as HonoMiddleware<E>;
}

function perRequestMiddleware<E extends Env>(
  factory: HonoOptionsFactory<E>,
  settings: HonoFactorySettings,
): HonoMiddleware<E> {
  const prefix = normalizePrefix(settings.prefix ?? "/openreceive");
  const middleware: MiddlewareHandler<E> = async (c, next) => {
    if (!isUnderPrefix(new URL(c.req.url).pathname, prefix)) {
      await next();
      return;
    }
    const options = await factory(c);
    if ("prefix" in options && options.prefix !== undefined) {
      throw new TypeError(
        "openReceiveHono's per-request function returned a prefix. Pass it as the second " +
          'argument instead — openReceiveHono((c) => ({ ... }), { prefix: "/openreceive" }) — ' +
          "so requests outside it never build a stack.",
      );
    }
    if (isStackOptions(options)) {
      // The guard narrows to the core options type, which lacks the adapter's own extras.
      const { trustProxyIpHeader, ...stackOptions } = options as Omit<HonoStackOptions, "prefix">;
      const stack = createStack({
        ...stackOptions,
        prefix,
        ...ipSource(stackOptions, trustProxyIpHeader),
      });
      try {
        return await respond(stack.handler, c);
      } finally {
        await stack.close();
      }
    }
    const { trustProxyIpHeader, ...handlerOptions } = options as HonoOptions;
    return await respond(
      createHttpHandler({
        ...handlerOptions,
        prefix,
        ...ipSource(handlerOptions, trustProxyIpHeader),
      }),
      c,
    );
  };
  return Object.defineProperty(middleware, "prefix", {
    value: prefix,
    enumerable: true,
  }) as HonoMiddleware<E>;
}

async function respond(handler: HttpHandler, c: Context): Promise<Response> {
  try {
    return await handler(await unreadRequest(c), { native: c });
  } catch (error) {
    // Bridge-level refusals (a body no one can read again) are OpenReceive's
    // own error responses, not the app's to render.
    if (error instanceof HttpError) return errorResponse(error, createRequestId());
    throw error;
  }
}

/**
 * The request with its body still readable. Usually that is `c.req.raw` as
 * the runtime delivered it. When earlier middleware read the body through
 * Hono (c.req.json(), a validator), Hono keeps a copy and the request is
 * rebuilt from it; a body read off `c.req.raw` directly is gone.
 */
async function unreadRequest(c: Context): Promise<Request> {
  const raw = c.req.raw;
  if (!raw.bodyUsed) return raw;
  let body: ArrayBuffer;
  try {
    body = await c.req.arrayBuffer();
  } catch {
    throw new HttpError(
      500,
      "INTERNAL",
      "Earlier middleware read this request's body from c.req.raw, so OpenReceive cannot " +
        "read it. Read bodies through c.req.json() or c.req.text(), which keep a copy, or " +
        "mount openReceiveHono before that middleware.",
    );
  }
  const headers = new Headers(raw.headers);
  headers.delete("content-length");
  return new Request(raw.url, { method: raw.method, headers, body, signal: raw.signal });
}

/** The handler's own prefix rule (packages/js/http/src/router.ts). */
function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  const value = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const withoutTrailing = value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
  return withoutTrailing === "/" ? "" : withoutTrailing;
}
