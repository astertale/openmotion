import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compatibleImageResolutions, generationOptions, validateGenerationOptions } from '../../shared/generation-options.ts';
import { imageFeatureCapable } from '../../shared/image-features.ts';
import { modelCapabilities } from '../../shared/model-capabilities.ts';
import {
  WAND_CUTOUT_TASKS_PATH,
  WAND_CUTOUT_VERSION,
  WAND_DEFAULT_PROFILE,
  WAND_MODEL_VERSION,
  buildWandModel,
  isWandTaskId,
  wandCutoutTaskId,
  wandSizeFor,
  wandTaskId,
} from '../../shared/wand-models.ts';
import { MockModelGateway } from '../../src/services/mock-model-adapter.ts';
import { OpenDesignModelGateway } from '../../src/services/opendesign-adapter.ts';
import { WandImageGateway } from '../../src/services/wand-adapter.ts';
import type { GatewayCallContext, GatewaySubmitInput } from '../../src/services/model-gateway.ts';

const ctx: GatewayCallContext = { workspaceId: '00000000-0000-4000-8000-000000000001' };
const submit: GatewaySubmitInput = {
  jobId: 'job-1', modality: 'image', mode: 'text-to-image', modelId: 'wand',
  prompt: 'A detailed painting of a butterfly', parameters: {}, inputs: [],
};

type Recorded = { url: string; init: RequestInit };
function harness(options: { key?: string; responses: (url: string, init: RequestInit) => unknown } = {
  responses: () => ({}),
}) {
  const calls: Recorded[] = [];
  const fetcher = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return new Response(JSON.stringify(options.responses(url, init)), { status: 200 });
  }) as typeof fetch;
  const gateway = new WandImageGateway({
    apiKey: options.key ?? 'test-tokenhub-key',
    fetcher,
    mediaStreamer: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('image-bytes'));
    },
  });
  return { gateway, calls, fetcher };
}

describe('WAND Image 1', () => {
  it('exposes the same aspect ratio and resolution profile as Mock Image 1, and no version choice', () => {
    const model = buildWandModel();
    assert.equal(model.modelId, 'wand');
    assert.equal(model.label, 'WAND Image 1');
    const fields = generationOptions(model)?.fields ?? [];
    assert.deepEqual(fields.map(field => field.key), ['aspect_ratio', 'resolution']);
    assert.deepEqual(fields[0].choices?.map(choice => choice.value), ['16:9', '1:1', '9:16']);
    assert.deepEqual(fields[1].choices?.map(choice => choice.value), ['1K', '2K']);
    assert.equal(fields[0].default, '16:9');
    assert.equal(fields[1].default, '1K');
    assert.deepEqual(compatibleImageResolutions(model, '16:9'), ['1K', '2K']);
    assert.deepEqual(compatibleImageResolutions(model, '1:1'), ['1K']);
    assert.deepEqual(compatibleImageResolutions(model, '9:16'), ['1K']);
    validateGenerationOptions(model, { aspect_ratio: '16:9', resolution: '2K' });
    assert.throws(() => validateGenerationOptions(model, { aspect_ratio: '1:1', resolution: '2K' }), /Resolution/);
    // The TokenHub model is fixed; it is not a selectable generation parameter.
    assert.ok(!fields.some(field => /version|format|compression|size/i.test(field.key)));
    // With a reference image the composer offers Mock Image 1's edit profile.
    const editFields = generationOptions(model, true)?.fields ?? [];
    assert.deepEqual(editFields.map(field => field.key), ['aspect_ratio', 'resolution']);
    assert.deepEqual(editFields[0].choices?.map(choice => choice.value), ['16:9', '1:1']);
    assert.deepEqual(editFields[1].choices?.map(choice => choice.value), ['1K']);
    assert.equal(model.supportsImageReference, true);
    assert.equal(model.maxInputImages, 4);
    // Every image scene resolves to this row: create, edit, relight and remove background.
    const capabilities = modelCapabilities(model).image;
    assert.equal(capabilities.edit, true);
    assert.equal(capabilities.transparentBackground, true);
    assert.ok(imageFeatureCapable('remove-background', model));
    assert.ok(imageFeatureCapable('relight', model));
  });

  it('routes a transparent-background request to the AI cutout tool and polls it there', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const calls: Recorded[] = [];
    const fetcher = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === 'https://tokenhub.tencentmaas.com/v1/wand/tool/image-cutout') {
        return new Response(JSON.stringify({ task_id: '1400000001-ProcessImageAsync-abc', status: 'queued' }));
      }
      if (url === `${'https://tokenhub.tencentmaas.com'}${WAND_CUTOUT_TASKS_PATH}/1400000001-ProcessImageAsync-abc`) {
        return new Response(JSON.stringify({ status: calls.filter(c => c.init.method === 'GET').length > 1 ? 'completed' : 'in_progress',
          output: { file_url: 'https://images.example.test/cutout' } }));
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;
    const mock = new MockModelGateway({ wand: { apiKey: 'test-tokenhub-key', fetcher } });
    const uploaded = await mock.uploadReference(ctx, { bytes: png, mimeType: 'image/png', idempotencyKey: 'job-3-upload-0' });
    const submitted = await mock.submitTask(ctx, {
      ...submit, parameters: { aspect_ratio: '16:9', resolution: '1K', background: 'transparent' },
      inputs: [{ remoteAssetId: uploaded.remoteAssetId }],
    });
    assert.equal(submitted.remoteTaskId, wandCutoutTaskId('1400000001-ProcessImageAsync-abc'));
    assert.ok(isWandTaskId(submitted.remoteTaskId));
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
      image_url: `data:image/png;base64,${png.toString('base64')}`, version: WAND_CUTOUT_VERSION,
    });
    assert.equal(calls[0].url, 'https://tokenhub.tencentmaas.com/v1/wand/tool/image-cutout');
    assert.equal((await mock.pollTask(ctx, { modality: 'image', remoteTaskId: submitted.remoteTaskId })).status, 'running');
    const done = await mock.pollTask(ctx, { modality: 'image', remoteTaskId: submitted.remoteTaskId });
    assert.equal(done.status, 'succeeded');
    assert.deepEqual(done.outputs, [{
      remoteAssetId: '1400000001-ProcessImageAsync-abc_out_0', downloadUrl: 'https://images.example.test/cutout', mimeType: 'image/png',
    }]);
    assert.ok(calls.slice(1).every(call => call.url.startsWith(`https://tokenhub.tencentmaas.com${WAND_CUTOUT_TASKS_PATH}/`)));
    // Generation requests never touch the cutout tool.
    const generation = harness({ responses: () => ({ task_id: 'task-1' }) });
    await generation.gateway.submitTask(ctx, { ...submit, parameters: { background: 'opaque' } });
    assert.ok(generation.calls.every(call => call.url.endsWith('/v1/wand/vega-images/generations')));
  });

  it('rejects background removal without a reference image', async () => {
    const { gateway, calls } = harness({ responses: () => ({ task_id: 'task-1' }) });
    await assert.rejects(
      () => gateway.submitTask(ctx, { ...submit, parameters: { background: 'transparent' } }),
      /needs one reference image/,
    );
    assert.equal(calls.length, 0);
  });

  it('sends reference uploads as data URLs in one TokenHub input', async () => {
    const bodies: Record<string, unknown>[] = [];
    const { fetcher } = harness({
      responses: (_url, init) => { bodies.push(JSON.parse(String(init.body))); return { task_id: 'task-1' }; },
    });
    const mock = new MockModelGateway({ wand: { apiKey: 'test-tokenhub-key', fetcher } });
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const jpeg = Buffer.from('ffd8ffdb00430006', 'hex');
    const first = await mock.uploadReference(ctx, { bytes: png, mimeType: 'image/png', idempotencyKey: 'job-1-upload-0' });
    const second = await mock.uploadReference(ctx, { bytes: jpeg, mimeType: 'image/jpeg', idempotencyKey: 'job-1-upload-1' });
    await mock.submitTask(ctx, {
      ...submit, inputs: [{ remoteAssetId: first.remoteAssetId }, { remoteAssetId: second.remoteAssetId, role: 'reference' }],
    });
    const body = bodies[0];
    assert.equal(body.size, '1536x864');
    assert.deepEqual(body.input, [{ content: [
      { type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` },
      { type: 'input_image', image_url: `data:image/jpeg;base64,${jpeg.toString('base64')}` },
    ] }]);
    // Reference uploads are kept until their own submission and do not leak into later ones.
    await mock.submitTask(ctx, submit);
    assert.equal('input' in bodies[1], false);
  });

  it('rejects reference formats TokenHub does not take and uploads it no longer holds', async () => {
    const { gateway, fetcher } = harness({ responses: () => ({ task_id: 'task-1' }) });
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
    await assert.rejects(
      () => gateway.submitTask(ctx, { ...submit, inputs: [{ remoteAssetId: 'missing' }] }),
      /is no longer available/,
    );
    gateway.rememberReference('webp', { bytes, mimeType: 'image/webp' });
    await assert.rejects(
      () => gateway.submitTask(ctx, { ...submit, inputs: [{ remoteAssetId: 'webp' }] }),
      /must be PNG or JPEG/,
    );
    // The live gateway keeps uploads under the AMR asset id it returns.
    const bodies: Record<string, unknown>[] = [];
    const anyFetch = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input);
      if (url === 'https://amr-api.open-design.ai/api/v1/media/uploads') {
        return new Response(JSON.stringify({ asset_id: 'od_asset_123', upload_url: 'https://storage.example.test/presigned/od_asset_123' }));
      }
      if (url === 'https://storage.example.test/presigned/od_asset_123') return new Response(null, { status: 200 });
      if (url === 'https://amr-api.open-design.ai/api/v1/media/uploads/od_asset_123/commit') {
        return new Response(JSON.stringify({ status: 'ready', asset_id: 'od_asset_123' }));
      }
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ task_id: 'task-1' }));
    }) as typeof fetch;
    const live = new OpenDesignModelGateway({
      apiUrl: 'https://amr-api.open-design.ai', linkUrl: 'https://amr-link.open-design.ai',
      internalToken: 'test-token', billingSyncEnabled: false,
      wand: { apiKey: 'test-tokenhub-key', fetcher: anyFetch }, fetcher: anyFetch,
    });
    const uploaded = await live.uploadReference(ctx, { bytes, mimeType: 'image/png', idempotencyKey: 'job-2-upload-0' });
    const remote = await live.submitTask(ctx, { ...submit, inputs: [{ remoteAssetId: uploaded.remoteAssetId }] });
    assert.equal(remote.remoteTaskId, wandTaskId('task-1'));
    assert.deepEqual(bodies[0].input, [{ content: [{ type: 'input_image', image_url: `data:image/png;base64,${bytes.toString('base64')}` }] }]);
  });

  it('maps every published profile to a TokenHub size and sends the fixed model', () => {
    assert.equal(WAND_MODEL_VERSION, 'wand-vega-image-1.5-pro');
    assert.deepEqual([
      wandSizeFor('16:9', '1K'), wandSizeFor('16:9', '2K'), wandSizeFor('1:1', '1K'), wandSizeFor('9:16', '1K'),
    ], ['1536x864', '2560x1440', '1024x1024', '864x1536']);
    assert.equal(wandSizeFor('4:3', '1K'), undefined);
    assert.equal(wandSizeFor('1:1'), undefined);
  });

  it('submits the selected profile as `size` with no TokenHub-specific settings', async () => {
    const { gateway, calls } = harness({ responses: () => ({ task_id: '251380669-VegaImage-abc', request_id: 'req-1' }) });
    const result = await gateway.submitTask(ctx, {
      ...submit, parameters: { aspect_ratio: '9:16', resolution: '1K' },
    });
    assert.deepEqual(result, { remoteTaskId: wandTaskId('251380669-VegaImage-abc') });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://tokenhub.tencentmaas.com/v1/wand/vega-images/generations');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(new Headers(calls[0].init.headers).get('Authorization'), 'Bearer test-tokenhub-key');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
      model: WAND_MODEL_VERSION, prompt: submit.prompt, size: '864x1536',
    });
  });

  it('falls back to the default profile and lets an explicit size through', async () => {
    const bodies: Record<string, unknown>[] = [];
    const { gateway } = harness({
      responses: (_url, init) => { bodies.push(JSON.parse(String(init.body))); return { task_id: 'task-1' }; },
    });
    await gateway.submitTask(ctx, submit);
    await gateway.submitTask(ctx, { ...submit, parameters: { aspect_ratio: '16:9' } });
    await gateway.submitTask(ctx, { ...submit, parameters: { size: '1024x1024' } });
    const defaultSize = wandSizeFor(WAND_DEFAULT_PROFILE.aspect_ratio, WAND_DEFAULT_PROFILE.resolution);
    assert.deepEqual(bodies.map(body => [body.model, body.size]), [
      [WAND_MODEL_VERSION, defaultSize], [WAND_MODEL_VERSION, defaultSize], [WAND_MODEL_VERSION, '1024x1024'],
    ]);
  });

  it('requires a TokenHub API key', async () => {
    const { gateway } = harness({ key: '', responses: () => ({ task_id: 'task-1' }) });
    await assert.rejects(() => gateway.submitTask(ctx, submit), /TOKENHUB_API_KEY is required/);
  });

  it('polls task status and maps completed outputs to signed download URLs', async () => {
    const states = ['queued', 'in_progress', 'completed'];
    let index = 0;
    const { gateway, calls } = harness({
      responses: () => states[index++] === 'completed'
        ? { status: 'completed', data: [{ url: 'https://images.example.test/result.png' }] }
        : { status: states[index - 1] },
    });
    const remoteTaskId = wandTaskId('task-1');
    assert.equal((await gateway.pollTask(ctx, { modality: 'image', remoteTaskId })).status, 'pending');
    assert.equal((await gateway.pollTask(ctx, { modality: 'image', remoteTaskId })).status, 'running');
    const completed = await gateway.pollTask(ctx, { modality: 'image', remoteTaskId });
    assert.equal(completed.status, 'succeeded');
    assert.deepEqual(completed.outputs, [{
      remoteAssetId: 'task-1_out_0', downloadUrl: 'https://images.example.test/result.png', mimeType: 'image/png',
    }]);
    assert.ok(calls.every(call => call.url === 'https://tokenhub.tencentmaas.com/v1/wand/vega-images/tasks/task-1'));
    const downloaded = await new Response(await gateway.downloadOutput(ctx, completed.outputs![0])).text();
    assert.equal(downloaded, 'image-bytes');
  });

  it('maps terminal WAND failures', async () => {
    for (const [status, expected] of [['failed', 'failed'], ['incomplete', 'failed'], ['cancelled', 'cancelled']] as const) {
      const { gateway } = harness({ responses: () => ({ status }) });
      const result = await gateway.pollTask(ctx, { modality: 'image', remoteTaskId: wandTaskId('task-1') });
      assert.equal(result.status, expected);
      assert.ok(result.error);
    }
  });

  it('takes the Mock Image 1 slot in the mock catalogue once a TokenHub key is configured', async () => {
    const offline = await new MockModelGateway({}).listMediaModels(ctx);
    assert.deepEqual(offline.filter(m => m.modality === 'image').map(m => m.label), ['Mock Image 1']);
    assert.deepEqual(offline.filter(m => m.modality === 'video').map(m => m.label), ['Mock Video 1']);

    const { calls, fetcher } = harness({ responses: () => ({ task_id: 'task-1' }) });
    const mock = new MockModelGateway({ wand: { apiKey: 'test-tokenhub-key', fetcher } });
    const models = await mock.listMediaModels(ctx);
    assert.deepEqual(models.filter(m => m.modality === 'image').map(m => m.label), ['WAND Image 1']);
    // The video slot becomes the real TokenHub route as well: one public "WAND Video 1" row.
    assert.deepEqual(models.filter(m => m.modality === 'video').map(m => m.label), ['WAND Video 1']);
    const model = models.find(entry => entry.modelId === 'wand');
    assert.ok(model);
    assert.deepEqual(model!.generationOptions?.fields.map(field => field.key), ['aspect_ratio', 'resolution']);
    // Voice cloning is additive: it has no offline fixture, so the live catalogue gains one audio row.
    assert.equal(models.filter(m => m.modality === 'audio').length, offline.filter(m => m.modality === 'audio').length + 1);
    assert.equal(models.length, offline.length + 1);

    const submitted = await mock.submitTask(ctx, { ...submit, parameters: { aspect_ratio: '1:1', resolution: '1K' } });
    assert.equal(submitted.remoteTaskId, wandTaskId('task-1'));
    assert.equal(calls.at(-1)?.url, 'https://tokenhub.tencentmaas.com/v1/wand/vega-images/generations');
    assert.deepEqual(JSON.parse(String(calls.at(-1)!.init.body)), { model: WAND_MODEL_VERSION, prompt: submit.prompt, size: '1024x1024' });
  });
});
