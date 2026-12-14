import {
  ProviderError,
  publicProviderFetch,
  readCappedText,
  streamMedia,
  type Fetcher,
} from '../../gateway/network.ts';
import {
  MINIMAX_DEFAULT_VOICE,
  MINIMAX_MUSIC_MAX_LYRICS,
  MINIMAX_MUSIC_MAX_PROMPT,
  MINIMAX_MUSIC_PATH,
  MINIMAX_MUSIC_VERSION,
  MINIMAX_SPEECH_MAX_TEXT,
  MINIMAX_SPEECH_PATH,
  MINIMAX_SPEECH_SPEED,
  MINIMAX_SPEECH_VERSION,
  MINIMAX_VOICE_CLONE_PATH,
  MINIMAX_VOICE_CLONE_VERSION,
  TOKENHUB_AUDIO_API_URL,
  VOICE_CLONE_PREVIEW_MAX,
  VOICE_SAMPLE_MAX_BYTES,
  VOICE_SAMPLE_MIME_TYPES,
  VOICE_SAMPLE_TEXT_MAX,
  isTokenhubAudioTaskId,
  tokenhubAudioRoute,
  tokenhubAudioTaskId,
} from '../../shared/tokenhub-audio-models.ts';
import {
  GatewayError,
  type GatewayCallContext,
  type GatewaySubmitInput,
  type GatewayTaskPollResult,
} from './model-gateway.ts';

const MAX_JSON_BYTES = 16 * 1024 * 1024;
/** Music is synchronous and routinely takes over a minute; the default 60 s idle timeout aborts it. */
const AUDIO_GENERATION_TIMEOUT_MS = 300_000;
/** Generated result URLs are temporary; keep only the most recent ones in this worker. */
const MAX_REMEMBERED_RESULTS = 32;

export interface TokenHubAudioGatewayOptions {
  /** TokenHub API origin; defaults to https://tokenhub.tencentmaas.com. */
  apiUrl?: string;
  /** API key from the TokenHub console, sent as `Authorization: Bearer`. */
  apiKey?: string;
  /** Custom transport (tests or self-hosted gateway); public HTTPS default is DNS-pinned. */
  fetcher?: Fetcher;
  /** Custom credential-free streaming transport for signed result URLs. */
  mediaStreamer?: (url: string, init: RequestInit) => Promise<Response>;
  /** Re-resolve result hosts over public DoH when the local proxy answers with Fake-IP. */
  allowFakeIpFallback?: boolean;
}

function clampSpeed(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return MINIMAX_SPEECH_SPEED.default;
  return Math.min(MINIMAX_SPEECH_SPEED.max, Math.max(MINIMAX_SPEECH_SPEED.min, Number(numeric.toFixed(2))));
}

function trimmed(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function upstreamMessage(error: unknown, base: unknown): string {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const baseRecord = base && typeof base === 'object' ? (base as Record<string, unknown>) : {};
  const message = typeof record.message === 'string' ? record.message : typeof baseRecord.status_msg === 'string' ? baseRecord.status_msg : '';
  return message.trim().slice(0, 300);
}

/**
 * Music and speech behind their Studio models. Both TokenHub APIs are synchronous, so the paid
 * call runs once inside `submitTask` and the returned URL is held for the worker's next poll.
 * A lost cache entry is reported as a terminal failure instead of silently paying again.
 */
export class TokenHubAudioGateway {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly fetcher: Fetcher;
  readonly mediaStreamer: (url: string, init: RequestInit) => Promise<Response>;
  private readonly results = new Map<string, { downloadUrl: string; mimeType: string; metadata: Record<string, unknown> }>();

  constructor(options: TokenHubAudioGatewayOptions = {}) {
    this.apiUrl = (options.apiUrl ?? TOKENHUB_AUDIO_API_URL).replace(/\/$/, '');
    this.apiKey = options.apiKey ?? '';
    this.fetcher = options.fetcher ?? (this.apiUrl.startsWith('https://')
      ? (input, init) => publicProviderFetch(input, init ?? {}, AUDIO_GENERATION_TIMEOUT_MS, MAX_JSON_BYTES)
      : fetch);
    this.mediaStreamer = options.mediaStreamer ?? (options.fetcher
      ? (url, init) => options.fetcher!(url, { ...init, redirect: 'follow' })
      : (url, init) => streamMedia(url, init, 0, options.allowFakeIpFallback ?? false));
  }

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  private remember(remoteTaskId: string, result: { downloadUrl: string; mimeType: string; metadata: Record<string, unknown> }): void {
    if (this.results.size >= MAX_REMEMBERED_RESULTS) {
      const oldest = this.results.keys().next();
      if (!oldest.done) this.results.delete(oldest.value);
    }
    this.results.set(remoteTaskId, result);
  }

  private async post(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const response = await this.fetcher(`${this.apiUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
    const text = await readCappedText(response, MAX_JSON_BYTES);
    let payload: Record<string, unknown> = {};
    try { payload = text ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch {
      throw new GatewayError('provider_error', 'TokenHub audio returned invalid JSON');
    }
    const message = upstreamMessage(payload.error, payload.base_resp);
    const baseStatus = (payload.base_resp as Record<string, unknown> | undefined)?.status_code;
    const rejected = !response.ok || (typeof baseStatus === 'number' && baseStatus !== 0);
    if (!rejected) return payload;
    if (response.status === 401) {
      throw new GatewayError('unauthorized', 'TokenHub rejected the API key', { status: 401 });
    }
    if (response.status === 402) {
      throw new GatewayError(
        'insufficient_balance',
        'TokenHub postpaid billing is not enabled for this audio model. Enable it in the TokenHub console.',
        { status: 402 },
      );
    }
    if (response.status === 400 || baseStatus === 2013) {
      throw new GatewayError('invalid_request', message || 'TokenHub rejected the audio parameters', { status: 400 });
    }
    throw new GatewayError('provider_error', message || `TokenHub audio HTTP ${response.status}`, {
      status: response.status >= 400 ? response.status : 502,
    });
  }

  /** Builds the upstream body for the music route; mode follows the prompt/lyrics combination. */
  private musicBody(input: GatewaySubmitInput): Record<string, unknown> {
    const prompt = trimmed(input.prompt, MINIMAX_MUSIC_MAX_PROMPT);
    const lyrics = trimmed(input.parameters.lyrics, MINIMAX_MUSIC_MAX_LYRICS);
    const instrumental = input.parameters.is_instrumental === true || input.parameters.instrumental === true;
    if (!prompt) {
      throw new GatewayError('invalid_request', 'Describe the music style or mood before generating', { status: 400 });
    }
    const body: Record<string, unknown> = {
      model: MINIMAX_MUSIC_VERSION,
      prompt,
      output_format: 'url',
      audio_setting: { format: 'mp3', sample_rate: 44_100, bitrate: 256_000 },
    };
    if (instrumental) body.is_instrumental = true;
    else if (lyrics) body.lyrics = lyrics;
    else body.lyrics_optimizer = true;
    const gender = input.parameters.vocal_gender;
    if (gender === 'male' || gender === 'female') body.vocal_gender = gender;
    return body;
  }

  private speechBody(input: GatewaySubmitInput): Record<string, unknown> {
    const text = trimmed(input.prompt, MINIMAX_SPEECH_MAX_TEXT);
    if (!text) throw new GatewayError('invalid_request', 'Write the script before generating speech', { status: 400 });
    const voice = trimmed(input.parameters.voice, 256) || MINIMAX_DEFAULT_VOICE;
    return {
      model: MINIMAX_SPEECH_VERSION,
      text,
      voice_setting: { voice_id: voice, speed: clampSpeed(input.parameters.speed) },
      audio_setting: { format: 'mp3', sample_rate: 32_000, bitrate: 128_000, channel: 1 },
      output_format: 'url',
    };
  }

  private cloneBody(input: GatewaySubmitInput): Record<string, unknown> {
    const source = input.source;
    if (!source || !source.bytes.byteLength) {
      throw new GatewayError('invalid_request', 'Upload a 10–30 second voice sample first', { status: 400 });
    }
    if (source.bytes.byteLength > VOICE_SAMPLE_MAX_BYTES) {
      throw new GatewayError('invalid_request', 'The voice sample exceeds the 20 MB limit', { status: 400 });
    }
    const mime = source.mimeType.trim().toLowerCase();
    if (!(VOICE_SAMPLE_MIME_TYPES as readonly string[]).includes(mime)) {
      throw new GatewayError('invalid_request', 'The voice sample must be MP3, M4A or WAV', { status: 400 });
    }
    const preview = trimmed(input.prompt, VOICE_CLONE_PREVIEW_MAX) || trimmed(input.parameters.text_validation, VOICE_CLONE_PREVIEW_MAX);
    if (!preview) {
      throw new GatewayError('invalid_request', 'Type the words spoken in the sample to create the demo', { status: 400 });
    }
    const validation = trimmed(input.parameters.text_validation, VOICE_SAMPLE_TEXT_MAX);
    return {
      model: MINIMAX_VOICE_CLONE_VERSION,
      audio_data: source.bytes.toString('base64'),
      tts_model: MINIMAX_SPEECH_VERSION,
      text: preview,
      ...(validation ? { text_validation: validation } : {}),
      output_format: 'url',
    };
  }

  async submitTask(ctx: GatewayCallContext, input: GatewaySubmitInput): Promise<{ remoteTaskId: string }> {
    if (!this.configured) {
      throw new GatewayError('unauthorized', 'TokenHub API key is not configured for audio generation.', { status: 500 });
    }
    const route = tokenhubAudioRoute(input.modelId);
    if (!route) throw new GatewayError('invalid_request', `Unsupported TokenHub audio model: ${input.modelId}`, { status: 400 });
    const path = route === 'music' ? MINIMAX_MUSIC_PATH : route === 'speech' ? MINIMAX_SPEECH_PATH : MINIMAX_VOICE_CLONE_PATH;
    const body = route === 'music' ? this.musicBody(input) : route === 'speech' ? this.speechBody(input) : this.cloneBody(input);
    const payload = await this.post(path, body, ctx.signal);
    if (route === 'clone' && payload.input_sensitive === true) {
      throw new GatewayError('invalid_request', 'The voice sample was rejected by content moderation', { status: 400 });
    }
    const data = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : {};
    const downloadUrl = route === 'clone'
      ? (typeof data.demo_audio === 'string' ? data.demo_audio : typeof payload.demo_audio === 'string' ? payload.demo_audio : '')
      : (typeof data.audio === 'string' ? data.audio : '');
    if (!/^https:\/\//.test(downloadUrl)) {
      throw new GatewayError('provider_error', 'TokenHub audio returned no downloadable result');
    }
    const voiceId = typeof payload.voice_id === 'string' ? payload.voice_id : typeof data.voice_id === 'string' ? data.voice_id : '';
    if (route === 'clone' && !voiceId) {
      throw new GatewayError('provider_error', 'TokenHub voice cloning returned no voice id');
    }
    const upstreamId =
      (typeof payload.id === 'string' && payload.id) ||
      (typeof payload.trace_id === 'string' && payload.trace_id) ||
      (typeof payload.request_id === 'string' && payload.request_id) ||
      input.jobId;
    const remoteTaskId = tokenhubAudioTaskId(route, upstreamId);
    this.remember(remoteTaskId, {
      downloadUrl,
      mimeType: 'audio/mpeg',
      metadata: route === 'clone' ? { voiceId, ttsModel: MINIMAX_SPEECH_VERSION } : {},
    });
    return { remoteTaskId };
  }

  async pollTask(_ctx: GatewayCallContext, input: { modality: 'image' | 'video' | 'audio'; remoteTaskId: string }): Promise<GatewayTaskPollResult> {
    if (!isTokenhubAudioTaskId(input.remoteTaskId)) {
      throw new ProviderError(`Unknown TokenHub audio task: ${input.remoteTaskId}`, 404);
    }
    const result = this.results.get(input.remoteTaskId);
    if (!result) {
      return {
        remoteTaskId: input.remoteTaskId,
        status: 'failed',
        error: {
          code: 'provider_error',
          message: 'The TokenHub audio result is no longer held by this worker. Generate again to create a new request.',
          retryable: false,
          remoteTerminal: true,
        },
      };
    }
    return {
      remoteTaskId: input.remoteTaskId,
      status: 'succeeded',
      outputs: [{ downloadUrl: result.downloadUrl, mimeType: result.mimeType }],
      metadata: { audioFormat: 'mp3', ...result.metadata },
    };
  }
}
