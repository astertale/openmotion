import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MockModelGateway } from '../../src/services/mock-model-adapter.ts';
import { TokenHubAudioGateway } from '../../src/services/tokenhub-audio-adapter.ts';
import { GatewayError, type GatewayCallContext, type GatewaySubmitInput } from '../../src/services/model-gateway.ts';
import {
  MINIMAX_MUSIC_MAX_PROMPT,
  MINIMAX_MUSIC_VERSION,
  MINIMAX_SPEECH_VERSION,
  MINIMAX_SPEECH_VOICES,
  MINIMAX_VOICE_CLONE_VERSION,
  VOICE_SAMPLE_MAX_BYTES,
  WAND_MUSIC_MODEL_ID,
  WAND_SPEECH_MODEL_ID,
  WAND_VOICE_CLONE_MODEL_ID,
} from '../../shared/tokenhub-audio-models.ts';
import { generationOptions } from '../../shared/generation-options.ts';
import { buildWandMusicModel, buildWandSpeechModel, buildWandVoiceCloneModel } from '../../shared/tokenhub-audio-models.ts';

type Call = { url: string; body: Record<string, unknown>; headers: Headers };

function recordingFetcher(responder: (call: Call) => unknown, status = 200) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const call: Call = { url: String(input), body, headers: new Headers(init.headers) };
    calls.push(call);
    return new Response(JSON.stringify(responder(call)), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetcher };
}

const ctx: GatewayCallContext = { workspaceId: 'ws-1', idempotencyKey: 'idem-1' };

function input(overrides: Partial<GatewaySubmitInput>): GatewaySubmitInput {
  return {
    jobId: 'job-1', modality: 'audio', mode: 'text-to-audio', modelId: WAND_MUSIC_MODEL_ID,
    prompt: 'warm piano, rain, reflective', parameters: {}, inputs: [], ...overrides,
  };
}

function gateway(fetcher: typeof fetch) {
  return new TokenHubAudioGateway({ apiUrl: 'https://tokenhub.example.test', apiKey: 'key-1', fetcher });
}

const okMusic = { data: { audio: 'https://cdn.example.test/song.mp3', status: 2 }, base_resp: { status_code: 0 }, trace_id: '4-WandAudio-1' };
const okSpeech = {
  data: { audio: 'https://cdn.example.test/speech.mp3', status: 2 },
  base_resp: { status_code: 0, status_msg: 'success' },
  status: 'completed',
  id: '1308104797-minimax_speech_2_8_hd-abc',
};

const okClone = {
  voice_id: 'MiniMax001-clone-1234',
  input_sensitive: false,
  demo_audio: 'https://cdn.example.test/demo.mp3',
  base_resp: { status_code: 0, status_msg: 'success' },
};

describe('MiniMax audio catalogue', () => {
  it('publishes music and speech in the audio tabs instead of the mock rows', async () => {
    const mock = new MockModelGateway({ wand: { apiKey: 'key-1', apiUrl: 'https://tokenhub.example.test' } });
    const audio = (await mock.listMediaModels(ctx)).filter(model => model.modality === 'audio');
    assert.deepEqual(audio.map(model => model.modelId), [WAND_SPEECH_MODEL_ID, WAND_MUSIC_MODEL_ID, WAND_VOICE_CLONE_MODEL_ID]);
    assert.deepEqual(audio.map(model => model.label), ['MiniMax Speech 2.8 HD', 'MiniMax Music 3.0', 'MiniMax Voice Clone']);
    assert.equal(audio[0].mode, 'text-to-speech');
    assert.equal(audio[1].mode, 'text-to-audio');
    assert.equal(audio[2].mode, 'text-to-speech');

    const offline = await new MockModelGateway().listMediaModels(ctx);
    assert.deepEqual(
      offline.filter(model => model.modality === 'audio').map(model => model.modelId),
      ['mock-speech-1', 'mock-music-1'],
    );
  });

  it('exposes the MiniMax voices, speed and music switches as generation options', () => {
    const speech = generationOptions(buildWandSpeechModel());
    assert.deepEqual(speech?.fields.map(field => field.key), ['voice', 'speed']);
    assert.equal(speech?.fields[0].kind, 'choice');
    assert.equal(speech?.fields[0].default, MINIMAX_SPEECH_VOICES[0].value);
    assert.equal(speech?.fields[0].allowCustom, true);

    const music = generationOptions(buildWandMusicModel());
    assert.deepEqual(music?.fields.map(field => field.key), ['instrumental', 'vocal_gender']);

    // Cloning has no voice/speed controls: the uploaded sample defines the voice.
    assert.equal(generationOptions(buildWandVoiceCloneModel()), undefined);
  });
});

describe('TokenHub audio submissions', () => {
  it('generates music synchronously with auto-written lyrics and returns the result on poll', async () => {
    const { calls, fetcher } = recordingFetcher(() => okMusic);
    const client = gateway(fetcher);
    const submitted = await client.submitTask(ctx, input({ parameters: { instrumental: false, vocal_gender: 'female' } }));
    assert.equal(submitted.remoteTaskId, 'wand-music:4-WandAudio-1');
    assert.equal(calls[0].url, 'https://tokenhub.example.test/v1/wand/minimax-music/generation');
    assert.equal(calls[0].body.model, MINIMAX_MUSIC_VERSION);
    assert.equal(calls[0].body.prompt, 'warm piano, rain, reflective');
    assert.equal(calls[0].body.lyrics_optimizer, true);
    assert.equal(calls[0].body.is_instrumental, undefined);
    assert.equal(calls[0].body.output_format, 'url');
    assert.equal(calls[0].body.vocal_gender, 'female');

    const polled = await client.pollTask(ctx, { modality: 'audio', remoteTaskId: submitted.remoteTaskId });
    assert.equal(polled.status, 'succeeded');
    assert.equal(polled.outputs?.[0].downloadUrl, 'https://cdn.example.test/song.mp3');
    assert.equal(polled.outputs?.[0].mimeType, 'audio/mpeg');
  });

  it('sends lyrics when supplied and skips the lyric writer for instrumentals', async () => {
    const lyrics = recordingFetcher(() => okMusic);
    await gateway(lyrics.fetcher).submitTask(ctx, input({ parameters: { lyrics: '[Verse]\nrain on the glass' } }));
    assert.equal(lyrics.calls[0].body.lyrics, '[Verse]\nrain on the glass');
    assert.equal(lyrics.calls[0].body.lyrics_optimizer, undefined);

    const instrumental = recordingFetcher(() => okMusic);
    await gateway(instrumental.fetcher).submitTask(ctx, input({ parameters: { instrumental: true } }));
    assert.equal(instrumental.calls[0].body.is_instrumental, true);
    assert.equal(instrumental.calls[0].body.lyrics_optimizer, undefined);
    assert.equal(instrumental.calls[0].body.lyrics, undefined);
  });

  it('requires a music prompt and clamps it to the documented length', async () => {
    const empty = recordingFetcher(() => okMusic);
    await assert.rejects(gateway(empty.fetcher).submitTask(ctx, input({ prompt: '  ' })), /Describe the music style/);
    assert.equal(empty.calls.length, 0);

    const long = recordingFetcher(() => okMusic);
    await gateway(long.fetcher).submitTask(ctx, input({ prompt: 'x'.repeat(MINIMAX_MUSIC_MAX_PROMPT + 50) }));
    assert.equal(String(long.calls[0].body.prompt).length, MINIMAX_MUSIC_MAX_PROMPT);
  });

  it('synthesizes speech with the selected voice and speed', async () => {
    const { calls, fetcher } = recordingFetcher(() => okSpeech);
    const client = gateway(fetcher);
    const submitted = await client.submitTask(ctx, input({
      mode: 'text-to-speech', modelId: WAND_SPEECH_MODEL_ID, prompt: '你好，世界',
      parameters: { voice: 'female-yujie', speed: 1.6 },
    }));
    assert.equal(calls[0].url, 'https://tokenhub.example.test/v1/wand/minimax-tts/sync_tts');
    assert.equal(calls[0].body.model, MINIMAX_SPEECH_VERSION);
    assert.deepEqual(calls[0].body.voice_setting, { voice_id: 'female-yujie', speed: 1.6 });
    assert.equal((calls[0].body.audio_setting as Record<string, unknown>).format, 'mp3');

    const polled = await client.pollTask(ctx, { modality: 'audio', remoteTaskId: submitted.remoteTaskId });
    assert.equal(polled.status, 'succeeded');
    assert.equal(polled.outputs?.[0].downloadUrl, 'https://cdn.example.test/speech.mp3');
  });

  it('falls back to the default voice and clamps out-of-range speed', async () => {
    const { calls, fetcher } = recordingFetcher(() => okSpeech);
    await gateway(fetcher).submitTask(ctx, input({
      mode: 'text-to-speech', modelId: WAND_SPEECH_MODEL_ID, parameters: { speed: 9 },
    }));
    assert.deepEqual(calls[0].body.voice_setting, { voice_id: MINIMAX_SPEECH_VOICES[0].value, speed: 2 });
    await assert.rejects(
      gateway(fetcher).submitTask(ctx, input({ mode: 'text-to-speech', modelId: WAND_SPEECH_MODEL_ID, prompt: ' ' })),
      /Write the script/,
    );
  });

  it('maps upstream rejections onto gateway errors', async () => {
    const params = recordingFetcher(() => ({ data: null, base_resp: { status_code: 2013, status_msg: 'invalid params, prompt is required' } }));
    await assert.rejects(
      gateway(params.fetcher).submitTask(ctx, input({ parameters: {} })),
      (error: unknown) => error instanceof GatewayError && error.code === 'invalid_request',
    );

    const billing = recordingFetcher(() => ({ error: { message: 'postpaid billing is not enabled' } }), 402);
    await assert.rejects(
      gateway(billing.fetcher).submitTask(ctx, input({})),
      (error: unknown) => error instanceof GatewayError && error.code === 'insufficient_balance' && error.status === 402,
    );

    const empty = recordingFetcher(() => ({ data: { audio: '' }, base_resp: { status_code: 0 } }));
    await assert.rejects(gateway(empty.fetcher).submitTask(ctx, input({})), /no downloadable result/);
  });

  it('fails terminally when the worker lost the cached synchronous result', async () => {
    const polled = await gateway(recordingFetcher(() => okSpeech).fetcher)
      .pollTask(ctx, { modality: 'audio', remoteTaskId: 'wand-speech:missing' });
    assert.equal(polled.status, 'failed');
    assert.equal(polled.error?.remoteTerminal, true);
    assert.match(polled.error?.message ?? '', /Generate again/);
  });
});

describe('TokenHub voice cloning', () => {
  const sample = { bytes: Buffer.from('fake-mp3-bytes'), mimeType: 'audio/mpeg' };
  const cloneInput = (overrides: Partial<GatewaySubmitInput> = {}) => input({
    mode: 'text-to-speech',
    modelId: WAND_VOICE_CLONE_MODEL_ID,
    prompt: 'This is my cloned voice.',
    parameters: { text_validation: 'hello from the sample' },
    source: sample,
    ...overrides,
  });

  it('embeds the sample as base64 and returns the voice id with the demo audio', async () => {
    const { calls, fetcher } = recordingFetcher(() => okClone);
    const client = gateway(fetcher);
    const submitted = await client.submitTask(ctx, cloneInput());
    assert.equal(submitted.remoteTaskId, 'wand-clone:job-1');
    assert.equal(calls[0].url, 'https://tokenhub.example.test/v1/wand/minimax-tts/sync_clone');
    assert.equal(calls[0].body.model, MINIMAX_VOICE_CLONE_VERSION);
    assert.equal(calls[0].body.audio_data, sample.bytes.toString('base64'));
    assert.equal(calls[0].body.tts_model, MINIMAX_SPEECH_VERSION);
    assert.equal(calls[0].body.text, 'This is my cloned voice.');
    assert.equal(calls[0].body.text_validation, 'hello from the sample');
    assert.equal(calls[0].body.output_format, 'url');

    const polled = await client.pollTask(ctx, { modality: 'audio', remoteTaskId: submitted.remoteTaskId });
    assert.equal(polled.status, 'succeeded');
    assert.equal(polled.outputs?.[0].downloadUrl, 'https://cdn.example.test/demo.mp3');
    assert.equal(polled.metadata?.voiceId, 'MiniMax001-clone-1234');
    assert.equal(polled.metadata?.ttsModel, MINIMAX_SPEECH_VERSION);
  });

  it('falls back to the transcript as the demo text and omits an empty validation string', async () => {
    const { calls, fetcher } = recordingFetcher(() => okClone);
    await gateway(fetcher).submitTask(ctx, cloneInput({ prompt: '', parameters: { text_validation: 'spoken words' } }));
    assert.equal(calls[0].body.text, 'spoken words');
    assert.equal(calls[0].body.text_validation, 'spoken words');

    const bare = recordingFetcher(() => okClone);
    await gateway(bare.fetcher).submitTask(ctx, cloneInput({ parameters: {} }));
    assert.equal(bare.calls[0].body.text_validation, undefined);
  });

  it('rejects missing, oversized or non-audio samples before calling upstream', async () => {
    const none = recordingFetcher(() => okClone);
    await assert.rejects(gateway(none.fetcher).submitTask(ctx, cloneInput({ source: undefined })), /Upload a 10–30 second voice sample/);
    assert.equal(none.calls.length, 0);

    const huge = recordingFetcher(() => okClone);
    await assert.rejects(
      gateway(huge.fetcher).submitTask(ctx, cloneInput({ source: { bytes: Buffer.alloc(VOICE_SAMPLE_MAX_BYTES + 1), mimeType: 'audio/mpeg' } })),
      /20 MB limit/,
    );
    assert.equal(huge.calls.length, 0);

    const wrongType = recordingFetcher(() => okClone);
    await assert.rejects(
      gateway(wrongType.fetcher).submitTask(ctx, cloneInput({ source: { bytes: sample.bytes, mimeType: 'video/mp4' } })),
      /MP3, M4A or WAV/,
    );
    assert.equal(wrongType.calls.length, 0);
  });

  it('requires a preview line and maps moderation/voice id failures onto gateway errors', async () => {
    const noText = recordingFetcher(() => okClone);
    await assert.rejects(
      gateway(noText.fetcher).submitTask(ctx, cloneInput({ prompt: ' ', parameters: {} })),
      /words spoken in the sample/,
    );
    assert.equal(noText.calls.length, 0);

    const sensitive = recordingFetcher(() => ({ ...okClone, input_sensitive: true }));
    await assert.rejects(
      gateway(sensitive.fetcher).submitTask(ctx, cloneInput()),
      (error: unknown) => error instanceof GatewayError && error.code === 'invalid_request',
    );

    const noVoice = recordingFetcher(() => ({ ...okClone, voice_id: '' }));
    await assert.rejects(
      gateway(noVoice.fetcher).submitTask(ctx, cloneInput()),
      (error: unknown) => error instanceof GatewayError && error.code === 'provider_error',
    );
  });

  it('reports a clone result the worker no longer holds as terminal', async () => {
    const polled = await gateway(recordingFetcher(() => okClone).fetcher)
      .pollTask(ctx, { modality: 'audio', remoteTaskId: 'wand-clone:missing' });
    assert.equal(polled.status, 'failed');
    assert.equal(polled.error?.remoteTerminal, true);
  });
});
