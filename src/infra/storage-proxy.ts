import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { urlToHttpOptions } from 'node:url';

/**
 * Same-origin mount path of the browser storage proxy. Presigned S3 URLs are
 * rewritten to `${STORAGE_PROXY_BASE_PATH}<object path><url.search>` so that browsers
 * only need to reach the API origin (e.g. behind a port-forward or strict egress rules).
 */
export const STORAGE_PROXY_BASE_PATH = '/motion-api/storage';

/** Idle-socket timeout for proxied storage requests (large uploads reset it on activity). */
const PROXY_IDLE_TIMEOUT_MS = 120_000;

// Headers that describe a single transport hop and must never be relayed in either direction.
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

export class StorageProxyError extends Error {
  readonly status: 400 | 404;

  constructor(message: string, status: 400 | 404) {
    super(message);
    this.name = 'StorageProxyError';
    this.status = status;
  }
}

export interface StorageBrowserProxyOptions {
  bucket: string;
  /** Internal S3 endpoint used for all server-side I/O. */
  endpoint: string;
  /** Browser-facing endpoint the presigner signs for. Defaults to `endpoint`. */
  publicEndpoint?: string;
}

export interface StorageProxyForwardInput {
  method: string;
  /** Raw (still percent-encoded) request path, starting with `/{bucket}/`. */
  rawPath: string;
  /** Raw query string including the leading `?`, or an empty string. */
  rawSearch: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
}

/**
 * Request headers relayed to S3: the canonical presigned CORS set plus conditional/byte-range
 * readers. Browser session cookies, Authorization, Origin/Referer and proxy hop metadata never
 * leave the API, since S3 authorizes by presigned signature alone.
 */
const RELAYED_REQUEST_HEADERS = new Set([
  'accept',
  'content-length',
  'content-range',
  'content-type',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-range',
  'if-unmodified-since',
  'range',
]);

function relayRequestHeaders(headers: Headers): Record<string, string> {
  const relayed: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (RELAYED_REQUEST_HEADERS.has(name) || name.startsWith('x-amz-')) relayed[name] = value;
  });
  return relayed;
}

function relayResponseHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const relayed: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP_HEADERS.has(name)) continue;
    relayed[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return relayed;
}

/**
 * Rewrites presigned S3 URLs to same-origin proxy URLs and relays the proxied requests to the
 * configured S3 endpoint. The relay is a byte-preserving pass-through: the raw path and query
 * (which carry the SigV4 signature) are forwarded unchanged and `Host` is set to the endpoint
 * the URL was signed for, so S3 validates the original signature exactly as on a direct upload.
 *
 * The relay only ever targets the configured bucket on the configured endpoint, and only for
 * requests that carry a presigned signature; S3 remains the authorization boundary.
 */
export class StorageBrowserProxy {
  readonly bucket: string;
  private readonly internal: URL;
  private readonly signer: URL;
  private readonly signerBasePath: string;

  constructor(options: StorageBrowserProxyOptions) {
    this.bucket = options.bucket;
    this.internal = new URL(options.endpoint);
    this.signer = new URL(options.publicEndpoint ?? options.endpoint);
    this.signerBasePath = this.signer.pathname.replace(/\/+$/, '');
  }

  /**
   * Convert a presigned S3 URL into a same-origin proxy URL. URLs that were not signed for the
   * configured signer endpoint (or do not address this bucket) are returned unchanged.
   */
  rewrite(presignedUrl: string): string {
    let parsed: URL;
    try {
      parsed = new URL(presignedUrl);
    } catch {
      return presignedUrl;
    }
    if (parsed.origin !== this.signer.origin) return presignedUrl;
    const keyPath = this.keyPathOf(parsed.pathname);
    if (keyPath === null || !this.isBucketPath(keyPath)) return presignedUrl;
    return `${STORAGE_PROXY_BASE_PATH}${keyPath}${parsed.search}`;
  }

  /** Path of `/{bucket}/{key}` relative to the signer endpoint base path, or null if outside it. */
  private keyPathOf(pathname: string): string | null {
    if (this.signerBasePath && pathname !== this.signerBasePath && !pathname.startsWith(`${this.signerBasePath}/`)) {
      return null;
    }
    return pathname.slice(this.signerBasePath.length) || '/';
  }

  private isBucketPath(keyPath: string): boolean {
    const prefix = `/${this.bucket}`;
    return keyPath === prefix || keyPath.startsWith(`${prefix}/`);
  }

  /**
   * Validate a proxied request path (already relative to the proxy mount) and return the upstream
   * request target: the raw object path and the `Host` value the signature was computed for.
   */
  resolveTarget(rawPath: string): { path: string; host: string } {
    if (!rawPath.startsWith('/')) {
      throw new StorageProxyError('Invalid storage proxy path', 400);
    }
    // Proxied URLs never carry the signer base path; map them onto the internal endpoint base path.
    const internalBasePath = this.internal.pathname.replace(/\/+$/, '');
    if (!this.isBucketPath(rawPath)) {
      throw new StorageProxyError('Storage proxy only serves the configured bucket', 404);
    }
    return { path: `${internalBasePath}${rawPath}`, host: this.signer.host };
  }

  /**
   * Opens the upstream request and resolves once the S3 response headers arrive. The response
   * body stays unread so the caller can stream it to the browser with backpressure.
   */
  async forward(input: StorageProxyForwardInput): Promise<IncomingMessage> {
    const target = this.resolveTarget(input.rawPath);
    const headers: RequestOptions['headers'] = {
      ...relayRequestHeaders(input.headers),
      host: target.host,
    };
    const request = this.internal.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = request({
      ...urlToHttpOptions(this.internal),
      method: input.method,
      path: `${target.path}${input.rawSearch}`,
      headers,
    });
    upstream.setTimeout(PROXY_IDLE_TIMEOUT_MS, () => {
      upstream.destroy(new Error('Storage proxy upstream timed out'));
    });
    input.signal?.addEventListener(
      'abort',
      () => upstream.destroy(new Error('Client disconnected')),
      { once: true },
    );

    if (input.body) {
      Readable.fromWeb(input.body as ReadableStream<Uint8Array>).pipe(upstream);
    } else {
      upstream.end();
    }

    return new Promise<IncomingMessage>((resolve, reject) => {
      upstream.once('response', (response) => resolve(response));
      upstream.once('error', reject);
    });
  }
}

/** Response headers of an S3 reply that are safe to relay to the browser verbatim. */
export function relayStorageResponseHeaders(response: IncomingMessage): Record<string, string> {
  return relayResponseHeaders(response.headers);
}
