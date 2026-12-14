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
  KLING_MAX_PROMPT,
  KLING_OMNI_GENERATIONS_PATH,
  KLING_OMNI_MODEL_ID,
  KLING_OMNI_VERSION,
  KLING_TASKS_PATH,
  MINIMAX_H3_GENERATIONS_PATH,
  MINIMAX_H3_MODEL_ID,
  MINIMAX_H3_TASKS_PATH,
  MINIMAX_H3_VERSION,
  TOKENHUB_VIDEO_API_URL,
  WAND_VIDEO_TASKS_PATH,
  WAND_VIDEO_VERSION,
  klingShotPrompt,
  tokenhubRatioFor,
  tokenhubResolutionFor,
  tokenhubVideoRemoteTaskId,
  tokenhubVideoRouteModelId,
  tokenhubVideoTaskId,
} from '../../shared/tokenhub-video-models.ts';
import {
  GatewayError,
  buildGatewayPollError,
  type GatewayCallContext,
  type GatewaySubmitInput,
  type GatewayTaskOutput,
  type GatewayTaskPollResult,
} from './model-gateway.ts';

const VALID_TASK_ID = /^[A-Za-z0-9._-]{1,180}$/;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
/** First frames may be PNG/JPEG/WebP; TokenHub re-encodes them upstream. */
const REFERENCE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_REMEMBERED_REFERENCES = 32;

export interface TokenHubVideoGatewayOptions {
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

export interface TokenHubVideoReference {
  bytes: Buffer;
  mimeType: string;
}

function bufferToStream(bytes: Buffer): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array>;
}

function clampDuration(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

function stringParam(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * TokenHub video models behind the OpenDesign provider:
 * - WAND-Vega-Video (`/v1/wand/vega-videos/tasks`)
 * - MiniMax H3 (`/v1/wand/minimax-video-v2/generation`)
 * - Kling V3 Omni (`/v1/wand/kling/omni-video`)
 *
 * Workspace blobs are not publicly reachable, so first frames travel as Base64 data URLs.
 * Submissions are never retried automatically (the upstream task is billable).
 */
export class TokenHubVideoGateway {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly fetcher: Fetcher;
  readonly mediaStreamer: (url: string, init: RequestInit) => Promise<Response>;
  private readonly references = new Map<string, TokenHubVideoReference>();

  constructor(options: TokenHubVideoGatewayOptions = {}) {
    this.apiUrl = (options.apiUrl ?? TOKENHUB_VIDEO_API_URL).replace(/\/$/, '');
    this.apiKey = options.apiKey ?? '';
    this.fetcher = options.fetcher ?? (this.apiUrl.startsWith('https://') ? publicProviderFetch : fetch);
    this.mediaStreamer = options.mediaStreamer ?? (options.fetcher
      ? (url, init) => options.fetcher!(url, { ...init, redirect: 'follow' })
      : (url, init) => streamMedia(url, init, 0, options.allowFakeIpFallback ?? false));
  }

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  /** Keeps an uploaded reference until its job is submitted (TokenHub reads a URL or data URL). */
  rememberReference(remoteAssetId: string, reference: TokenHubVideoReference): void {
    if (this.references.size >= MAX_REMEMBERED_REFERENCES) {
      const oldest = this.references.keys().next();
      if (!oldest.done) this.references.delete(oldest.value);
    }
    this.references.set(remoteAssetId, reference);
  }

  private resolveReference(remoteAssetId: string, references?: ReadonlyMap<string, TokenHubVideoReference>): string {
    const reference = references?.get(remoteAssetId) ?? this.references.get(remoteAssetId);
    if (!reference) {
      throw new GatewayError('invalid_request', `TokenHub reference upload ${remoteAssetId} is no longer available. Upload the image again.`, { status: 400 });
    }
    if (reference.bytes.byteLength === 0 || reference.bytes.byteLength > MAX_REFERENCE_BYTES) {
      throw new GatewayError('asset_too_large', 'TokenHub first frames must be between 1 byte and 20 MB.', { status: 400 });
    }
    if (!REFERENCE_MIME_TYPES.has(reference.mimeType)) {
      throw new GatewayError('invalid_request', `TokenHub first frames must be PNG, JPEG or WebP (got ${reference.mimeType}).`, { status: 400 });
    }
    return `data:${reference.mimeType};base64,${reference.bytes.toString('base64')}`;
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' };
  }

  private requireKey(): void {
    if (!this.apiKey) {
      throw new GatewayError('unauthorized', 'TOKENHUB_API_KEY is required to generate TokenHub video.', { status: 500 });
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
          ? 'TokenHub could not complete the video request. Try again later.'
          : 'TokenHub rejected the video request. Adjust the prompt or parameters.';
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

  private firstFrame(input: GatewaySubmitInput, references?: ReadonlyMap<string, TokenHubVideoReference>): string | undefined {
    const entry = input.inputs.find(item => item.role !== 'last_frame');
    return entry ? this.resolveReference(entry.remoteAssetId, references) : undefined;
  }

  async submitTask(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
    references?: ReadonlyMap<string, TokenHubVideoReference>,
  ): Promise<{ remoteTaskId: string }> {
    const frame = this.firstFrame(input, references);
    const parameters = input.parameters;
    // Studio always submits `wand-video` plus the tab route; direct upstream ids stay supported.
    const routeModelId = input.modelId === MINIMAX_H3_MODEL_ID || input.modelId === KLING_OMNI_MODEL_ID
      ? input.modelId
      : tokenhubVideoRouteModelId(parameters);
    // The picker publishes WAND Video 1's tiers, so resolution/ratio are mapped onto the route model.
    const resolution = tokenhubResolutionFor(routeModelId, stringParam(parameters.resolution));
    const ratio = tokenhubRatioFor(routeModelId, stringParam(parameters.ratio));

    let path: string;
    let payload: Record<string, unknown>;

    if (routeModelId === KLING_OMNI_MODEL_ID) {
      // Kling timeout: 3–15s. Shot count/style arrive as Studio-side parameters and become the
      // `shot n, m, words;` template, which requires per-shot seconds to add up to the duration.
      const duration = clampDuration(parameters.duration, 3, 15, 5);
      const text = parameters.multi_shot_count !== undefined || parameters.multi_shot_style !== undefined
        ? klingShotPrompt(input.prompt, parameters.multi_shot_count, parameters.multi_shot_style, duration)
        : input.prompt.slice(0, KLING_MAX_PROMPT);
      path = KLING_OMNI_GENERATIONS_PATH;
      payload = {
        model: KLING_OMNI_VERSION,
        contents: [
          { type: 'prompt', text },
          ...(frame ? [{ type: 'first_frame', url: frame }] : []),
        ],
        settings: {
          resolution,
          duration,
          multi_shot: true,
          ...(frame ? {} : { aspect_ratio: ratio }),
        },
      };
    } else if (routeModelId === MINIMAX_H3_MODEL_ID) {
      // H3 requires resolution and duration; `ratio` is required for text and fixed to the image otherwise.
      const duration = clampDuration(parameters.duration, 4, 15, 6);
      path = MINIMAX_H3_GENERATIONS_PATH;
      payload = {
        model: MINIMAX_H3_VERSION,
        content: [
          { type: 'text', text: input.prompt },
          ...(frame ? [{ type: 'image_url', image_url: { url: frame }, role: 'first_frame' }] : []),
        ],
        resolution,
        duration,
        ...(frame ? {} : { ratio }),
      };
    } else {
      const duration = clampDuration(parameters.duration, 4, 15, 5);
      path = WAND_VIDEO_TASKS_PATH;
      payload = {
        model: WAND_VIDEO_VERSION,
        content: [
          { type: 'text', text: input.prompt },
          ...(frame ? [{ type: 'image_url', image_url: { url: frame }, role: 'first_frame' }] : []),
        ],
        resolution,
        ratio,
        duration,
      };
    }

    const result = await this.requestJson(path, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctx.signal,
    });
    // WAND and MiniMax return `id`/`task_id`; Kling nests it under `data.id`.
    const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? result.data as Record<string, unknown>
      : undefined;
    const taskId = typeof result.task_id === 'string' ? result.task_id
      : typeof result.id === 'string' ? result.id
        : typeof data?.id === 'string' ? data.id
          : '';
    if (!VALID_TASK_ID.test(taskId)) {
      throw new GatewayError('provider_error', 'TokenHub video did not return a valid task ID');
    }
    return { remoteTaskId: tokenhubVideoTaskId(routeModelId, taskId) };
  }

  async pollTask(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult> {
    const taskId = tokenhubVideoRemoteTaskId(input.remoteTaskId);
    if (!VALID_TASK_ID.test(taskId)) {
      throw new GatewayError('invalid_request', 'Invalid TokenHub video task ID', { status: 400 });
    }
    const signal = ctx.signal ?? new AbortController().signal;
    const path = input.remoteTaskId.startsWith('kling:')
      ? `${KLING_TASKS_PATH}/${encodeURIComponent(taskId)}`
      : input.remoteTaskId.startsWith('minimax-h3:')
        ? `${MINIMAX_H3_TASKS_PATH}/${encodeURIComponent(taskId)}`
        : `${WAND_VIDEO_TASKS_PATH}/${encodeURIComponent(taskId)}`;
    const result = await retryRead(
      () => this.requestJson(path, { method: 'GET', headers: this.headers(), signal }),
      signal,
      5,
    );
    const remoteTaskId = input.remoteTaskId;

    if (input.remoteTaskId.startsWith('kling:')) {
      const entry = Array.isArray(result.data) && result.data[0] && typeof result.data[0] === 'object'
        ? result.data[0] as Record<string, unknown>
        : undefined;
      const status = typeof entry?.status === 'string' ? entry.status : '';
      if (status === 'submitted' || status === 'processing') return { remoteTaskId, status: 'running' };
      if (status === 'succeeded') {
        const rawOutputs = entry?.outputs;
        const outputs = Array.isArray(rawOutputs) ? rawOutputs as Record<string, unknown>[] : [];
        const url = outputs.find(output => output.type === 'video' && typeof output.url === 'string')?.url
          ?? outputs.find(output => typeof output.url === 'string')?.url;
        return this.succeeded(remoteTaskId, taskId, typeof url === 'string' ? url : undefined);
      }
      if (status === 'failed') {
        return this.failed(input.modality, remoteTaskId, typeof entry?.message === 'string' ? entry.message : undefined, 'Kling video generation failed.');
      }
      throw new GatewayError('provider_error', `Unknown Kling task status: ${status || '<empty>'}`);
    }

    if (input.remoteTaskId.startsWith('minimax-h3:')) {
      // V2 wraps the task: `task.status`, `task.content.url`, `task.error.message`.
      const task = result.task && typeof result.task === 'object' && !Array.isArray(result.task)
        ? result.task as Record<string, unknown>
        : undefined;
      const status = typeof task?.status === 'string' ? task.status : '';
      if (status === 'queued') return { remoteTaskId, status: 'pending' };
      if (status === 'running') return { remoteTaskId, status: 'running' };
      if (status === 'succeeded') {
        const content = task?.content && typeof task.content === 'object' ? task.content as Record<string, unknown> : undefined;
        return this.succeeded(remoteTaskId, taskId, typeof content?.url === 'string' ? content.url : undefined);
      }
      if (status === 'failed') {
        const error = task?.error && typeof task.error === 'object' ? task.error as Record<string, unknown> : undefined;
        return this.failed(input.modality, remoteTaskId, typeof error?.message === 'string' ? error.message : undefined, 'MiniMax video generation failed.');
      }
      if (status === 'cancelled') {
        return {
          remoteTaskId,
          status: 'cancelled',
          error: buildGatewayPollError({ modality: input.modality, code: 'cancelled', message: 'MiniMax video generation was cancelled.' }),
        };
      }
      throw new GatewayError('provider_error', `Unknown MiniMax task status: ${status || '<empty>'}`);
    }

    const status = typeof result.status === 'string' ? result.status : '';
    if (status === 'queued') return { remoteTaskId, status: 'pending' };
    if (status === 'running') return { remoteTaskId, status: 'running' };
    if (status === 'succeeded') {
      const content = result.content && typeof result.content === 'object' ? result.content as Record<string, unknown> : undefined;
      return this.succeeded(remoteTaskId, taskId, typeof content?.video_url === 'string' ? content.video_url : undefined);
    }
    if (status === 'failed') {
      const error = result.error && typeof result.error === 'object' ? result.error as Record<string, unknown> : undefined;
      return this.failed(input.modality, remoteTaskId, typeof error?.message === 'string' ? error.message : undefined, 'WAND video generation failed.');
    }
    throw new GatewayError('provider_error', `Unknown WAND task status: ${status || '<empty>'}`);
  }

  private succeeded(remoteTaskId: string, taskId: string, url: string | undefined): GatewayTaskPollResult {
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new GatewayError('provider_error', 'TokenHub video task succeeded without a video URL');
    }
    return {
      remoteTaskId,
      status: 'succeeded',
      outputs: [{ remoteAssetId: `${taskId}_out_0`, downloadUrl: url, mimeType: 'video/mp4' }],
    };
  }

  private failed(modality: Modality, remoteTaskId: string, message: string | undefined, fallback: string): GatewayTaskPollResult {
    return {
      remoteTaskId,
      status: 'failed',
      error: buildGatewayPollError({ modality, code: 'provider_error', message: message?.trim() || fallback }),
    };
  }

  async downloadOutput(ctx: GatewayCallContext, output: GatewayTaskOutput): Promise<ReadableStream<Uint8Array>> {
    if (output.inlineBytes) return bufferToStream(output.inlineBytes);
    if (!output.downloadUrl) throw new GatewayError('provider_error', 'TokenHub video output contains no downloadable source');
    const signal = ctx.signal ?? new AbortController().signal;
    const response = await retryRead(() => this.mediaStreamer(output.downloadUrl!, { method: 'GET', signal }), signal, 5);
    if (!response.ok || !response.body) {
      throw new GatewayError('provider_error', `TokenHub video download HTTP ${response.status}`, { status: response.status });
    }
    return response.body;
  }
}
