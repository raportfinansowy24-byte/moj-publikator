export type ProviderOperation = "read" | "idempotent" | "publish";

export class ProviderRequestError extends Error {
  readonly retryable: boolean;
  readonly ambiguous: boolean;
  readonly status?: number;

  constructor(
    name: "PlatformHttpError" | "NetworkError",
    message: string,
    retryable: boolean,
    ambiguous: boolean,
    status?: number,
  ) {
    super(message);
    this.name = name;
    this.retryable = retryable;
    this.ambiguous = ambiguous;
    this.status = status;
  }
}

/** Bounded JSON/API transport adapted from Postline (MIT); never use for media streams. */
export async function boundedProviderFetch(
  fetcher: typeof fetch,
  input: string | URL,
  init: RequestInit = {},
  timeoutMs = 15_000,
  maxBytes = 1_048_576,
): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (init.signal?.aborted) abort();
  else init.signal?.addEventListener("abort", abort, { once: true });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let rejectDeadline: (error: Error) => void = () => undefined;
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const timer = setTimeout(() => {
    controller.abort();
    rejectDeadline(new Error("Provider API response deadline exceeded"));
  }, timeoutMs);
  const request = async () => {
    const response = await fetcher(input, { ...init, signal: controller.signal });
    if (!response.body) return response;
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new Error("Provider API response size exceeded");
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  try { return await Promise.race([request(), deadline]); }
  finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", abort);
    controller.abort();
    if (reader) void reader.cancel().catch(() => undefined);
  }
}

export async function providerRequest(
  fetcher: typeof fetch,
  url: string | URL,
  init: RequestInit & { operation: ProviderOperation },
  timeoutMs = 15_000,
): Promise<Response> {
  const { operation, ...request } = init;
  try { return await boundedProviderFetch(fetcher, url, request, timeoutMs); }
  catch {
    const ambiguous = operation === "publish";
    throw new ProviderRequestError("NetworkError", "Provider network request failed", !ambiguous, ambiguous);
  }
}

export function providerHttpError(status: number, operation: ProviderOperation): ProviderRequestError {
  const ambiguous = operation === "publish" && status >= 500;
  return new ProviderRequestError(
    "PlatformHttpError",
    `Provider request failed with HTTP ${status}`,
    !ambiguous && (status === 429 || status >= 500),
    ambiguous,
    status,
  );
}

export async function providerJson<T>(
  fetcher: typeof fetch,
  url: string | URL,
  init: RequestInit & { operation: ProviderOperation },
  timeoutMs = 15_000,
): Promise<T> {
  const response = await providerRequest(fetcher, url, init, timeoutMs);
  const raw = await response.text();
  let body: unknown = {};
  if (raw) { try { body = JSON.parse(raw); } catch { body = { message: raw.slice(0, 500) }; } }
  if (!response.ok) throw providerHttpError(response.status, init.operation);
  return body as T;
}

export function trustedUploadSessionUrl(platform: "youtube" | "tiktok", value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Provider upload session URL is invalid"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash)
    throw new Error("Provider upload session URL is invalid");
  const trusted = platform === "youtube"
    ? url.hostname === "www.googleapis.com" && url.pathname === "/upload/youtube/v3/videos" &&
      Boolean(url.searchParams.get("upload_id"))
    : ["open-upload.tiktokapis.com", "upload.us.tiktokapis.com"].includes(url.hostname) && url.pathname === "/video/" && Boolean(url.searchParams.get("upload_id")) && Boolean(url.searchParams.get("upload_token"));
  if (!trusted) throw new Error("Provider upload session URL is not trusted");
  return url.href;
}
