/**
 * Shared HTTP plumbing for the hosted providers. Errors name the provider and
 * the HTTP status only: response bodies can echo transcript text, and request
 * details carry the user's key, so neither is ever put in a message or log.
 */

export class ProviderError extends Error {
  readonly provider: string;
  readonly status?: number;
  constructor(provider: string, status?: number, detail?: string) {
    let msg: string;
    if (status === undefined) {
      msg = `${provider} transcription failed: ${detail ?? "the provider could not be reached"}`;
    } else {
      msg = `${provider} transcription failed (HTTP ${status})`;
      if (status === 401 || status === 403) msg += ": check the API key";
      else if (status === 404) msg += ": endpoint or model not found, check the base URL and model name";
      else if (status === 413) msg += ": the audio is too large for this provider";
      else if (status === 429) msg += ": rate limited, try again later";
      else if (detail) msg += `: ${detail}`;
    }
    super(msg);
    this.name = "ProviderError";
    this.provider = provider;
    this.status = status;
  }
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/** Largest provider answer read into memory. A transcript of hours of speech is a few MB. */
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

/**
 * A transfer is abandoned when nothing moves for this long: no upload slice
 * sent, no answer chunk read.
 */
export const PROVIDER_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * How long a provider may think after the whole upload has gone before its
 * answer starts. Long, because a synchronous provider can take many minutes
 * over a recording of a few hours.
 */
export const PROVIDER_ANSWER_WAIT_MS = 20 * 60 * 1000;

/**
 * Longest wait before the one retry after a 429 or 503, whatever the
 * provider's Retry-After asks for. Long enough for a per-minute rate limit to
 * reset, short enough that a recording is not held up for minutes.
 */
export const RETRY_AFTER_CAP_MS = 30 * 1000;

/** The wait when a 429 or 503 has no Retry-After, or one that cannot be read. */
export const RETRY_AFTER_DEFAULT_MS = 1000;

/** Statuses that mean "try again shortly": retried once, after Retry-After. */
const RETRY_STATUSES = new Set([429, 503]);

export interface RequestTiming {
  idleMs?: number;
  answerWaitMs?: number;
  /** Cap on the wait before retrying a 429 or 503 (default RETRY_AFTER_CAP_MS). */
  retryAfterCapMs?: number;
}

/**
 * Milliseconds to wait for a Retry-After header: whole seconds ("120") or an
 * HTTP date, never less than 0 or more than `capMs`. Missing or unreadable
 * values wait RETRY_AFTER_DEFAULT_MS.
 */
export function retryAfterMs(header: string | null, nowMs: number, capMs: number): number {
  const v = header?.trim() ?? "";
  let ms: number;
  if (/^\d+$/.test(v)) ms = Number(v) * 1000;
  else if (/[a-z]/i.test(v) && Number.isFinite(Date.parse(v))) ms = Date.parse(v) - nowMs;
  else ms = RETRY_AFTER_DEFAULT_MS;
  return Math.min(Math.max(ms, 0), capMs);
}

export type UploadProgress = (sentBytes: number, totalBytes: number) => void;

export interface RequestOptions extends RequestTiming {
  onUploadProgress?: UploadProgress;
}

/** Upload slice: progress is counted per slice handed to the connection. */
const UPLOAD_SLICE = 64 * 1024;

interface Sent {
  res: Response;
  /** The ProviderError for a timeout, or null when the clock did not run out. */
  timeoutError: () => ProviderError | null;
  /** Restart the idle clock; the caller calls it per answer chunk. */
  bump: () => void;
  done: () => void;
}

/** The request body as bytes plus the content type its encoding needs (FormData only). */
async function bodyBytes(url: string, init: RequestInit): Promise<{ bytes: Uint8Array; contentType: string | null } | null> {
  const body = init.body;
  if (body === undefined || body === null) return null;
  if (body instanceof Uint8Array) return { bytes: body, contentType: null };
  if (typeof body === "string") return { bytes: Buffer.from(body, "utf8"), contentType: "text/plain;charset=UTF-8" };
  const r = new Request(url, { method: init.method ?? "POST", body });
  return { bytes: new Uint8Array(await r.arrayBuffer()), contentType: r.headers.get("content-type") };
}

/** Drain a body without reading it into any message. */
async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

/**
 * Send the request; on a 429 or 503 wait for Retry-After (capped) and send it
 * once more. Any non-2xx answer left after that is a ProviderError with its
 * status. The abort signal cancels the wait.
 */
async function send(provider: string, url: string, init: RequestInit, signal: AbortSignal | undefined, options: RequestOptions): Promise<Sent> {
  // The retry streams the body again from byte 0. Report only bytes past the
  // furthest point so far, so upload progress never goes back down.
  const report = options.onUploadProgress;
  if (report) {
    let furthest = 0;
    options = {
      ...options,
      onUploadProgress: (sentBytes, totalBytes) => {
        if (sentBytes <= furthest) return;
        furthest = sentBytes;
        report(sentBytes, totalBytes);
      },
    };
  }
  let sent = await sendOnce(provider, url, init, signal, options);
  if (RETRY_STATUSES.has(sent.res.status)) {
    sent.done();
    const wait = retryAfterMs(sent.res.headers.get("retry-after"), Date.now(), options.retryAfterCapMs ?? RETRY_AFTER_CAP_MS);
    await discard(sent.res);
    await sleep(wait, signal);
    sent = await sendOnce(provider, url, init, signal, options);
  }
  if (!sent.res.ok) {
    sent.done();
    await discard(sent.res);
    throw new ProviderError(provider, sent.res.status);
  }
  return sent;
}

/** One attempt: the answer whatever its status, with the clocks still running. */
async function sendOnce(provider: string, url: string, init: RequestInit, signal: AbortSignal | undefined, options: RequestOptions): Promise<Sent> {
  const idleMs = options.idleMs ?? PROVIDER_IDLE_TIMEOUT_MS;
  const answerWaitMs = options.answerWaitMs ?? PROVIDER_ANSWER_WAIT_MS;
  const onUploadProgress = options.onUploadProgress;
  const clock = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting = false;
  let finished = false;
  const arm = (ms: number, answerWait: boolean) => {
    // Fetch can still pull from the upload after an early reply or network error.
    if (finished) return;
    clearTimeout(timer);
    waiting = answerWait;
    timer = setTimeout(() => clock.abort(), ms);
  };
  const bump = () => arm(idleMs, false);
  const done = () => {
    finished = true;
    clearTimeout(timer);
  };
  const combined = signal ? AbortSignal.any([signal, clock.signal]) : clock.signal;
  const timeoutError = () => {
    if (!clock.signal.aborted || signal?.aborted) return null;
    return new ProviderError(
      provider,
      undefined,
      waiting ? `no answer ${Math.round(answerWaitMs / 60_000)} min after the upload, gave up` : `no progress for ${Math.round(idleMs / 1000)} s, gave up`,
    );
  };
  bump();

  let res: Response;
  try {
    const body = await bodyBytes(url, init);
    let finalInit: RequestInit & { duplex?: "half" } = { ...init, redirect: "error", signal: combined };
    if (body) {
      // Streamed in slices so a slow upload that is still moving is not cut
      // off; once it has all gone, the provider gets the longer answer wait.
      const headers = new Headers(init.headers);
      if (body.contentType && !headers.has("content-type")) headers.set("content-type", body.contentType);
      headers.set("content-length", String(body.bytes.byteLength));
      let offset = 0;
      const total = body.bytes.byteLength;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= total) {
            arm(answerWaitMs, true);
            return controller.close();
          }
          bump();
          const next = Math.min(offset + UPLOAD_SLICE, total);
          controller.enqueue(body.bytes.subarray(offset, next));
          offset = next;
          if (total > 0) onUploadProgress?.(offset, total);
        },
      });
      finalInit = { ...finalInit, headers, body: stream, duplex: "half" };
    }
    res = await fetch(url, finalInit);
    bump();
  } catch (err) {
    done();
    const timedOut = timeoutError();
    if (timedOut) throw timedOut;
    if ((err as Error).name === "AbortError" || signal?.aborted) throw err;
    const code = (err as { cause?: { code?: string } }).cause?.code;
    throw new ProviderError(provider, undefined, code ? `network error (${code})` : "the provider could not be reached");
  }
  return { res, timeoutError, bump, done };
}

/**
 * fetch that turns network failures and non-2xx answers into a ProviderError.
 * A 429 or 503 is retried once, after Retry-After (see `send`). Redirects are
 * refused: requests carry the user's key in headers (xi-api-key,
 * x-goog-api-key, Authorization), and a redirect must not take it to another
 * host. Times out per `options` until the answer starts; the caller owns
 * reading the body.
 */
export async function request(provider: string, url: string, init: RequestInit, signal?: AbortSignal, options: RequestOptions = {}): Promise<Response> {
  const sent = await send(provider, url, init, signal, options);
  sent.done();
  return sent.res;
}

/**
 * Read a response body as UTF-8, failing once it passes `maxBytes` (checked
 * against Content-Length first, then while streaming) so a broken or hostile
 * endpoint cannot fill memory. `onTooLarge` builds the error to throw.
 */
export async function readCappedText(res: Response, maxBytes: number, onTooLarge: () => Error, onChunk?: () => void): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw onTooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk?.();
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw onTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function requestJson<T = unknown>(
  provider: string,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  maxBytes: number = MAX_RESPONSE_BYTES,
  options: RequestOptions = {},
): Promise<T> {
  const { res, timeoutError, bump, done } = await send(provider, url, init, signal, options);
  let text: string;
  try {
    text = await readCappedText(
      res,
      maxBytes,
      () => new ProviderError(provider, undefined, `the answer was larger than ${Math.round(maxBytes / (1024 * 1024))} MB`),
      bump,
    );
  } catch (err) {
    const timedOut = timeoutError();
    if (timedOut) throw timedOut;
    if (err instanceof ProviderError || (err as Error).name === "AbortError" || signal?.aborted) throw err;
    throw new ProviderError(provider, undefined, "the answer was cut off");
  } finally {
    done();
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderError(provider, res.status, "the answer was not valid JSON");
  }
}

function cancelled(): Error {
  const err = new Error("Transcription was cancelled");
  err.name = "AbortError";
  return err;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const onAbort = () => {
      clearTimeout(t);
      reject(cancelled());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
