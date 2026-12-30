// An HTTP answer read up to a bound. A swap provider and a price feed are
// other parties' servers, and `response.text()` reads whatever they send: a
// broken or hostile one could fill the process's memory with a single answer.
// The Go and .NET engines bound the same reads.

/** What the reader needs of a fetch answer; a host's own fetch may give less. */
export interface BoundedTextSource {
  text(): Promise<string>;
  headers?: { get(name: string): string | null } | undefined;
  body?: unknown;
}

export class AnswerTooLongError extends Error {
  constructor(maxBytes: number) {
    super(`the answer is longer than ${maxBytes} bytes`);
    this.name = "AnswerTooLongError";
  }
}

interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<unknown>;
}

/**
 * The body as text. One longer than `maxBytes` fails with
 * {@link AnswerTooLongError}: at once when the answer declares its length,
 * otherwise when the read passes the bound.
 */
export async function readTextUpTo(response: BoundedTextSource, maxBytes: number): Promise<string> {
  const stream = response.body as { getReader?: () => ByteReader; cancel?: () => Promise<unknown> };
  const streamed = typeof stream?.getReader === "function";
  const declared = Number(response.headers?.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    if (streamed) await stream.cancel?.().catch(() => undefined);
    throw new AnswerTooLongError(maxBytes);
  }
  if (!streamed) {
    // A host's own fetch that hands over no stream: the whole text is all it
    // offers, so the bound can only be checked after the read.
    const text = await response.text();
    if (text.length > maxBytes) throw new AnswerTooLongError(maxBytes);
    return text;
  }

  const reader = (stream.getReader as () => ByteReader)();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new AnswerTooLongError(maxBytes);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
