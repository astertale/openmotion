import type { Model } from './gateway.ts';
import { WAND_API_URL } from './wand-models.ts';

/**
 * TokenHub-served audio models. Unlike image/video, music and speech are **synchronous** APIs:
 * one POST returns the finished audio URL, so the gateway performs the call during submit and
 * caches the result for the following poll. Sources: docs/thcli-docs/actions/语音模型/*.
 *
 *   music:  MiniMax-Music-v3.0  POST /v1/wand/minimax-music/generation   (url 12h)
 *   speech: MiniMax-Speech-2.8-HD POST /v1/wand/minimax-tts/sync_tts     (url 24h)
 */
export const WAND_MUSIC_MODEL_ID = 'wand-music';
export const WAND_SPEECH_MODEL_ID = 'wand-speech';
export const WAND_VOICE_CLONE_MODEL_ID = 'wand-voice-clone';
export const WAND_MUSIC_LABEL = 'MiniMax Music 3.0';
export const WAND_SPEECH_LABEL = 'MiniMax Speech 2.8 HD';
export const WAND_VOICE_CLONE_LABEL = 'MiniMax Voice Clone';

export const MINIMAX_MUSIC_VERSION = 'minimax-music-v3.0';
export const MINIMAX_SPEECH_VERSION = 'minimax-speech-2.8-hd';
export const MINIMAX_VOICE_CLONE_VERSION = 'minimax-voice-clone';

export const TOKENHUB_AUDIO_API_URL = WAND_API_URL;
export const MINIMAX_MUSIC_PATH = '/v1/wand/minimax-music/generation';
export const MINIMAX_SPEECH_PATH = '/v1/wand/minimax-tts/sync_tts';
export const MINIMAX_VOICE_CLONE_PATH = '/v1/wand/minimax-tts/sync_clone';

/** pollTask only receives the remote task id, so each route carries its own prefix. */
export const MUSIC_TASK_PREFIX = 'wand-music:';
export const SPEECH_TASK_PREFIX = 'wand-speech:';
export const CLONE_TASK_PREFIX = 'wand-clone:';
export const tokenhubAudioTaskId = (route: 'music' | 'speech' | 'clone', upstreamId: string) =>
  (route === 'music' ? MUSIC_TASK_PREFIX : route === 'speech' ? SPEECH_TASK_PREFIX : CLONE_TASK_PREFIX) + upstreamId;
export function isTokenhubAudioTaskId(remoteTaskId: string): boolean {
  return remoteTaskId.startsWith(MUSIC_TASK_PREFIX)
    || remoteTaskId.startsWith(SPEECH_TASK_PREFIX)
    || remoteTaskId.startsWith(CLONE_TASK_PREFIX);
}

export type TokenhubAudioRoute = 'music' | 'speech' | 'clone';
export function tokenhubAudioRoute(modelId: string): TokenhubAudioRoute | undefined {
  if (modelId === WAND_MUSIC_MODEL_ID) return 'music';
  if (modelId === WAND_SPEECH_MODEL_ID) return 'speech';
  if (modelId === WAND_VOICE_CLONE_MODEL_ID) return 'clone';
  return undefined;
}
export function isTokenhubAudioModelId(modelId: string): boolean {
  return tokenhubAudioRoute(modelId) !== undefined;
}
export function isTokenhubVoiceCloneModelId(modelId: string): boolean {
  return modelId === WAND_VOICE_CLONE_MODEL_ID;
}

/** Documented input ceilings; lyrics only apply to the music route. */
export const MINIMAX_MUSIC_MAX_PROMPT = 2000;
export const MINIMAX_MUSIC_MAX_LYRICS = 3500;
export const MINIMAX_SPEECH_MAX_TEXT = 10_000;
/** Voice cloning takes a 10 s – 5 min mp3/m4a/wav sample up to 20 MB; Studio asks for 10–30 s. */
export const VOICE_SAMPLE_MIN_SECONDS = 10;
export const VOICE_SAMPLE_MAX_SECONDS = 30;
export const VOICE_SAMPLE_MAX_BYTES = 20 * 1024 * 1024;
/** The transcript used for ASR similarity validation. */
export const VOICE_SAMPLE_TEXT_MAX = 200;
/** Preview text synthesised with the cloned voice (the demo returned to the library). */
export const VOICE_CLONE_PREVIEW_MAX = 1000;
export const VOICE_SAMPLE_MIME_TYPES = ['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/wav', 'audio/x-wav', 'audio/wave'] as const;

/** System voices accepted by `minimax-speech-2.8-hd` (verified against TokenHub 2026-12-14). */
export const MINIMAX_SPEECH_VOICES: readonly { value: string; label: string }[] = [
  { value: 'male-qn-qingse', label: 'Qingse · Chinese male' },
  { value: 'male-qn-jingying', label: 'Jingying · Chinese male' },
  { value: 'female-shaonv', label: 'Shaonv · Chinese female' },
  { value: 'female-yujie', label: 'Yujie · Chinese female' },
  { value: 'female-chengshu', label: 'Chengshu · Chinese female' },
  { value: 'female-tianmei', label: 'Tianmei · Chinese female' },
];
export const MINIMAX_DEFAULT_VOICE = MINIMAX_SPEECH_VOICES[0].value;
export const MINIMAX_SPEECH_SPEED = { min: 0.5, max: 2, default: 1 } as const;

/** Refuse empty input before a paid call; the UI also enforces these through generation options. */
export function tokenhubAudioPromptLimit(modelId: string): number | undefined {
  if (modelId === WAND_MUSIC_MODEL_ID) return MINIMAX_MUSIC_MAX_PROMPT;
  if (modelId === WAND_SPEECH_MODEL_ID) return MINIMAX_SPEECH_MAX_TEXT;
  return undefined;
}

/** Music model behind the Sound Studio "Music" tab. */
export function buildWandMusicModel(): Model {
  return {
    id: `opendesign:${WAND_MUSIC_MODEL_ID}`,
    provider: 'opendesign',
    modelId: WAND_MUSIC_MODEL_ID,
    label: WAND_MUSIC_LABEL,
    modality: 'audio',
    mode: 'text-to-audio',
    source: 'builtin',
    description: 'Full songs, auto-written lyrics or instrumentals from a style prompt.',
  };
}

/** Speech model behind the Sound Studio "Text to speech" tab. */
export function buildWandSpeechModel(): Model {
  return {
    id: `opendesign:${WAND_SPEECH_MODEL_ID}`,
    provider: 'opendesign',
    modelId: WAND_SPEECH_MODEL_ID,
    label: WAND_SPEECH_LABEL,
    modality: 'audio',
    mode: 'text-to-speech',
    source: 'builtin',
    description: 'High-fidelity narration with emotion, speed and voice control.',
  };
}

/**
 * Voice cloning behind the Sound Studio "Voice cloning" tab. The sample is sent as raw bytes
 * (`source`) instead of an uploaded reference, and the demo audio returned by the same call becomes
 * the library asset with its `voice_id` exposed through `providerResult`.
 */
export function buildWandVoiceCloneModel(): Model {
  return {
    id: `opendesign:${WAND_VOICE_CLONE_MODEL_ID}`,
    provider: 'opendesign',
    modelId: WAND_VOICE_CLONE_MODEL_ID,
    label: WAND_VOICE_CLONE_LABEL,
    modality: 'audio',
    mode: 'text-to-speech',
    source: 'builtin',
    description: 'Clone a 10–30 second voice sample into a reusable voice ID.',
  };
}
