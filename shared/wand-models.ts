import type { Model } from './gateway.ts';

/**
 * "WAND Image 1" — the single image model shown in Studio. Behind it TokenHub serves two fixed
 * routes that are chosen by the request, never by a Studio setting:
 *   - image generation with `wand-vega-image-1.5-pro` (WAND 生图调用指南, product/1823);
 *   - the AI cutout tool (AI 抠图调用指南) when the scene asks for a transparent background.
 * The composer exposes the same aspect ratio / resolution profile as the other image models.
 */
export const WAND_MODEL_FAMILY_ID = 'wand';
export const WAND_MODEL_LABEL = 'WAND Image 1';
export const WAND_MODEL_VERSION = 'wand-vega-image-1.5-pro';

export const WAND_API_URL = 'https://tokenhub.tencentmaas.com';
export const WAND_GENERATIONS_PATH = '/v1/wand/vega-images/generations';
export const WAND_TASKS_PATH = '/v1/wand/vega-images/tasks';

/** AI cutout tool: `1.0-flash` is the standard tier (balanced quality and speed). */
export const WAND_CUTOUT_VERSION = '1.0-flash';
export const WAND_CUTOUT_PATH = '/v1/wand/tool/image-cutout';
export const WAND_CUTOUT_TASKS_PATH = '/v1/wand/tool/image-cutout/tasks';

/** pollTask only receives the remote task id, so each TokenHub route carries its own prefix. */
export const WAND_TASK_PREFIX = 'wand:';
export const WAND_CUTOUT_TASK_PREFIX = 'wand-cutout:';
export const isWandModelId = (modelId: string) => modelId === WAND_MODEL_FAMILY_ID;
export const isWandCutoutTaskId = (remoteTaskId: string) => remoteTaskId.startsWith(WAND_CUTOUT_TASK_PREFIX);
export const isWandTaskId = (remoteTaskId: string) =>
  remoteTaskId.startsWith(WAND_TASK_PREFIX) || isWandCutoutTaskId(remoteTaskId);
export const wandTaskId = (taskId: string) => WAND_TASK_PREFIX + taskId;
export const wandCutoutTaskId = (taskId: string) => WAND_CUTOUT_TASK_PREFIX + taskId;
export const wandRemoteTaskId = (remoteTaskId: string) => remoteTaskId.replace(/^(wand-cutout|wand):/, '');

/** Pixel output per (aspect ratio, resolution) tier, sent to TokenHub as `${width}x${height}`. */
const wandOutputSizes: Record<string, Record<string, string>> = {
  '16:9': { '1K': '1536x864', '2K': '2560x1440' },
  '1:1': { '1K': '1024x1024', '2K': '2048x2048' },
  '9:16': { '1K': '864x1536', '2K': '1440x2560' },
};

export function wandSizeFor(aspectRatio: unknown, resolution: unknown): string | undefined {
  if (typeof aspectRatio !== 'string' || typeof resolution !== 'string') return undefined;
  return wandOutputSizes[aspectRatio]?.[resolution];
}

/** Published (aspect_ratio, resolution) pairs, in the shape the catalogue's `profiles` table uses:
 * the same generation and reference-image profiles as Mock Image 1. */
export const WAND_DEFAULT_PROFILE = { aspect_ratio: '16:9', resolution: '1K' };
export function wandProfiles() {
  return {
    generations: {
      profiles: [
        { aspect_ratio: '16:9', resolution: '1K' },
        { aspect_ratio: '16:9', resolution: '2K' },
        { aspect_ratio: '1:1', resolution: '1K' },
        { aspect_ratio: '9:16', resolution: '1K' },
      ],
      default: { ...WAND_DEFAULT_PROFILE },
    },
    edits: {
      profiles: [
        { aspect_ratio: '16:9', resolution: '1K' },
        { aspect_ratio: '1:1', resolution: '1K' },
      ],
      default: { ...WAND_DEFAULT_PROFILE },
    },
  };
}

/** Reference images per request, as with Mock Image 1 (TokenHub allows up to 10). */
export const WAND_MAX_INPUT_IMAGES = 4;

/** Built-in catalogue row; `generationOptions()` derives the aspect ratio and resolution fields. */
export function buildWandModel(): Model {
  return {
    id: `opendesign:${WAND_MODEL_FAMILY_ID}`,
    provider: 'opendesign',
    modelId: WAND_MODEL_FAMILY_ID,
    label: WAND_MODEL_LABEL,
    modality: 'image',
    mode: 'text-to-image',
    source: 'builtin',
    // `background: transparent` is served by the AI cutout tool, so the "remove background"
    // scene's capability check passes for this row.
    nativeOptions: { edits: true, max_input_images: WAND_MAX_INPUT_IMAGES, background: ['transparent'], profiles: wandProfiles() },
    supportsImageReference: true,
    maxInputImages: WAND_MAX_INPUT_IMAGES,
  };
}
