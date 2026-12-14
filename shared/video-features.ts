import type { Model } from './gateway.ts';
import { generationOptions, type GenerationOption } from './generation-options.ts';
import { isOpenDesignProvider, modelCapabilities, type MediaCapabilities } from './model-capabilities.ts';
import {
  VIDEO_ROUTE_PARAM,
  WAND_VIDEO_MODEL_ID,
  tokenhubVideoRoutePromptLimit,
  type TokenhubVideoRoute,
} from './tokenhub-video-models.ts';

export { isOpenDesignProvider };

export type VideoFeatureId = 'camera-control' | 'multi-shot';

export type OpenDesignVideoEntry = {
  modelId: string;
  label: string;
  badge?: 'New' | 'Popular';
  tagline: string;
  durations: { min: number; max: number; default: number };
  resolutions: readonly string[];
  /** Fixed value list; the first entry is the default the menu publishes. */
  ratios?: readonly string[];
};


/**
 * OpenDesign video models verified against core/amr main + live API (2026-11-20).
 * Order reflects menu priority: flagship first, newly added Flash right beside it, then Wan 2.7.
 */
export const openDesignVideoModels: readonly OpenDesignVideoEntry[] = [
  {
    modelId: 'doubao-seedance-2-5-260628',
    label: 'Seedance 2.5',
    badge: 'Popular',
    tagline: '4–30s cinematic video up to 1080p with native audio.',
    durations: { min: 4, max: 30, default: 5 },
    resolutions: ['480p', '720p', '1080p'],
  },
  {
    modelId: 'doubao-seedance-2-5-flash-261115',
    label: 'Seedance 2.5 Flash',
    badge: 'New',
    tagline: 'Fast 4–30s generation at 480p/720p with native audio.',
    durations: { min: 4, max: 30, default: 5 },
    resolutions: ['480p', '720p'],
  },
  {
    modelId: 'wan-2.7',
    label: 'Wan 2.7',
    badge: 'Popular',
    tagline: '2–15s 720p/1080p video with built-in synchronized audio.',
    durations: { min: 2, max: 15, default: 5 },
    resolutions: ['720p', '1080p'],
  },
  {
    modelId: WAND_VIDEO_MODEL_ID,
    label: 'WAND Video 1',
    badge: 'Popular',
    tagline: '4–15s video at 768P–4K with first/last frame control.',
    durations: { min: 4, max: 15, default: 5 },
    resolutions: ['768P', '1080P', '2K', '4K'],
    ratios: ['adaptive', '16:9', '9:16', '4:3', '3:4', '1:1', '21:9'],
  },
];

const openDesignVideoById = new Map(openDesignVideoModels.map(entry => [entry.modelId, entry]));

export function videoModelLabel(model: Pick<Model, 'modelId' | 'label'>) {
  const known = openDesignVideoById.get(model.modelId)?.label;
  if (known) return known;
  if (model.label === model.modelId && /^doubao-seedance-2[.-]0(?:-|$)/i.test(model.modelId)) {
    return 'Seedance 2.0';
  }
  return model.label;
}

export function videoModelBadge(model: Pick<Model, 'modelId'>) {
  return openDesignVideoById.get(model.modelId)?.badge;
}

export type VideoFeatureChoice = { value: string; label: string; prompt: string };
export type VideoFeatureControl = {
  key: string;
  label: string;
  defaultValue?: string;
  choices: readonly [VideoFeatureChoice, ...VideoFeatureChoice[]];
};

export type VideoFeatureSpec = {
  id: VideoFeatureId;
  requires: (capabilities: MediaCapabilities) => boolean;
  recommended: string;
  defaultDuration?: number;
  controls: readonly VideoFeatureControl[];
};

export const videoFeatures: Record<VideoFeatureId, VideoFeatureSpec> = {
  'camera-control': {
    id: 'camera-control',
    requires: capabilities => capabilities.video.textToVideo,
    recommended: WAND_VIDEO_MODEL_ID,
    controls: [
      {
        key: 'movement',
        label: 'Camera movement',
        choices: [
          { value: 'push-in', label: 'Push in', prompt: 'slow steady dolly push-in toward the subject' },
          { value: 'pull-out', label: 'Pull out', prompt: 'smooth pull-back reveal widening to show the full scene' },
          { value: 'orbit', label: 'Orbit', prompt: 'continuous smooth 360-degree camera orbit around the subject' },
          { value: 'pan', label: 'Pan', prompt: 'fluid horizontal camera pan across the scene' },
          { value: 'crane-up', label: 'Crane up', prompt: 'sweeping crane shot rising upward' },
          { value: 'drone', label: 'Aerial drone', prompt: 'cinematic aerial drone tracking shot' },
          { value: 'static', label: 'Locked tripod', prompt: 'locked tripod static camera with all motion inside the frame' },
        ],
      },
      {
        key: 'pace',
        label: 'Motion pace',
        choices: [
          { value: 'slow', label: 'Slow cinematic', prompt: 'slow, deliberate cinematic pacing' },
          { value: 'smooth', label: 'Steady smooth', prompt: 'steady, balanced natural motion' },
          { value: 'dynamic', label: 'Dynamic', prompt: 'energetic, dynamic camera momentum' },
        ],
      },
    ],
  },
  'multi-shot': {
    id: 'multi-shot',
    requires: capabilities => capabilities.video.textToVideo,
    recommended: WAND_VIDEO_MODEL_ID,
    defaultDuration: 10,
    controls: [
      {
        key: 'shots',
        label: 'Shot count',
        defaultValue: '3',
        choices: [
          { value: '2', label: '2 shots', prompt: 'a cohesive 2-shot sequence' },
          { value: '3', label: '3 shots', prompt: 'a cohesive 3-shot narrative sequence' },
          { value: '4', label: '4 shots', prompt: 'a cohesive 4-shot storyboard sequence' },
        ],
      },
      {
        key: 'style',
        label: 'Shot progression',
        choices: [
          { value: 'narrative', label: 'Wide → Medium → Close-up', prompt: 'progressing from an establishing wide shot to medium action and an intimate close-up' },
          { value: 'cut', label: 'Clean editorial cuts', prompt: 'connected by crisp editorial cuts keeping subject, wardrobe, and lighting consistent across shots' },
          { value: 'match', label: 'Match-cut flow', prompt: 'linked by seamless visual match cuts with unified color grading and atmosphere' },
        ],
      },
    ],
  },
};

export type VideoFeatureChoices = Record<string, string>;

export function defaultVideoFeatureChoice(control: VideoFeatureControl): VideoFeatureChoice {
  return (control.defaultValue ? control.choices.find(choice => choice.value === control.defaultValue) : undefined) ?? control.choices[0];
}

export function defaultVideoFeatureChoices(feature: VideoFeatureId): VideoFeatureChoices {
  return Object.fromEntries(videoFeatures[feature].controls.map(control => [control.key, defaultVideoFeatureChoice(control).value]));
}

/** WAND Video 1's multi-shot tab is served by Kling, whose `shot n, m, words;` template is built in the gateway. */
const tokenhubShotRoute = (feature: VideoFeatureId, model?: Pick<Model, 'modelId'>) =>
  feature === 'multi-shot' && model?.modelId === WAND_VIDEO_MODEL_ID;

export function videoFeaturePrompt(
  feature: VideoFeatureId,
  prompt: string,
  choices: VideoFeatureChoices = {},
  model?: Pick<Model, 'modelId'>,
): string {
  const userText = prompt.trim();
  return userText ? videoFeaturePromptPrefix(feature, choices, model) + userText : '';
}

export function videoFeaturePromptPrefix(
  feature: VideoFeatureId,
  choices: VideoFeatureChoices = {},
  model?: Pick<Model, 'modelId'>,
): string {
  // The multi-shot tab sends the shot count/style as parameters, so the user text stays clean.
  if (tokenhubShotRoute(feature, model)) return '';
  const spec = videoFeatures[feature];
  const parts = spec.controls.map(control => {
    const selected = control.choices.find(choice => choice.value === choices[control.key]) ?? defaultVideoFeatureChoice(control);
    return selected.prompt;
  });
  if (feature === 'camera-control') {
    return `Camera direction: ${parts.join(', ')}. Scene: `;
  }
  return `Multi-shot direction: ${parts.join(', ')}. Story: `;
}

/**
 * Studio choices that the gateway matches natively: WAND Video 1 carries the tab route, and the
 * multi-shot tab also sends its shot count and progression style so Kling's template can be built.
 * Other models keep these choices in the prompt.
 */
export function videoFeatureChoiceParameters(
  feature: VideoFeatureId,
  choices: VideoFeatureChoices = {},
  model?: Pick<Model, 'modelId'>,
): Record<string, unknown> {
  if (model?.modelId !== WAND_VIDEO_MODEL_ID) return {};
  const route: TokenhubVideoRoute = feature === 'camera-control' ? 'camera-control' : 'multi-shot';
  const parameters: Record<string, unknown> = { [VIDEO_ROUTE_PARAM]: route };
  if (feature !== 'multi-shot') return parameters;
  const selected = (key: string) => {
    const control = videoFeatures[feature].controls.find(item => item.key === key);
    if (!control) return undefined;
    return control.choices.find(choice => choice.value === choices[key]) ?? defaultVideoFeatureChoice(control);
  };
  return {
    ...parameters,
    multi_shot_count: Number(selected('shots')?.value ?? 3),
    multi_shot_style: selected('style')?.value ?? 'narrative',
  };
}

/** Prompt ceiling of the upstream route WAND Video 1 dispatches to for this tab. */
export function videoPromptLimit(model?: Pick<Model, 'modelId'>, feature?: VideoFeatureId): number | undefined {
  if (model?.modelId !== WAND_VIDEO_MODEL_ID) return undefined;
  return tokenhubVideoRoutePromptLimit(feature);
}

/** Pure capability check (provider-agnostic): whether a model can run this video feature. */
export function videoFeatureCapable(feature: VideoFeatureId, model: Model): boolean {
  return model.modality === 'video' && videoFeatures[feature].requires(modelCapabilities(model));
}


/** Studio feature eligibility: OpenDesign route plus the required model capabilities. */
export function videoFeatureSupported(feature: VideoFeatureId, model: Model): boolean {
  return isOpenDesignProvider(model.provider) && videoFeatureCapable(feature, model);
}

function durationFieldSupports(field: GenerationOption, target: number): boolean {
  if (field.kind === 'number') {
    return (field.min === undefined || target >= field.min) && (field.max === undefined || target <= field.max);
  }
  return Boolean(field.choices?.some(choice => Number(choice.value) === target));
}

export function videoFeatureParameters(
  feature: VideoFeatureId,
  model: Pick<Model, 'provider' | 'modelId'> & Partial<Model>,
): Record<string, unknown> {
  if (!isOpenDesignProvider(model.provider)) return {};
  const spec = videoFeatures[feature];
  const meta = openDesignVideoById.get(model.modelId);
  const full = model.modality === 'video' ? (model as Model) : undefined;
  const options = full ? (full.generationOptions ?? generationOptions(full)) : undefined;
  const params: Record<string, unknown> = {};

  if (spec.defaultDuration !== undefined) {
    const durationField = options?.fields.find(item => item.key === 'duration');
    if (durationField) {
      // Honor the published duration schema strictly; never override it with static fallback bounds.
      if (durationFieldSupports(durationField, spec.defaultDuration)) params.duration = spec.defaultDuration;
    } else if (meta && spec.defaultDuration >= meta.durations.min && spec.defaultDuration <= meta.durations.max) {
      params.duration = spec.defaultDuration;
    }
  }
  return params;
}
