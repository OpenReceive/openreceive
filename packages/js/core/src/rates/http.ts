/**
 * HTTP transport for Simple Price compatible endpoints. Everything that touches
 * the network lives here; response interpretation stays in `./parsing.ts`.
 */

import { AnswerTooLongError, readTextUpTo } from "../bounded-text.ts";
import { type BtcFiatRateMap, PriceFeedError } from "../money/decimal.ts";
import {
  OPENRECEIVE_FALLBACK_PRICE_FEED_URL,
  OPENRECEIVE_PRICE_FEED_FALLBACK_TIMEOUT_MS,
  OPENRECEIVE_PRICE_FEED_PRIMARY_TIMEOUT_MS,
  OPENRECEIVE_PRIMARY_PRICE_FEED_URL,
} from "./constants.ts";
import { parseAvailableSimplePriceResponse, parseSimplePriceResponse } from "./parsing.ts";
import type {
  AvailableRatesProvider,
  LivePriceSourceId,
  SourcedPriceProvider,
  SimplePriceFetch,
  SimplePriceHttpResponse,
} from "./types.ts";

// A price answer is a few kilobytes; the Go and .NET engines stop at the same
// 1 MiB.
const MAX_ANSWER_BYTES = 1024 * 1024;

export interface HttpSimplePriceProviderOptions {
  url: string;
  source: LivePriceSourceId;
  fetch?: SimplePriceFetch;
  timeoutMs?: number;
}

/**
 * Fetches a Simple Price compatible HTTP endpoint and selects the requested
 * fiat currencies. When `timeoutMs` is set, a slow endpoint is aborted so the
 * caller can fall through to another feed.
 *
 * @throws {PriceFeedError} for any transport, status, or body
 * failure — never a `RangeError`, which would read as payer input upstream.
 */
export class HttpSimplePriceProvider implements SourcedPriceProvider, AvailableRatesProvider {
  readonly url: string;
  readonly source: LivePriceSourceId;
  readonly timeoutMs?: number;
  #fetch: SimplePriceFetch;

  constructor(options: HttpSimplePriceProviderOptions) {
    this.url = options.url;
    this.source = options.source;
    this.timeoutMs = options.timeoutMs;
    // Bound to globalThis: browsers throw "Illegal invocation" when fetch is
    // called with a receiver other than the global (here it would be `this`).
    this.#fetch =
      options.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as SimplePriceFetch);
  }

  async getBtcFiatRates(currencies: readonly string[]): Promise<BtcFiatRateMap> {
    return parseSimplePriceResponse(await this.#fetchJson(), currencies, this.source);
  }

  // Returns every well-formed currency the endpoint carries, for caching the
  // whole feed in one read.
  async getAllBtcFiatRates(): Promise<BtcFiatRateMap> {
    return parseAvailableSimplePriceResponse(await this.#fetchJson());
  }

  // The timeout covers the whole exchange, body included: a server that sends
  // its headers and then stalls must not hold the quote open forever.
  async #fetchJson(): Promise<unknown> {
    const headers = { accept: "application/json" };
    // A bare call on a local, never `this.#fetch(...)`: a host may hand over
    // the runtime's own fetch, and Cloudflare Workers and browsers refuse it
    // when it is called as a method of another object.
    const fetcher = this.#fetch;
    if (this.timeoutMs === undefined) {
      return this.#readJson(await fetcher(this.url, { headers }));
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Reject first: the abort also fails the pending read, and the race
        // must report the timeout, not the aborted read.
        reject(
          new PriceFeedError(
            `price source ${this.source} did not respond within ${this.timeoutMs}ms`,
          ),
        );
        controller.abort();
      }, this.timeoutMs);
    });

    try {
      return await Promise.race([
        (async () =>
          this.#readJson(await fetcher(this.url, { headers, signal: controller.signal })))(),
        timeout,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #readJson(response: SimplePriceHttpResponse): Promise<unknown> {
    if (!response.ok) {
      throw new PriceFeedError(`price source ${this.source} returned HTTP ${response.status}`);
    }

    let text: string;
    try {
      text = await readTextUpTo(response, MAX_ANSWER_BYTES);
    } catch (error) {
      if (!(error instanceof AnswerTooLongError)) throw error;
      throw new PriceFeedError(`price source ${this.source} returned an answer that is too long`);
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new PriceFeedError(
        `price source ${this.source} returned a body that is not JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

export interface LivePriceFeedProviders {
  readonly primary: HttpSimplePriceProvider;
  readonly fallback: HttpSimplePriceProvider;
}

// Builds the primary and fallback live feed providers from the hard-coded URLs
// (or caller overrides). Both carry a timeout: an unbounded fallback would hold
// every fiat quote open for the platform fetch default.
export function createLivePriceFeedProviders(
  options: {
    fetch?: SimplePriceFetch;
    primaryUrl?: string;
    fallbackUrl?: string;
    primaryTimeoutMs?: number;
    fallbackTimeoutMs?: number;
  } = {},
): LivePriceFeedProviders {
  return {
    primary: new HttpSimplePriceProvider({
      url: options.primaryUrl ?? OPENRECEIVE_PRIMARY_PRICE_FEED_URL,
      source: "primary",
      fetch: options.fetch,
      timeoutMs: options.primaryTimeoutMs ?? OPENRECEIVE_PRICE_FEED_PRIMARY_TIMEOUT_MS,
    }),
    fallback: new HttpSimplePriceProvider({
      url: options.fallbackUrl ?? OPENRECEIVE_FALLBACK_PRICE_FEED_URL,
      source: "fallback",
      fetch: options.fetch,
      timeoutMs: options.fallbackTimeoutMs ?? OPENRECEIVE_PRICE_FEED_FALLBACK_TIMEOUT_MS,
    }),
  };
}
