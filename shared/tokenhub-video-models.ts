import type { Model } from './gateway.ts';
import { WAND_API_URL } from './wand-models.ts';

/**
 * TokenHub-served video routes behind the single Studio model "WAND Video 1".
 * TokenHub publishes three different video APIs, so the request carries a route and the gateway
 * dispatches to the matching upstream model:
 *   - default:         WAND-Vega-Video  POST /v1/wand/vega-videos/tasks
 *   - camera-control:  MiniMax H3       POST /v1/wand/minimax-video-v2/generation
 *   - multi-shot:      Kling V3 Omni    POST /v1/wand/kling/omni-video
 * Sources: docs/thcli-docs/actions/视频生成模型/*.md
 */
export const WAND_VIDEO_MODEL_ID = 'wand-video';
export const MINIMAX_H3_MODEL_ID = 'minimax-video-h3';
export const KLING_OMNI_MODEL_ID = 'kling-video-v3-omni';

/** Studio-only parameter that tells the gateway which upstream model a tab needs. */
export const VIDEO_ROUTE_PARAM = 'video_route';
export type TokenhubVideoRoute = 'camera-control' | 'multi-shot';

export const WAND_VIDEO_VERSION = 'wand-vega-video-1.0-lite';
export const MINIMAX_H3_VERSION = 'minimax-video-h3';
export const KLING_OMNI_VERSION = 'kling-video-v3-omni';

export const TOKENHUB_VIDEO_API_URL = WAND_API_URL;
export const WAND_VIDEO_TASKS_PATH = '/v1/wand/vega-videos/tasks';
export const MINIMAX_H3_GENERATIONS_PATH = '/v1/wand/minimax-video-v2/generation';
export const MINIMAX_H3_TASKS_PATH = '/v1/wand/minimax-video-v2/tasks';
export const KLING_OMNI_GENERATIONS_PATH = '/v1/wand/kling/omni-video';
export const KLING_TASKS_PATH = '/v1/wand/kling/tasks';

/** pollTask only receives the remote task id, so each route carries its own prefix. */
export const WAND_VIDEO_TASK_PREFIX = 'wand-video:';
export const MINIMAX_H3_TASK_PREFIX = 'minimax-h3:';
export const KLING_TASK_PREFIX = 'kling:';

export const tokenhubVideoModelIds = [MINIMAX_H3_MODEL_ID, KLING_OMNI_MODEL_ID, WAND_VIDEO_MODEL_ID] as const;

export function isTokenhubVideoModelId(modelId: string): boolean {
  return (tokenhubVideoModelIds as readonly string[]).includes(modelId);
}

/** The upstream model a request route needs; `wand-video` itself is the public WAND Video 1 model. */
export function tokenhubVideoRouteModelId(parameters: Record<string, unknown>): string {
  const route = parameters[VIDEO_ROUTE_PARAM];
  if (route === 'camera-control') return MINIMAX_H3_MODEL_ID;
  if (route === 'multi-shot') return KLING_OMNI_MODEL_ID;
  return WAND_VIDEO_MODEL_ID;
}

/** Resolution tiers the Studio picker publishes (WAND Video 1) mapped onto each upstream model. */
const minimaxResolutions: Record<string, string> = {
  '768P': '768P', '1080P': '768P', '2K': '2K', '4K': '2K',
};
const klingResolutions: Record<string, string> = {
  '768P': '720p', '1080P': '1080p', '2K': '1080p', '4K': '4k',
};

export function tokenhubResolutionFor(routeModelId: string, resolution: string | undefined): string {
  if (routeModelId === MINIMAX_H3_MODEL_ID) return (resolution && minimaxResolutions[resolution]) ?? '768P';
  if (routeModelId === KLING_OMNI_MODEL_ID) return (resolution && klingResolutions[resolution]) ?? '720p';
  return resolution ?? '768P';
}

/** WAND Video 1's ratio list mapped onto the ratios MiniMax H3 and Kling accept. */
const minimaxRatios = new Set(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']);
const klingRatios = new Set(['16:9', '9:16', '1:1']);

export function tokenhubRatioFor(routeModelId: string, ratio: string | undefined): string {
  if (routeModelId === MINIMAX_H3_MODEL_ID) return ratio && minimaxRatios.has(ratio) ? ratio : '16:9';
  if (routeModelId === KLING_OMNI_MODEL_ID) {
    if (ratio === '21:9' || ratio === '4:3' || ratio === 'adaptive' || !ratio) return '16:9';
    if (ratio === '3:4') return '9:16';
    return klingRatios.has(ratio) ? ratio : '16:9';
  }
  return ratio ?? 'adaptive';
}

export function isTokenhubVideoTaskId(remoteTaskId: string): boolean {
  return remoteTaskId.startsWith(WAND_VIDEO_TASK_PREFIX)
    || remoteTaskId.startsWith(MINIMAX_H3_TASK_PREFIX)
    || remoteTaskId.startsWith(KLING_TASK_PREFIX);
}

export function tokenhubVideoTaskId(modelId: string, taskId: string): string {
  const prefix = modelId === KLING_OMNI_MODEL_ID ? KLING_TASK_PREFIX
    : modelId === MINIMAX_H3_MODEL_ID ? MINIMAX_H3_TASK_PREFIX
      : WAND_VIDEO_TASK_PREFIX;
  return prefix + taskId;
}

/** Splits a prefixed remote id back into the upstream task id. */
export function tokenhubVideoRemoteTaskId(remoteTaskId: string): string {
  return remoteTaskId.replace(/^(wand-video|minimax-h3|kling):/, '');
}

/** Prompt ceilings the upstream route publishes; `undefined` keeps the app-wide limit. */
export function tokenhubVideoRoutePromptLimit(route: unknown): number | undefined {
  if (route === 'multi-shot') return KLING_MAX_PROMPT;
  if (route === 'camera-control') return MINIMAX_H3_MAX_PROMPT;
  return undefined;
}

export const MINIMAX_H3_MAX_PROMPT = 7000;
export const KLING_MAX_PROMPT = 3072;
export const KLING_SHOT_WORD_LIMIT = 512;
export const KLING_MAX_SHOTS = 6;

const integerRange = (min: number, max: number) => Array.from({ length: max - min + 1 }, (_, index) => min + index);

/**
 * Kling's multi-shot template (`shot n, m, words;`): shot count and progression style are
 * Studio-only choices, so they become prompt segments, and the per-shot seconds always add up
 * to the requested clip duration.
 */
const klingShotStages: Record<string, readonly string[]> = {
  narrative: [
    'establishing wide shot',
    'medium action shot',
    'intimate close-up',
    'closing detail shot',
    'reaction shot',
    'final wide shot',
  ],
  cut: [
    'crisp editorial cut',
    'clean editorial cut keeping wardrobe and lighting consistent',
    'clean editorial cut keeping wardrobe and lighting consistent',
    'clean editorial cut keeping wardrobe and lighting consistent',
    'clean editorial cut keeping wardrobe and lighting consistent',
    'final editorial cut',
  ],
  match: [
    'seamless visual match cut with unified color grading',
    'seamless visual match cut preserving atmosphere',
    'seamless visual match cut preserving atmosphere',
    'seamless visual match cut preserving atmosphere',
    'seamless visual match cut preserving atmosphere',
    'final visual match cut',
  ],
};

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function sentenceChunks(prompt: string, count: number): string[] {
  const sentences = prompt
    .split(/(?<=[。！？!?;；\n.])/)
    .map(item => item.trim())
    .filter(Boolean);
  const chunks = Array.from({ length: count }, () => '');
  for (const [index, sentence] of sentences.entries()) {
    const slot = index % count;
    chunks[slot] = chunks[slot] ? `${chunks[slot]} ${sentence}` : sentence;
  }
  return chunks;
}

function distributeSeconds(duration: number, count: number): number[] {
  const base = Math.floor(duration / count);
  const remainder = duration % count;
  return Array.from({ length: count }, (_, index) => base + (index >= count - remainder ? 1 : 0));
}

/**
 * Builds a valid `shot n, m, words;` prompt for `kling-video-v3-omni`.
 * Shot count/style come from the Studio controls; the text is split across the shots.
 */
export function klingShotPrompt(prompt: string, count: unknown, style: unknown, duration: unknown): string {
  const requestedDuration = Number.isFinite(Number(duration)) ? clampInteger(Number(duration), 1, 15) : 5;
  const requestedShots = Number.isFinite(Number(count)) ? clampInteger(Number(count), 1, KLING_MAX_SHOTS) : 3;
  // Every shot needs at least one second, so a short clip can carry fewer shots.
  const shots = Math.min(requestedShots, requestedDuration);
  const seconds = distributeSeconds(Math.max(requestedDuration, shots), shots);
  const stages = klingShotStages[typeof style === 'string' ? style : ''] ?? klingShotStages.narrative;
  const chunks = sentenceChunks(prompt, shots);
  const segments = chunks.map((chunk, index) => {
    const words = [chunk, stages[index]].filter(Boolean).join(' ');
    return `shot ${index + 1}, ${seconds[index]}, ${words.slice(0, KLING_SHOT_WORD_LIMIT)};`;
  });
  let text = segments.join(' ');
  while (text.length > KLING_MAX_PROMPT && segments.length > 1) {
    segments.pop();
    text = segments.join(' ');
  }
  return text.slice(0, KLING_MAX_PROMPT);
}

function videoModel(entry: {
  modelId: string; label: string; ratios: readonly string[]; resolutions: readonly string[];
  durations: { values: number[]; default: number }; tagline: string; badge?: 'New' | 'Popular';
}): Model {
  return {
    id: `opendesign:${entry.modelId}`,
    provider: 'opendesign',
    modelId: entry.modelId,
    label: entry.label,
    modality: 'video',
    mode: 'text-to-video',
    source: 'builtin',
    maxInputImages: 1,
    nativeOptions: {
      max_input_images: 1,
      ratios: entry.ratios,
      resolutions: entry.resolutions,
      durations: entry.durations,
    },
  };
}

/** "WAND Video 1": TokenHub WAND-Vega-Video, the real model behind the mocked video slot. */
export function buildWandVideoModel(): Model {
  return videoModel({
    modelId: WAND_VIDEO_MODEL_ID,
    label: 'WAND Video 1',
    badge: 'Popular',
    tagline: '4–15s video at 768P–4K with first/last frame control.',
    ratios: ['adaptive', '16:9', '9:16', '4:3', '3:4', '1:1', '21:9'],
    resolutions: ['768P', '1080P', '2K', '4K'],
    durations: { values: integerRange(4, 15), default: 5 },
  });
}

/**
 * Upstream model behind the "camera control" tab. It is never listed in the picker: Studio shows
 * "WAND Video 1" and the gateway routes camera-control requests here.
 */
export function buildMinimaxH3Model(): Model {
  return videoModel({
    modelId: MINIMAX_H3_MODEL_ID,
    label: 'MiniMax H3',
    badge: 'New',
    tagline: '4–15s 2K video with strong instruction following.',
    ratios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
    resolutions: ['768P', '2K'],
    durations: { values: integerRange(4, 15), default: 6 },
  });
}

/**
 * Upstream model behind the "multi-shot" tab (native `shot n, m, words;`). It is never listed in
 * the picker: Studio shows "WAND Video 1" and the gateway routes multi-shot requests here.
 */
export function buildKlingOmniModel(): Model {
  return {
    ...videoModel({
      modelId: KLING_OMNI_MODEL_ID,
      label: 'Kling v3 Omni',
      tagline: '3–15s omni video with native multi-shot sequences.',
      ratios: ['16:9', '9:16', '1:1'],
      resolutions: ['720p', '1080p', '4k'],
      durations: { values: integerRange(3, 15), default: 5 },
    }),
    nativeOptions: {
      max_input_images: 1,
      ratios: ['16:9', '9:16', '1:1'],
      resolutions: ['720p', '1080p', '4k'],
      durations: { values: integerRange(3, 15), default: 5 },
      multi_shot: true,
    },
  };
}
