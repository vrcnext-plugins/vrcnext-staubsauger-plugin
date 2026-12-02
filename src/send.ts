/**
 * Sending batches to seenbook through `ctx.http.fetch`.
 *
 * The bridge carries a request body of at most 1 MiB and refuses `Authorization`, so batches are
 * cut by serialized size as well as by count, and the token travels in seenbook's own
 * `X-Seenbook-Token` header.
 */

import { EVENT_SCHEMA_VERSION, type IngestResult, MAX_BATCH_EVENTS, type ObserverInput, type SeenbookEvent } from './seenbook.js';

/** Below the bridge's 1 MiB body limit, with room for the envelope. */
export const MAX_BATCH_BYTES = 900 * 1024;

export const TOKEN_HEADER = 'x-seenbook-token';

const encoder = new TextEncoder();
const byteLength = (value: string): number => encoder.encode(value).length;

/** One request body, ready to send, and how many events it carries. */
export interface Batch {
  readonly body: string;
  readonly count: number;
}

/**
 * Cuts events into request bodies of at most `maxBytes` UTF-8 bytes and `maxEvents` events. An
 * event too large to fit any batch on its own is returned in `oversized` instead of sent.
 */
export function batches(
  observer: ObserverInput,
  events: readonly SeenbookEvent[],
  limits: { maxBytes: number; maxEvents: number } = { maxBytes: MAX_BATCH_BYTES, maxEvents: MAX_BATCH_EVENTS },
): { batches: Batch[]; oversized: SeenbookEvent[] } {
  const head = `{"v":${String(EVENT_SCHEMA_VERSION)},"observer":${JSON.stringify(observer)},"events":[`;
  const tail = ']}';
  const overhead = byteLength(head) + byteLength(tail);
  const out: Batch[] = [];
  const oversized: SeenbookEvent[] = [];
  let parts: string[] = [];
  let size = overhead;
  const flush = (): void => {
    if (parts.length === 0) return;
    out.push({ body: head + parts.join(',') + tail, count: parts.length });
    parts = [];
    size = overhead;
  };
  for (const event of events) {
    const json = JSON.stringify(event);
    const bytes = byteLength(json);
    if (overhead + bytes > limits.maxBytes) {
      oversized.push(event);
      continue;
    }
    const separator = parts.length > 0 ? 1 : 0;
    if (size + separator + bytes > limits.maxBytes || parts.length >= limits.maxEvents) flush();
    size += (parts.length > 0 ? 1 : 0) + bytes;
    parts.push(json);
  }
  flush();
  return { batches: out, oversized };
}

/** `…/api/v1/events` under the configured server URL, which may carry a path prefix. */
export function eventsEndpoint(serverUrl: string): string {
  const url = new URL(serverUrl.trim());
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The server URL must start with http:// or https://.');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}/api/v1/events`;
}

/** The request for one batch. The token is a header of seenbook's own, never `Authorization`. */
export function batchRequest(body: string, token: string): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token.trim() }, body };
}

/** How one attempt ended. `retry` is worth another attempt; `auth` and `failed` are not. */
export type PostOutcome =
  | { readonly kind: 'ok'; readonly result: IngestResult }
  | { readonly kind: 'auth' | 'failed' | 'retry'; readonly error: string };

/** Statuses worth retrying: the server is busy, restarting or briefly unreachable behind a proxy. */
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

const isIngestResult = (value: unknown): value is IngestResult =>
  typeof value === 'object' && value !== null
  && 'accepted' in value && typeof value.accepted === 'number'
  && 'duplicates' in value && typeof value.duplicates === 'number'
  && 'rejected' in value && Array.isArray(value.rejected);

/** Classifies a response. A 2xx whose body is not seenbook's answer is a failure, not a success. */
export async function readOutcome(response: Response): Promise<PostOutcome> {
  const body = await response.text().catch(() => '');
  if (response.ok) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
    if (isIngestResult(parsed)) return { kind: 'ok', result: parsed };
    return { kind: 'failed', error: `The server answered ${String(response.status)} but not as seenbook does; is the URL right?` };
  }
  const error = `The server answered ${String(response.status)}: ${body.slice(0, 300)}`;
  if (response.status === 401 || response.status === 403) return { kind: 'auth', error };
  return { kind: RETRYABLE.has(response.status) ? 'retry' : 'failed', error };
}

/** Delays between attempts: four retries, then the sync stops until the next trigger. */
export const RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000];

export interface PostDeps {
  readonly request: (url: string, init: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly onRetry?: (error: string, attempt: number) => void;
}

/** Posts one batch, retrying network errors and busy answers with backoff. */
export async function postBatch(deps: PostDeps, url: string, request: RequestInit): Promise<PostOutcome> {
  for (let attempt = 0; ; attempt++) {
    let outcome: PostOutcome;
    try {
      outcome = await readOutcome(await deps.request(url, request));
    } catch (error) {
      // A refused permission or a stopped plugin is not something a retry fixes.
      if (error instanceof Error && (error.name === 'PermissionError' || error.name === 'AbortError')) {
        return { kind: 'failed', error: error.message };
      }
      outcome = { kind: 'retry', error: `Could not reach the server: ${error instanceof Error ? error.message : String(error)}` };
    }
    const delay = RETRY_DELAYS_MS[attempt];
    if (outcome.kind !== 'retry' || delay === undefined) return outcome;
    deps.onRetry?.(outcome.error, attempt + 1);
    await deps.sleep(delay);
  }
}
