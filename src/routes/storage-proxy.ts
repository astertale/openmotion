import { Hono } from 'hono';
import { Readable } from 'node:stream';
import {
  STORAGE_PROXY_BASE_PATH,
  StorageBrowserProxy,
  StorageProxyError,
  relayStorageResponseHeaders,
} from '../infra/storage-proxy.ts';

/** Statuses whose response must not carry a body (RFC 9110 null body statuses). */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * Same-origin relay for presigned S3 URLs: `ALL /motion-api/storage/{bucket}/{key}?X-Amz-*`.
 * No session auth is applied here; the presigned signature (validated by S3) is the credential.
 */
export function createStorageProxyRoutes(proxy: StorageBrowserProxy): Hono {
  const app = new Hono();

  app.all('/*', async (c) => {
    const requestUrl = new URL(c.req.url);
    const rawPath = requestUrl.pathname.slice(STORAGE_PROXY_BASE_PATH.length);
    const rawSearch = requestUrl.search;
    const method = c.req.method;

    // Never relay unsigned requests: the relay is for presigned URLs only, not a generic S3 facade.
    if (!/(?:[?&])X-Amz-Signature=[^&]+/.test(rawSearch)) {
      return c.json({ error: 'A presigned storage signature is required' }, 400);
    }

    let upstream;
    try {
      upstream = await proxy.forward({
        method,
        rawPath,
        rawSearch,
        headers: c.req.raw.headers,
        // node-server exposes the request body as a web stream for every non-GET/HEAD request.
        body: method === 'GET' || method === 'HEAD' ? null : c.req.raw.body,
        signal: c.req.raw.signal,
      });
    } catch (error) {
      if (error instanceof StorageProxyError) return c.json({ error: error.message }, error.status);
      return c.json({ error: 'Object storage is unreachable' }, 502);
    }

    const status = upstream.statusCode ?? 502;
    const headers = relayStorageResponseHeaders(upstream);
    if (method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
      upstream.resume();
      return new Response(null, { status, headers });
    }
    return new Response(Readable.toWeb(upstream) as ReadableStream, { status, headers });
  });

  return app;
}
