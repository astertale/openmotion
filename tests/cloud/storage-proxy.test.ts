import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { STORAGE_PROXY_BASE_PATH, StorageBrowserProxy } from '../../src/infra/storage-proxy.ts';
import { StorageService, thumbnailKey, uploadStagingKey, workspaceBlobKey } from '../../src/infra/storage.ts';
import { createStorageProxyRoutes } from '../../src/routes/storage-proxy.ts';

const WID = '00000000-0000-4000-8000-000000000001';
const SHA = 'a'.repeat(64);
const UUID = '00000000-0000-4000-8000-00000000c0de';

interface SeenRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

interface FakeS3 {
  server: Server;
  endpoint: string;
  seen: SeenRequest[];
  /** Reply factory: defaults to 200 `application/octet-stream` echoing the stored body. */
  respond?: (req: SeenRequest, res: ServerResponse) => void;
}

async function startFakeS3(): Promise<FakeS3> {
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const record = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(record);
      const reply = (fake.respond ?? ((request, response) => {
        // Minimal S3 shape for CreateMultipartUpload; everything else echoes the stored body.
        if (request.method === 'POST' && /[?&]uploads(&|=)/.test(request.url)) {
          const body =
            '<?xml version="1.0"?><InitiateMultipartUploadResult><Bucket>openmotion</Bucket>' +
            '<Key>staging</Key><UploadId>mp-test-1</UploadId></InitiateMultipartUploadResult>';
          response.writeHead(200, { 'Content-Type': 'application/xml', 'Content-Length': String(body.length) });
          response.end(body);
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(request.body.length) });
        response.end(request.method === 'HEAD' ? undefined : request.body);
      }));
      reply(record, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  // eslint-disable-next-line @typescript-eslint/no-use-before-define
  return fake = { server, endpoint: `http://127.0.0.1:${port}`, seen };
}

let fake: FakeS3;

function createApp(storage: StorageService): Hono {
  assert.ok(storage.browserProxy);
  return new Hono().route(STORAGE_PROXY_BASE_PATH, createStorageProxyRoutes(storage.browserProxy));
}

const credentials = { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' };

describe('S3 browser storage proxy (S3_BROWSER_PROXY)', () => {
  before(async () => {
    await startFakeS3();
  });
  after(async () => {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
  });

  it('rewrites presigned PUT/GET/UploadPart URLs to same-origin proxy URLs', async () => {
    const storage = new StorageService({
      ...credentials,
      bucket: 'openmotion',
      region: 'us-east-1',
      endpoint: fake.endpoint,
      browserProxy: true,
    });
    try {
      const expectedPrefix = `${STORAGE_PROXY_BASE_PATH}/openmotion/`;
      const putUrl = await storage.presignPut(uploadStagingKey(WID, UUID), { contentType: 'image/png', expiresInSec: 900 });
      assert.ok(putUrl.startsWith(`${expectedPrefix}workspaces/${WID}/uploads/${UUID}?`), putUrl);
      assert.match(putUrl, /[?&]X-Amz-Signature=[0-9a-f]{64}/);
      // Presigned requests sign `host` only; every other header is relayed but unsigned.
      assert.match(putUrl, /[?&]X-Amz-SignedHeaders=host(&|$)/);

      // Immutable CAS keys additionally carry the window-aligned private immutable Cache-Control.
      const getUrl = await storage.presignGet(thumbnailKey(WID, SHA, 'w320'), {
        expiresInSec: 900,
        responseContentType: 'image/jpeg',
      });
      assert.ok(getUrl.startsWith(`${expectedPrefix}workspaces/${WID}/thumbnails/${SHA}/w320.jpg?`), getUrl);
      assert.match(getUrl, /response-content-type=image%2Fjpeg/);
      assert.match(getUrl, /response-cache-control=private%2C%20max-age%3D31536000%2C%20immutable/);

      const { uploadId } = await storage.createMultipartUpload(uploadStagingKey(WID, UUID), 'video/mp4');
      const partUrl = await storage.presignUploadPart(uploadStagingKey(WID, UUID), uploadId, 2, { expiresInSec: 900 });
      assert.ok(partUrl.startsWith(`${expectedPrefix}workspaces/${WID}/uploads/${UUID}?`), partUrl);
      assert.match(partUrl, /[?&]partNumber=2(&|$)/);
      assert.match(partUrl, /[?&]uploadId=/);
    } finally {
      storage.close();
    }
  });

  it('is disabled by default and keeps raw S3 URLs for MCP clients that opt out', async () => {
    const disabled = new StorageService({
      ...credentials,
      bucket: 'openmotion',
      region: 'us-east-1',
      endpoint: fake.endpoint,
    });
    const enabled = new StorageService({
      ...credentials,
      bucket: 'openmotion',
      region: 'us-east-1',
      endpoint: fake.endpoint,
      browserProxy: true,
    });
    try {
      assert.equal(disabled.browserProxy, undefined);
      const raw = await disabled.presignGet(workspaceBlobKey(WID, SHA));
      assert.ok(raw.startsWith(`${fake.endpoint}/openmotion/`));

      const key = workspaceBlobKey(WID, SHA);
      const optedOut = await enabled.presignGet(key, { skipBrowserProxy: true });
      assert.ok(optedOut.startsWith(`${fake.endpoint}/openmotion/`));
      assert.equal(
        await enabled.presignPut(key, { contentType: 'text/plain', skipBrowserProxy: true }).then((url) => url.startsWith(`${fake.endpoint}/`)),
        true,
      );
      assert.equal(
        await enabled.presignGet(key).then((url) => url.startsWith(`${STORAGE_PROXY_BASE_PATH}/`)),
        true,
      );
    } finally {
      disabled.close();
      enabled.close();
    }
  });

  it('rejects configuration that cannot produce path-style presigned URLs', () => {
    assert.throws(
      () => new StorageService({ ...credentials, bucket: 'openmotion', region: 'us-east-1', browserProxy: true }),
      /explicit S3 endpoint/,
    );
    assert.throws(
      () =>
        new StorageService({
          ...credentials,
          bucket: 'openmotion',
          region: 'us-east-1',
          endpoint: fake.endpoint,
          forcePathStyle: false,
          browserProxy: true,
        }),
      /explicit S3 endpoint/,
    );
  });

  it('relays a presigned PUT with the exact signed path, query, Host and Content-Type, streaming the body', async () => {
    const storage = new StorageService({ ...credentials, bucket: 'openmotion', region: 'us-east-1', endpoint: fake.endpoint, browserProxy: true });
    try {
      const app = createApp(storage);
      const key = uploadStagingKey(WID, UUID);
      const proxyUrl = await storage.presignPut(key, { contentType: 'image/png', contentLength: 7, expiresInSec: 900 });
      fake.seen.length = 0;
      fake.respond = (req, res) => {
        res.writeHead(200, { ETag: '"d41d8cd98f00b204e9800998ecf8427e"', 'Content-Length': '0' });
        res.end();
      };
      const response = await app.request(proxyUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': '7',
          // Same-origin browser requests carry app cookies and browser-only headers.
          Cookie: 'om_session=secret',
          'Accept-Encoding': 'gzip, deflate, br',
          Origin: 'http://localhost:4173',
          'X-Forwarded-For': '203.0.113.9',
        },
        body: Buffer.from('pngdata'),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('etag'), '"d41d8cd98f00b204e9800998ecf8427e"');

      assert.equal(fake.seen.length, 1);
      const seen = fake.seen[0];
      const signed = new URL(proxyUrl, 'http://localhost:4173');
      assert.equal(seen.method, 'PUT');
      assert.equal(seen.url, `${signed.pathname.slice(STORAGE_PROXY_BASE_PATH.length)}${signed.search}`);
      assert.equal(seen.headers.host, new URL(fake.endpoint).host);
      assert.equal(seen.headers['content-type'], 'image/png');
      assert.equal(seen.headers['content-length'], '7');
      assert.equal(seen.body.toString(), 'pngdata');
      assert.equal(seen.headers.cookie, undefined);
      assert.equal(seen.headers.origin, undefined);
      assert.equal(seen.headers['accept-encoding'], undefined);
      assert.equal(seen.headers['x-forwarded-for'], undefined);
    } finally {
      storage.close();
    }
  });

  it('relays Range GETs with a 206 status and Content-Range, preserving the byte slice', async () => {
    const storage = new StorageService({ ...credentials, bucket: 'openmotion', region: 'us-east-1', endpoint: fake.endpoint, browserProxy: true });
    try {
      const app = createApp(storage);
      const proxyUrl = await storage.presignGet(workspaceBlobKey(WID, SHA), {
        expiresInSec: 900,
        responseContentType: 'video/mp4',
      });
      fake.seen.length = 0;
      const payload = Buffer.alloc(64 * 1024, 7);
      fake.respond = (req, res) => {
        const range = req.headers.range;
        if (!range) {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length), 'Accept-Ranges': 'bytes' });
          res.end(payload);
          return;
        }
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        assert.ok(match);
        const start = Number(match[1]);
        const end = Math.min(Number(match[2]), payload.length - 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, max-age=31536000, immutable',
        });
        res.end(payload.subarray(start, end + 1));
      };

      const ranged = await app.request(proxyUrl, { headers: { Range: 'bytes=1024-2047', 'If-None-Match': '"stale"' } });
      assert.equal(ranged.status, 206);
      assert.equal(ranged.headers.get('content-range'), `bytes 1024-2047/${payload.length}`);
      assert.equal(ranged.headers.get('content-length'), '1024');
      assert.equal(ranged.headers.get('accept-ranges'), 'bytes');
      assert.equal(ranged.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), payload.subarray(1024, 2048));
      assert.equal(fake.seen[0].headers.range, 'bytes=1024-2047');
      assert.equal(fake.seen[0].headers['if-none-match'], '"stale"');

      const full = await app.request(proxyUrl);
      assert.equal(full.status, 200);
      assert.equal(full.headers.get('content-length'), String(payload.length));
      assert.deepEqual(Buffer.from(await full.arrayBuffer()), payload);
    } finally {
      storage.close();
    }
  });

  it('returns an S3 error (e.g. expired signature) and a HEAD reply without a body', async () => {
    const storage = new StorageService({ ...credentials, bucket: 'openmotion', region: 'us-east-1', endpoint: fake.endpoint, browserProxy: true });
    try {
      const app = createApp(storage);
      const proxyUrl = await storage.presignGet(workspaceBlobKey(WID, SHA), { expiresInSec: 900 });
      fake.respond = (req, res) => {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '1234', 'Accept-Ranges': 'bytes' });
          res.end();
        } else {
          const body = '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>';
          res.writeHead(403, { 'Content-Type': 'application/xml', 'Content-Length': String(body.length) });
          res.end(body);
        }
      };
      const head = await app.request(proxyUrl, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), '1234');
      assert.equal(await head.text(), '');

      const expired = await app.request(`${proxyUrl.replace(/X-Amz-Expires=\d+/, 'X-Amz-Expires=99999999')}`, {
        headers: { Range: 'bytes=0-1' },
      });
      assert.equal(expired.status, 403);
      assert.match(await expired.text(), /AccessDenied/);
    } finally {
      storage.close();
    }
  });

  it('refuses unsigned requests and paths outside the configured bucket without touching S3', async () => {
    const storage = new StorageService({ ...credentials, bucket: 'openmotion', region: 'us-east-1', endpoint: fake.endpoint, browserProxy: true });
    try {
      const app = createApp(storage);
      fake.seen.length = 0;
      const unsigned = await app.request(`${STORAGE_PROXY_BASE_PATH}/openmotion/workspaces/${WID}/blobs/${SHA}`);
      assert.equal(unsigned.status, 400);
      assert.match(unsigned.headers.get('content-type') ?? '', /json/);
      const foreignBucket = await app.request(`${STORAGE_PROXY_BASE_PATH}/other-bucket/key?X-Amz-Signature=${'0'.repeat(64)}`);
      assert.equal(foreignBucket.status, 404);
      assert.deepEqual(fake.seen, []);
    } finally {
      storage.close();
    }
  });

  it('signs for S3_PUBLIC_ENDPOINT but relays to the internal endpoint with the signed Host', async () => {
    const storage = new StorageService({
      ...credentials,
      bucket: 'openmotion',
      region: 'us-east-1',
      endpoint: fake.endpoint,
      publicEndpoint: 'http://s3.public.test:9000',
      browserProxy: true,
    });
    try {
      const app = createApp(storage);
      const proxyUrl = await storage.presignGet(workspaceBlobKey(WID, SHA), { expiresInSec: 900 });
      assert.ok(proxyUrl.startsWith(`${STORAGE_PROXY_BASE_PATH}/openmotion/workspaces/${WID}/blobs/${SHA}?`));
      fake.seen.length = 0;
      fake.respond = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(req.body);
      };
      assert.equal((await app.request(proxyUrl)).status, 200);
      assert.equal(fake.seen[0].headers.host, 's3.public.test:9000');
      const signed = new URL(proxyUrl, 'http://x');
      assert.equal(fake.seen[0].url, `${signed.pathname.slice(STORAGE_PROXY_BASE_PATH.length)}${signed.search}`);
    } finally {
      storage.close();
    }
  });

  it('reports 502 when the S3 endpoint is unreachable', async () => {
    const proxy = new StorageBrowserProxy({ bucket: 'openmotion', endpoint: 'http://127.0.0.1:1' });
    const app = new Hono().route(STORAGE_PROXY_BASE_PATH, createStorageProxyRoutes(proxy));
    const response = await app.request(`${STORAGE_PROXY_BASE_PATH}/openmotion/key?X-Amz-Signature=${'a'.repeat(64)}`);
    assert.equal(response.status, 502);
  });
});
