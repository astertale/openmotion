import { Readable } from 'node:stream';
import {
  apiJson,
  ProviderError,
  publicProviderFetch,
  retryRead,
  streamMedia,
  type Fetcher,
} from '../../gateway/network.ts';
import type { Modality } from '../../shared/gateway.ts';
import {
  WAND_API_URL,
  WAND_CUTOUT_PATH,
  WAND_CUTOUT_TASKS_PATH,
  WAND_CUTOUT_VERSION,
  WAND_DEFAULT_PROFILE,
  WAND_GENERATIONS_PATH,
  WAND_MODEL_VERSION,
  WAND_TASKS_PATH,
  isWandCutoutTaskId,
  wandCutoutTaskId,
  wandRemoteTaskId,
  wandSizeFor,
  wandTaskId,
} from '../../shared/wand-models.ts';
import {
  GatewayError,
  buildGatewayPollError,
  type GatewayCallContext,
  type GatewaySubmitInput,
  type GatewayTaskOutput,
  type GatewayTaskPollResult,
} from './model-gateway.ts';

/** TokenHub task ids are opaque strings such as `251380669-VegaImage-<hex>` or `1400000001-ProcessImageAsync-<id>`. */
const VALID_TASK_ID = /^[A-Za-z0-9._-]{1,180}$/;
const MAX_JSON_BYTES = 16 * 1024 * 1024;

export interface WandGatewayOptions {
  /** TokenHub API origin; defaults to https://tokenhub.tencentmaas.com. */
  apiUrl?: string;
  /** API key from the TokenHub console, sent as `Authorization: Bearer`. */
  apiKey?: string;
  /** Custom transport (tests or self-hosted gateway); public HTTPS default is DNS-pinned. */
  fetcher?: Fetcher;
  /** Custom credential-free streaming transport for signed result URLs. */
  mediaStreamer?: (url: string, init: RequestInit) => Promise<Response>;
  /**
   * Local proxy DNS may answer every lookup with a Fake-IP address; opt-in to re-resolve result
   * hosts over public DoH. Private answers (including 169.254.169.254) remain rejected.
   */
  allowFakeIpFallback?: boolean;
}

export interface WandReference {
  bytes: Buffer;
  mimeType: string;
}

/** TokenHub accepts at most 10 reference images of png/jpeg, each ≤ 20 MB (`WAND 生图调用指南`). */
const REFERENCE_MIME_TYPES = new Set(['image/png', 'image/jpeg']);
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
/** Uploads are held until the matching submit; only this many most recent uploads are kept. */
const MAX_REMEMBERED_REFERENCES = 32;

function bufferToStream(bytes: Buffer): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array>;
}

function mimeTypeFor(url: string): string | undefined {
  const extension = new URL(url).pathname.toLowerCase().split('.').pop();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif' }[extension ?? ''];
}

/**
 * "WAND Image 1" through TokenHub:
 * - generation: POST /v1/wand/vega-images/generations returns a task_id, then GET
 *   /v1/wand/vega-images/tasks/<task_id> is polled until completed and the temporary
 *   `data[].url` is downloaded;
 * - background removal: the AI cutout tool (/v1/wand/tool/image-cutout, same submit/poll
 *   pattern, result in `output.file_url`).
 *
 * Submissions are never retried automatically (the upstream task is billable).
 */
export class WandImageGateway {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly fetcher: Fetcher;
  readonly mediaStreamer: (url: string, init: RequestInit) => Promise<Response>;
  private readonly references = new Map<string, WandReference>();

  constructor(options: WandGatewayOptions = {}) {
    this.apiUrl = (options.apiUrl ?? WAND_API_URL).replace(/\/$/, '');
    this.apiKey = options.apiKey ?? '';
    this.fetcher = options.fetcher ?? (this.apiUrl.startsWith('https://') ? publicProviderFetch : fetch);
    this.mediaStreamer = options.mediaStreamer ?? (options.fetcher
      ? (url, init) => options.fetcher!(url, { ...init, redirect: 'follow' })
      : (url, init) => streamMedia(url, init, 0, options.allowFakeIpFallback ?? false));
  }

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  /**
   * Keep an uploaded reference image until its job is submitted. TokenHub reads references from a
   * URL, and workspace blobs are not publicly reachable, so the bytes are sent as a data URL.
   */
  rememberReference(remoteAssetId: string, reference: WandReference): void {
    if (this.references.size >= MAX_REMEMBERED_REFERENCES) {
      const oldest = this.references.keys().next();
      if (!oldest.done) this.references.delete(oldest.value);
    }
    this.references.set(remoteAssetId, reference);
  }

  /** `data:<mime>;base64,<bytes>`, or an error when the upload is unusable. */
  private resolveReference(remoteAssetId: string, references?: ReadonlyMap<string, WandReference>): string {
    const reference = references?.get(remoteAssetId) ?? this.references.get(remoteAssetId);
    if (!reference) {
      throw new GatewayError('invalid_request', `WAND reference upload ${remoteAssetId} is no longer available. Upload the image again.`, { status: 400 });
    }
    if (reference.bytes.byteLength === 0 || reference.bytes.byteLength > MAX_REFERENCE_BYTES) {
      throw new GatewayError('asset_too_large', 'WAND reference images must be between 1 byte and 20 MB.', { status: 400 });
    }
    if (!REFERENCE_MIME_TYPES.has(reference.mimeType)) {
      throw new GatewayError('invalid_request', `WAND reference images must be PNG or JPEG (got ${reference.mimeType}).`, { status: 400 });
    }
    return `data:${reference.mimeType};base64,${reference.bytes.toString('base64')}`;
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' };
  }

  private requireKey(): void {
    if (!this.apiKey) {
      throw new GatewayError('unauthorized', 'TOKENHUB_API_KEY is required to generate with WAND.', { status: 500 });
    }
  }

  private transportError(error: unknown): GatewayError {
    const status = error instanceof ProviderError ? error.status : undefined;
    const code = status === 401 || status === 403 ? 'unauthorized'
      : status === 429 ? 'rate_limited'
        : status !== undefined && status >= 500 ? 'provider_error' : 'invalid_request';
    const message = status === 401 || status === 403
      ? 'TokenHub rejected the API key. Check TOKENHUB_API_KEY.'
      : status === 429
        ? 'TokenHub rate limit reached. Wait for running tasks to finish, then try again.'
        : status !== undefined && status >= 500
          ? 'TokenHub could not complete the WAND request. Try again later.'
          : 'TokenHub rejected the WAND image request. Adjust the prompt or parameters.';
    return new GatewayError(code, message, { status, retryable: status === 429 || (status !== undefined && status >= 500) });
  }

  private async requestJson(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    this.requireKey();
    try {
      return await apiJson(this.fetcher, `${this.apiUrl}${path}`, init, { timeoutMs: 30_000, maxBytes: MAX_JSON_BYTES }) as Record<string, unknown>;
    } catch (error) {
      throw error instanceof GatewayError ? error : this.transportError(error);
    }
  }

  async submitTask(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
    references?: ReadonlyMap<string, WandReference>,
  ): Promise<{ remoteTaskId: string }> {
    // The "remove background" scene always asks for `background: 'transparent'`; TokenHub serves
    // that from its AI cutout tool rather than from the generation model.
    if (input.parameters.background === 'transparent') return this.submitCutout(ctx, input, references);

    // The composer sends the shared (aspect_ratio, resolution) profile; TokenHub takes one `size`.
    // An explicit `size` (advanced parameters) is passed through unchanged.
    const explicitSize = typeof input.parameters.size === 'string' ? input.parameters.size.trim() : '';
    const size = explicitSize
      || wandSizeFor(input.parameters.aspect_ratio, input.parameters.resolution)
      || wandSizeFor(WAND_DEFAULT_PROFILE.aspect_ratio, WAND_DEFAULT_PROFILE.resolution);
    const payload: Record<string, unknown> = { model: WAND_MODEL_VERSION, prompt: input.prompt, size };
    const referenceImages = input.inputs.map(entry => this.resolveReference(entry.remoteAssetId, references));
    if (referenceImages.length) payload.input = [{ content: referenceImages.map(image_url => ({ type: 'input_image', image_url })) }];
    if (typeof input.parameters.output_format === 'string' && input.parameters.output_format) {
      payload.output_format = input.parameters.output_format;
    }
    if (typeof input.parameters.output_compression === 'number') {
      payload.output_compression = input.parameters.output_compression;
    }
    const result = await this.requestJson(WAND_GENERATIONS_PATH, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctx.signal,
    });
    const taskId = typeof result.task_id === 'string' ? result.task_id : '';
    if (!VALID_TASK_ID.test(taskId)) {
      throw new GatewayError('provider_error', 'TokenHub WAND did not return a valid task ID');
    }
    return { remoteTaskId: wandTaskId(taskId) };
  }

  /** AI cutout: one reference image in, one transparent PNG out (`AI 抠图调用指南`). */
  private async submitCutout(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
    references?: ReadonlyMap<string, WandReference>,
  ): Promise<{ remoteTaskId: string }> {
    const [first] = input.inputs;
    if (!first) {
      throw new GatewayError('invalid_request', 'WAND background removal needs one reference image.', { status: 400 });
    }
    const result = await this.requestJson(WAND_CUTOUT_PATH, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_url: this.resolveReference(first.remoteAssetId, references), version: WAND_CUTOUT_VERSION }),
      signal: ctx.signal,
    });
    const taskId = typeof result.task_id === 'string' ? result.task_id : '';
    if (!VALID_TASK_ID.test(taskId)) {
      throw new GatewayError('provider_error', 'TokenHub WAND did not return a valid task ID');
    }
    return { remoteTaskId: wandCutoutTaskId(taskId) };
  }

  async pollTask(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult> {
    const taskId = wandRemoteTaskId(input.remoteTaskId);
    if (!VALID_TASK_ID.test(taskId)) {
      throw new GatewayError('invalid_request', 'Invalid WAND task ID', { status: 400 });
    }
    const cutout = isWandCutoutTaskId(input.remoteTaskId);
    const signal = ctx.signal ?? new AbortController().signal;
    const result = await retryRead(
      () => this.requestJson(`${cutout ? WAND_CUTOUT_TASKS_PATH : WAND_TASKS_PATH}/${encodeURIComponent(taskId)}`, {
        method: 'GET', headers: this.headers(), signal,
      }),
      signal,
      5,
    );
    const remoteTaskId = input.remoteTaskId;
    const status = typeof result.status === 'string' ? result.status : '';
    if (status === 'queued' || status === 'in_progress') {
      return { remoteTaskId, status: status === 'queued' ? 'pending' : 'running' };
    }
    if (status === 'completed') {
      // Generation lists `data[].url`; the cutout tool returns one `output.file_url`.
      const entries = cutout ? [result.output] : Array.isArray(result.data) ? result.data : [];
      const outputs: GatewayTaskOutput[] = [];
      for (const [index, entry] of entries.entries()) {
        const record = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : undefined;
        const url = record?.[cutout ? 'file_url' : 'url'];
        if (typeof url !== 'string' || !url.trim()) continue;
        outputs.push({ remoteAssetId: `${taskId}_out_${index}`, downloadUrl: url, mimeType: mimeTypeFor(url) ?? 'image/png' });
      }
      if (!outputs.length) throw new GatewayError('provider_error', 'WAND task completed without image outputs');
      return { remoteTaskId, status: 'succeeded', outputs };
    }
    if (status === 'failed' || status === 'incomplete') {
      return { remoteTaskId, status: 'failed', error: buildGatewayPollError({
        modality: input.modality, code: 'provider_error',
        message: status === 'incomplete' ? 'WAND task ended before the image was complete.' : 'WAND image generation failed.',
      }) };
    }
    if (status === 'cancelled') {
      return { remoteTaskId, status: 'cancelled', error: buildGatewayPollError({
        modality: input.modality, code: 'cancelled', message: 'WAND image generation was cancelled.',
      }) };
    }
    throw new GatewayError('provider_error', `Unknown WAND task status: ${status || '<empty>'}`);
  }

  async downloadOutput(ctx: GatewayCallContext, output: GatewayTaskOutput): Promise<ReadableStream<Uint8Array>> {
    if (output.inlineBytes) return bufferToStream(output.inlineBytes);
    if (!output.downloadUrl) throw new GatewayError('provider_error', 'WAND output contains no downloadable source');
    const signal = ctx.signal ?? new AbortController().signal;
    const response = await retryRead(() => this.mediaStreamer(output.downloadUrl!, { method: 'GET', signal }), signal, 5);
    if (!response.ok || !response.body) {
      throw new GatewayError('provider_error', `WAND media download HTTP ${response.status}`, { status: response.status });
    }
    return response.body;
  }
}
