import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MockModelGateway } from '../../src/services/mock-model-adapter.ts';
import { TokenHubVideoGateway } from '../../src/services/tokenhub-video-adapter.ts';
import { resolveMediaAddresses } from '../../gateway/network.ts';
import type { GatewayCallContext, GatewaySubmitInput } from '../../src/services/model-gateway.ts';
import {
  KLING_MAX_PROMPT,
  KLING_OMNI_MODEL_ID,
  KLING_SHOT_WORD_LIMIT,
  MINIMAX_H3_MAX_PROMPT,
  MINIMAX_H3_MODEL_ID,
  VIDEO_ROUTE_PARAM,
  WAND_VIDEO_MODEL_ID,
  buildKlingOmniModel,
  buildMinimaxH3Model,
  buildWandVideoModel,
  klingShotPrompt,
} from '../../shared/tokenhub-video-models.ts';
import {
  videoFeatureCapable,
  videoFeatureChoiceParameters,
  videoFeaturePrompt,
  videoFeaturePromptPrefix,
  videoPromptLimit,
} from '../../shared/video-features.ts';

type RecordedCall = { url: string; method: string; body: Record<string, unknown> | undefined; headers: Headers };

function recordingFetcher(responder: (call: RecordedCall) => unknown, status = 200) {
  const calls: RecordedCall[] = [];
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call: RecordedCall = {
      url: String(input),
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined,
      headers: new Headers(init.headers),
    };
    calls.push(call);
    return new Response(JSON.stringify(responder(call)), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, fetcher };
}

const ctx: GatewayCallContext = { workspaceId: 'ws-1', idempotencyKey: 'idem-1' };

function submitInput(overrides: Partial<GatewaySubmitInput>): GatewaySubmitInput {
  return {
    jobId: 'job-1',
    modality: 'video',
    mode: 'text-to-video',
    modelId: WAND_VIDEO_MODEL_ID,
    prompt: 'a cat walks through the rain',
    parameters: {},
    inputs: [],
    ...overrides,
  };
}

function gateway(fetcher: typeof fetch) {
  return new TokenHubVideoGateway({ apiUrl: 'https://tokenhub.example.test', apiKey: 'key-1', fetcher });
}

describe('WAND Video 1 catalogue', () => {
  it('replaces Mock Video 1 with one public model while the upstream routes stay internal', async () => {
    const withKey = new MockModelGateway({ wand: { apiKey: 'key-1', apiUrl: 'https://tokenhub.example.test' } });
    const video = (await withKey.listMediaModels(ctx)).filter(model => model.modality === 'video');
    assert.deepEqual(video.map(model => model.modelId), [WAND_VIDEO_MODEL_ID]);
    assert.equal(video[0].label, 'WAND Video 1');
    assert.deepEqual(video[0].generationOptions?.fields.find(field => field.key === 'resolution')?.choices?.map(choice => choice.value), ['768P', '1080P', '2K', '4K']);
    assert.deepEqual(video[0].generationOptions?.fields.map(field => field.key), ['ratio', 'resolution', 'duration']);

    const offline = new MockModelGateway();
    assert.deepEqual(
      (await offline.listMediaModels(ctx)).filter(model => model.modality === 'video').map(model => model.modelId),
      ['mock-video-1'],
    );
  });

  it('keeps the upstream models out of the picker but routable', () => {
    assert.equal(buildMinimaxH3Model().label, 'MiniMax H3');
    assert.equal(buildKlingOmniModel().label, 'Kling v3 Omni');
  });

  it('offers WAND Video 1 in every video tab', () => {
    const wand = buildWandVideoModel();
    assert.equal(videoFeatureCapable('camera-control', wand), true);
    assert.equal(videoFeatureCapable('multi-shot', wand), true);
  });
});

describe('WAND Video 1 route choices', () => {
  it('sends the camera-control route, a clean prompt and the H3 prompt ceiling', () => {
    const wand = buildWandVideoModel();
    const choices = { movement: 'pan', pace: 'dynamic' };
    assert.deepEqual(videoFeatureChoiceParameters('camera-control', choices, wand), { [VIDEO_ROUTE_PARAM]: 'camera-control' });
    assert.match(videoFeaturePrompt('camera-control', 'a cat', choices, wand), /^Camera direction: /);
    assert.equal(videoPromptLimit(wand, 'camera-control'), MINIMAX_H3_MAX_PROMPT);
  });

  it('sends the multi-shot route with shot choices and keeps the user text clean', () => {
    const wand = buildWandVideoModel();
    const choices = { shots: '4', style: 'cut' };
    assert.deepEqual(videoFeatureChoiceParameters('multi-shot', choices, wand), {
      [VIDEO_ROUTE_PARAM]: 'multi-shot',
      multi_shot_count: 4,
      multi_shot_style: 'cut',
    });
    assert.equal(videoFeaturePrompt('multi-shot', 'a kite in the wind', choices, wand), 'a kite in the wind');
    assert.equal(videoFeaturePromptPrefix('multi-shot', choices, wand), '');
    assert.equal(videoPromptLimit(wand, 'multi-shot'), KLING_MAX_PROMPT);
    // Other models keep the shared prompt prefix and no route parameters.
    assert.match(videoFeaturePrompt('multi-shot', 'x', choices, buildMinimaxH3Model()), /^Multi-shot direction:/);
    assert.deepEqual(videoFeatureChoiceParameters('multi-shot', choices, buildMinimaxH3Model()), {});
    assert.equal(videoPromptLimit(buildMinimaxH3Model(), 'multi-shot'), undefined);
  });
});

describe('Kling multi-shot prompt', () => {
  it('turns shot count and progression into per-shot seconds that add up to the clip duration', () => {
    const prompt = klingShotPrompt('A cat crosses the yard. A dog follows. They stop at the fence.', 3, 'narrative', 10);
    const segments = [...prompt.matchAll(/shot (\d+), (\d+), ([^;]*);/g)];
    assert.equal(segments.length, 3);
    assert.deepEqual(segments.map(segment => Number(segment[1])), [1, 2, 3]);
    assert.equal(segments.reduce((total, segment) => total + Number(segment[2]), 0), 10);
    assert.match(prompt, /establishing wide shot/);
    assert.ok(prompt.length <= KLING_MAX_PROMPT);
    for (const segment of segments) assert.ok(segment[3].length <= KLING_SHOT_WORD_LIMIT);
  });
});

describe('Generated media download DNS', () => {
  const fakeIp = [{ address: '169.254.0.47', family: 4 }];
  const publicIp = [{ address: '27.155.119.140', family: 4 }];

  function resolver(answers: typeof fakeIp, dohAnswers: typeof publicIp = publicIp) {
    const calls = { doh: 0 };
    return {
      calls,
      dependencies: {
        lookup: async () => answers,
        publicDns: async () => { calls.doh += 1; return dohAnswers; },
      },
    };
  }

  it('rejects Fake-IP answers unless the operator opts in', async () => {
    const { calls, dependencies } = resolver(fakeIp);
    await assert.rejects(
      resolveMediaAddresses('out.cos.example.test', {}, dependencies),
      /non-public address/,
    );
    assert.equal(calls.doh, 0);
  });

  it('re-resolves over public DoH and pins the recovered public address', async () => {
    const { calls, dependencies } = resolver(fakeIp);
    assert.deepEqual(
      await resolveMediaAddresses('out.cos.example.test', { allowFakeIpFallback: true }, dependencies),
      publicIp,
    );
    assert.equal(calls.doh, 1);
  });

  it('keeps mixed, private and unresolvable answers blocked even with the opt-in', async () => {
    const mixed = resolver([{ address: '169.254.0.47', family: 4 }, { address: '27.155.119.140', family: 4 }]);
    await assert.rejects(
      resolveMediaAddresses('out.cos.example.test', { allowFakeIpFallback: true }, mixed.dependencies),
      /non-public address/,
    );
    assert.equal(mixed.calls.doh, 0);

    const metadata = resolver(fakeIp, [{ address: '169.254.169.254', family: 4 }]);
    await assert.rejects(
      resolveMediaAddresses('out.cos.example.test', { allowFakeIpFallback: true }, metadata.dependencies),
      /non-public address/,
    );

    const unreachable = {
      lookup: async () => fakeIp,
      publicDns: async (): Promise<typeof publicIp> => { throw new Error('Public DNS lookup failed'); },
    };
    await assert.rejects(
      resolveMediaAddresses('out.cos.example.test', { allowFakeIpFallback: true }, unreachable),
      /non-public address/,
    );
  });

  it('accepts public answers without touching DoH', async () => {
    const { calls, dependencies } = resolver(publicIp);
    assert.deepEqual(
      await resolveMediaAddresses('out.cos.example.test', { allowFakeIpFallback: true }, dependencies),
      publicIp,
    );
    assert.equal(calls.doh, 0);
  });
});

describe('TokenHub video submissions', () => {
  it('routes a plain Create video request to WAND-Vega-Video and reads content.video_url', async () => {
    const { calls, fetcher } = recordingFetcher(call => (call.method === 'POST'
      ? { id: '1300000000-video-abc', status: 'queued' }
      : { id: '1300000000-video-abc', status: 'succeeded', content: { video_url: 'https://cdn.example.test/out.mp4' } }));
    const client = gateway(fetcher);

    const submitted = await client.submitTask(ctx, submitInput({
      parameters: { resolution: '1080P', ratio: '16:9', duration: 10 },
    }));
    assert.equal(submitted.remoteTaskId, 'wand-video:1300000000-video-abc');
    const body = calls[0].body!;
    assert.equal(calls[0].url, 'https://tokenhub.example.test/v1/wand/vega-videos/tasks');
    assert.equal(body.model, 'wand-vega-video-1.0-lite');
    assert.equal(body.duration, 10);
    assert.equal(body.resolution, '1080P');
    assert.equal(body.ratio, '16:9');
    assert.deepEqual(body.content, [{ type: 'text', text: 'a cat walks through the rain' }]);

    const polled = await client.pollTask(ctx, { modality: 'video', remoteTaskId: submitted.remoteTaskId });
    assert.equal(polled.status, 'succeeded');
    assert.equal(polled.outputs?.[0].downloadUrl, 'https://cdn.example.test/out.mp4');
    assert.equal(polled.outputs?.[0].mimeType, 'video/mp4');
  });

  it('routes camera control to MiniMax H3 and maps WAND tiers onto H3', async () => {
    const { calls, fetcher } = recordingFetcher(() => ({ task_id: '4-WandVideo-abc' }));
    const client = gateway(fetcher);
    client.rememberReference('ref-2', { bytes: Buffer.from('jpeg'), mimeType: 'image/jpeg' });

    const submitted = await client.submitTask(ctx, submitInput({
      parameters: { [VIDEO_ROUTE_PARAM]: 'camera-control', resolution: '1080P', ratio: 'adaptive', duration: 8 },
      inputs: [{ remoteAssetId: 'ref-2', role: 'first_frame' }],
    }));
    assert.equal(submitted.remoteTaskId, 'minimax-h3:4-WandVideo-abc');
    assert.equal(calls[0].url, 'https://tokenhub.example.test/v1/wand/minimax-video-v2/generation');
    const body = calls[0].body!;
    assert.equal(body.model, 'minimax-video-h3');
    assert.equal(body.duration, 8);
    assert.equal(body.resolution, '768P');
    assert.equal(body.ratio, undefined);
    assert.deepEqual(body.content, [
      { type: 'text', text: 'a cat walks through the rain' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + Buffer.from('jpeg').toString('base64') }, role: 'first_frame' },
    ]);

    const text = recordingFetcher(() => ({ task_id: '4-WandVideo-def' }));
    await gateway(text.fetcher).submitTask(ctx, submitInput({
      parameters: { [VIDEO_ROUTE_PARAM]: 'camera-control', resolution: '2K', ratio: 'adaptive', duration: 99 },
    }));
    const textBody = text.calls[0].body!;
    assert.equal(textBody.ratio, '16:9');
    assert.equal(textBody.resolution, '2K');
    assert.equal(textBody.duration, 15);
  });

  it('routes multi-shot to Kling v3 Omni, builds the shot template and maps the tiers', async () => {
    const { calls, fetcher } = recordingFetcher(call => (call.method === 'POST'
      ? { code: 0, data: { id: 'task_kling_1', status: 'submitted' } }
      : { code: 0, data: [{ id: 'task_kling_1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://cdn.example.test/kling.mp4' }] }] }));
    const client = gateway(fetcher);

    const submitted = await client.submitTask(ctx, submitInput({
      prompt: 'A kite lifts off. It spins over the dunes.',
      parameters: {
        [VIDEO_ROUTE_PARAM]: 'multi-shot',
        resolution: '4K', ratio: '4:3', duration: 10, multi_shot_count: 3, multi_shot_style: 'match',
      },
    }));
    assert.equal(submitted.remoteTaskId, 'kling:task_kling_1');
    assert.equal(calls[0].url, 'https://tokenhub.example.test/v1/wand/kling/omni-video');
    const body = calls[0].body!;
    assert.equal(body.model, 'kling-video-v3-omni');
    const contents = body.contents as { type: string; text?: string }[];
    assert.equal(contents[0].type, 'prompt');
    assert.match(contents[0].text!, /^shot 1, \d+, .*; shot 2, \d+, .*; shot 3, \d+, .*;$/);
    assert.deepEqual(body.settings, { resolution: '4k', duration: 10, multi_shot: true, aspect_ratio: '16:9' });

    const polled = await client.pollTask(ctx, { modality: 'video', remoteTaskId: submitted.remoteTaskId });
    assert.equal(polled.status, 'succeeded');
    assert.equal(polled.outputs?.[0].downloadUrl, 'https://cdn.example.test/kling.mp4');
  });

  it('maps the H3 V2 poll payload and failure message', async () => {
    const succeeded = recordingFetcher(() => ({
      task: { id: '4-WandVideo-abc', status: 'succeeded', content: { url: 'https://cdn.example.test/h3.mp4' } },
    }));
    const ok = await gateway(succeeded.fetcher).pollTask(ctx, { modality: 'video', remoteTaskId: 'minimax-h3:4-WandVideo-abc' });
    assert.equal(ok.status, 'succeeded');
    assert.equal(ok.outputs?.[0].downloadUrl, 'https://cdn.example.test/h3.mp4');

    const failed = recordingFetcher(() => ({
      task: { id: '4-WandVideo-abc', status: 'failed', error: { code: '1201', message: 'prompt rejected' } },
    }));
    const bad = await gateway(failed.fetcher).pollTask(ctx, { modality: 'video', remoteTaskId: 'minimax-h3:4-WandVideo-abc' });
    assert.equal(bad.status, 'failed');
    assert.equal(bad.error?.message, 'prompt rejected');
  });

  it('still accepts direct upstream model ids', async () => {
    const { calls, fetcher } = recordingFetcher(() => ({ task_id: '4-WandVideo-abc' }));
    await gateway(fetcher).submitTask(ctx, submitInput({ modelId: MINIMAX_H3_MODEL_ID }));
    assert.equal(calls[0].body?.model, 'minimax-video-h3');

    const kling = recordingFetcher(() => ({ code: 0, data: { id: 'task_1' } }));
    await gateway(kling.fetcher).submitTask(ctx, submitInput({ modelId: KLING_OMNI_MODEL_ID }));
    assert.equal(kling.calls[0].body?.model, 'kling-video-v3-omni');
  });

  it('rejects first frames over the size or format limits', async () => {
    const { fetcher } = recordingFetcher(() => ({}));
    const client = gateway(fetcher);
    client.rememberReference('big', { bytes: Buffer.alloc(20 * 1024 * 1024 + 1), mimeType: 'image/png' });
    await assert.rejects(
      client.submitTask(ctx, submitInput({ inputs: [{ remoteAssetId: 'big' }] })),
      /20 MB/,
    );
    client.rememberReference('gif', { bytes: Buffer.from('gif'), mimeType: 'image/gif' });
    await assert.rejects(
      client.submitTask(ctx, submitInput({ inputs: [{ remoteAssetId: 'gif' }] })),
      /PNG, JPEG or WebP/,
    );
  });
});
