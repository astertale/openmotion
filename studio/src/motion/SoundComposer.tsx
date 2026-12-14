import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useEffect, useId, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { isModelRunnableOnProvider, isOpenDesignProvider, type GenerationJob, type Model } from '../../../shared/gateway';
import { resolveSpeechVoice, sanitizeSpeechVoiceParameters } from '../../../shared/generation-options';
import { Skeleton } from '../components/ui/Skeleton';
import { Tooltip } from '../components/ui/Tooltip';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import type { AssetDraft } from './AssetComposer';
import { assetRequest, uploadLibraryAsset } from './assetClient';
import { supportsScene } from './creativeStudios';
import type { StudioCreation } from './CreativeWorkspace';
import { GenerationModelPickers, CreationModelPicker } from './GenerationModelPickers';
import { emptyParameters, requestParameters, type ParameterDraft } from './GenerationParameters';
import { CloudEmptyModelsNotice, isCloudEmptyCatalog, isUnifiedCloudGateway } from './ProviderSetupNotice';
import { upgradePlan, useAccountSummary } from './AccountSettings';
import { hasEntitlementModalListeners, openEntitlementModal, useCloudWebMode } from './entitlementModalBus';
import { FreePlanGenerationGate } from './EntitlementTouchpointCards';
import { generationAccountPrompt } from './imageMenuModels';
import * as tracking from './pageTracking';
import { SoundAdvancedParameters, SoundParameters } from './SoundParameters';
import {
  SOUND_MUSIC_TAGS,
  SOUND_SFX_TAGS,
  SOUND_SPEECH_SCRIPTS,
  estimateSpeechSeconds,
  hasPromptTag,
  togglePromptTag,
} from './soundPresets';
import { isSfxModel, type SoundLiveTabId } from './soundTabs';
import type { VoicePreviewController } from './voicePreviews';
import { useWorkspaceChrome } from './WorkspaceFrame';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import {
  VOICE_CLONE_PREVIEW_MAX,
  VOICE_SAMPLE_MAX_BYTES,
  VOICE_SAMPLE_MAX_SECONDS,
  VOICE_SAMPLE_MIN_SECONDS,
  VOICE_SAMPLE_MIME_TYPES,
  VOICE_SAMPLE_TEXT_MAX,
  isTokenhubVoiceCloneModelId,
} from '../../../shared/tokenhub-audio-models';

export function resolveSoundModels(studio: StudioCreation, tabId: SoundLiveTabId) {
  const gateway = studio.catalog.catalog;
  const providers = gateway?.status.providers ?? [];
  const scene = studio.destination.scene;
  const modelId = studio.destination.model;
  const allForScene = gateway?.models.filter(model => model.modality === 'audio' && supportsScene(model, scene)) ?? [];
  const isClone = (model: Model) => isTokenhubVoiceCloneModelId(model.modelId);

  // Voice cloning has its own endpoint kind, so its tab lists only the clone model and the other
  // tabs never offer it. Dedicated SFX endpoints stay out of Music without a silent fallback.
  const compatible = tabId === 'voice-clone'
    ? allForScene.filter(isClone)
    : tabId === 'sfx'
      ? allForScene.filter(model => !isClone(model) && (isSfxModel(model) || model.id === modelId))
      : tabId === 'music'
        ? allForScene.filter(model => !isClone(model) && (!isSfxModel(model) || model.id === modelId))
        : allForScene.filter(model => !isClone(model));

  const accountPrompt = generationAccountPrompt(providers);
  const available = compatible.filter(model => isModelRunnableOnProvider(model, providers));
  const defaultPick = available.find(model => model.id === gateway?.status.routes.audio) ?? available[0] ?? compatible[0];
  const pinnedModel = modelId ? compatible.find(model => model.id === modelId) : undefined;
  // A pin from the other audio tab kind (voice cloning vs speech) is ignored, so switching tabs
  // selects that tab's own model instead of showing an unavailable-model warning.
  const pinnedKindMatches = modelId
    ? tabId === 'voice-clone' ? isTokenhubVoiceCloneModelId(modelId) : !isTokenhubVoiceCloneModelId(modelId)
    : false;
  const preferred = pinnedModel ?? (pinnedKindMatches ? undefined : defaultPick);
  const selected = available.find(model => model.id === preferred?.id);
  const selectedProvider = selected ? providers.find(provider => provider.id === selected.provider) : undefined;
  const preferredProvider = preferred ? providers.find(provider => provider.id === preferred.provider) : undefined;
  return { gateway, compatible, available, preferred, selected, selectedProvider, preferredProvider, accountPrompt };
}

const INPUT_LABEL: Record<SoundLiveTabId, string> = {
  music: 'Prompt',
  sfx: 'Sound cue',
  speech: 'Script',
  'voice-clone': 'Preview line',
};

const INPUT_PLACEHOLDER: Record<SoundLiveTabId, string> = {
  music: 'Mood, instruments, tempo, or scene…',
  sfx: 'Whoosh, UI click, impact, or ambience…',
  speech: 'Write or paste narration…',
  'voice-clone': 'Type what the cloned voice should say…',
};

const SUBMIT_LABEL: Record<SoundLiveTabId, string> = {
  music: 'Generate music',
  sfx: 'Generate sound effect',
  speech: 'Generate speech',
  'voice-clone': 'Create voice',
};

export function SoundComposer({
  active,
  tabId,
  studio,
  draft,
  setDraft,
  parameterDrafts,
  setParameterDrafts,
  promptRef,
  voicePreview,
  onCreated,
  onError,
}: {
  active: boolean;
  tabId: SoundLiveTabId;
  studio: StudioCreation;
  draft: AssetDraft;
  setDraft: Dispatch<SetStateAction<AssetDraft>>;
  parameterDrafts: Record<string, ParameterDraft>;
  setParameterDrafts: Dispatch<SetStateAction<Record<string, ParameterDraft>>>;
  promptRef: RefObject<HTMLTextAreaElement | null>;
  voicePreview?: VoicePreviewController;
  onCreated: (job: GenerationJob) => void;
  onError: (message: string) => void;
}) {
  const { t, locale } = useI18n();
  const customVoiceIdEnabled = useCloudFeatureEnabled('customVoiceId');
  const { openModelSettings, openProviderSettings, openAccountSettings, openSubscriptionSettings } = useWorkspaceChrome();
  const modelId = studio.destination.model;
  const promptId = useId();
  const transcriptId = useId();
  const { failed, retry } = studio.catalog;
  const { gateway, compatible, available, preferred, selected, selectedProvider, preferredProvider, accountPrompt } = resolveSoundModels(studio, tabId);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const cloudWeb = useCloudWebMode();
  const { account } = useAccountSummary({ eager: cloudWeb });
  const cloudGuestSubmit = cloudWeb && account?.state === 'signed-out';
  const selectedServerEntitled = Boolean(
    selected
    && isOpenDesignProvider(selected.provider)
    && selectedProvider?.mediaEntitlement === 'not-included'
    && selectedProvider.entitledModelIds?.includes(selected.id),
  );
  const isHostedSelected = Boolean(selected && (cloudWeb || isOpenDesignProvider(selected.provider)));
  const hostedPlanUpgrade = !selectedServerEntitled && (cloudWeb || isHostedSelected) ? upgradePlan(account) : undefined;
  const cloudFreeUpgradeSubmit = Boolean(hostedPlanUpgrade && cloudWeb && hasEntitlementModalListeners());
  const pickerAccountPrompt = accountPrompt ?? (cloudGuestSubmit ? 'sign-in' : hostedPlanUpgrade ? 'upgrade' : undefined);
  const entitlementGate = hostedPlanUpgrade
    ? (
      <FreePlanGenerationGate
        onOpenProviders={cloudWeb ? undefined : openModelSettings}
        hookId="studio_free_gate"
        attribution={{
          modelId: selected?.modelId,
          modelProvider: selected?.provider,
          modality: 'audio',
          gateReason: 'plan_locked',
          userPlan: account?.plan ?? undefined,
        }}
      />
    )
    : null;
  const cloudEmptyCatalog = isCloudEmptyCatalog(gateway, compatible.length);
  const unifiedCloudOnly = isUnifiedCloudGateway(gateway?.status.providers);
  const openSubscription = () => (openSubscriptionSettings ?? openAccountSettings ?? openModelSettings)();
  const unconfiguredPreferred = Boolean(gateway && preferred && !selected && preferredProvider && !preferredProvider.available);
  const accountNotIncluded = Boolean(
    selected
    && isOpenDesignProvider(selected.provider)
    && selectedProvider?.mediaEntitlement === 'not-included'
    && !selectedProvider.entitledModelIds?.includes(selected.id),
  );
  const accountBalanceLow = !accountNotIncluded && Boolean(selected && isOpenDesignProvider(selected.provider)) && selectedProvider?.hasBalance === false;
  const previewModel = selected ?? preferred;
  const parameters = previewModel ? parameterDrafts[previewModel.id] ?? emptyParameters : emptyParameters;
  const currentSpeed = typeof parameters.values.speed === 'number'
    ? parameters.values.speed
    : typeof previewModel?.defaults?.speed === 'number'
      ? previewModel.defaults.speed
      : 1;
  const cloneTab = tabId === 'voice-clone';
  const sampleInputRef = useRef<HTMLInputElement>(null);
  const [sampleBusy, setSampleBusy] = useState(false);
  const [sampleError, setSampleError] = useState<string | undefined>(undefined);
  const sample = cloneTab ? draft.references[0] : undefined;
  const transcript = cloneTab && typeof draft.parameters?.text_validation === 'string' ? draft.parameters.text_validation : '';
  const setTranscript = (value: string) => setDraft(current => ({
    ...current,
    parameters: { ...(current.parameters ?? {}), text_validation: value },
  }));
  const promptLimit = cloneTab ? VOICE_CLONE_PREVIEW_MAX : 20000;
  const estimatedSeconds = tabId === 'speech' || cloneTab ? estimateSpeechSeconds(draft.prompt, currentSpeed) : 0;
  const canSubmit = (studio.guestPreview || cloudGuestSubmit || cloudFreeUpgradeSubmit)
    ? !busy
    : Boolean(selected && draft.prompt.trim() && !busy && !hostedPlanUpgrade && (!cloneTab || sample));
  const cjkLocale = locale === 'zh-CN' || locale === 'ja';
  const tags = tabId === 'sfx' ? SOUND_SFX_TAGS : SOUND_MUSIC_TAGS;

  const chooseSample = async (file: File) => {
    setSampleError(undefined);
    if (!(VOICE_SAMPLE_MIME_TYPES as readonly string[]).includes((file.type || '').toLowerCase())) {
      setSampleError(t('The voice sample must be an MP3, M4A or WAV file.'));
      return;
    }
    if (file.size > VOICE_SAMPLE_MAX_BYTES) {
      setSampleError(t('The voice sample must be 20 MB or smaller.'));
      return;
    }
    setSampleBusy(true);
    try {
      const asset = await uploadLibraryAsset(file);
      const uploaded = asset.versions.find(item => item.id === asset.currentVersionId);
      const seconds = uploaded?.duration;
      if (typeof seconds === 'number' && seconds > 0 && (seconds < VOICE_SAMPLE_MIN_SECONDS || seconds > VOICE_SAMPLE_MAX_SECONDS)) {
        if (mounted.current) {
          setSampleError(t('Choose a sample between {min} and {max} seconds; this one is {seconds}s.', {
            min: VOICE_SAMPLE_MIN_SECONDS,
            max: VOICE_SAMPLE_MAX_SECONDS,
            seconds: Math.round(seconds),
          }));
        }
        return;
      }
      if (mounted.current) {
        setDraft(current => ({
          ...current,
          references: [{ reference: { assetId: asset.id, versionId: asset.currentVersionId }, name: asset.name }],
        }));
      }
    } catch (error) {
      if (mounted.current) setSampleError((error as Error).message || t('Could not upload the voice sample.'));
    } finally {
      if (mounted.current) setSampleBusy(false);
    }
  };

  const clearSample = () => {
    setSampleError(undefined);
    setDraft(current => ({ ...current, references: [] }));
  };

  const submit = async () => {
    if (studio.guestPreview) return openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' });
    if (!selected || !draft.prompt.trim() || busy) return;
    if (cloneTab && !sample) return;
    setBusy(true);
    const studioContext = { studio: studio.destination.studio.id, scene: tabId, model: selected.id };
    try {
      const parsed = cloneTab ? {} : sanitizeSpeechVoiceParameters(selected, requestParameters(parameters, selected, false), customVoiceIdEnabled) ?? {};
      const effectiveVoice = !cloneTab && selected.mode === 'text-to-speech'
        ? resolveSpeechVoice(selected, parsed.voice, customVoiceIdEnabled)
        : undefined;
      const submitParams = cloneTab
        ? { ...(transcript.trim() ? { text_validation: transcript.trim() } : {}) }
        : effectiveVoice
          ? { ...parsed, voice: effectiveVoice }
          : parsed;
      const result = await assetRequest<{ job: GenerationJob }>({
        action: 'generate',
        requestId: crypto.randomUUID(),
        modality: 'audio',
        prompt: draft.prompt,
        model: selected.id,
        mode: selected.mode,
        parameters: submitParams,
        references: cloneTab ? draft.references.map(item => item.reference) : [],
      });
      if (mounted.current) {
        setDraft(current => current === draft ? { ...current, model: selected.id, parameters: submitParams } : current);
        onCreated(result.job);
      }
      tracking.reportAssetGenerationSubmit('audio', 'success', 0, false, studioContext);
    } catch (error) {
      tracking.reportAssetGenerationSubmit('audio', 'failure', 0, false, studioContext);
      if (mounted.current) onError((error as Error).message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const handleParamChange = (model: Model, value: ParameterDraft) => {
    setParameterDrafts(current => ({ ...current, [model.id]: value }));
    try {
      const parsed = requestParameters(value, model, false);
      setDraft(current => ({ ...current, model: model.id, parameters: parsed }));
    } catch {
      /* Retain incomplete parameters in the local editor until corrected. */
    }
  };

  const settingsButton = (
    <Tooltip label={t('Model providers')}>
      <IconButton
        type="button"
        variant="plain"
        className="om-nav-item om-sound-reset-icon"
        aria-label={t('Model providers')}
        onClick={openModelSettings}
        icon={<RemixIcon name="settings-3-line" size={14} />}
      />
    </Tooltip>
  );

  const providerHeading = (
    <div className="om-creation-row">
      <span className="om-eyebrow">{t('Provider')}</span>
      {settingsButton}
    </div>
  );

  const fallbackModelHeading = (
    <div className="om-creation-row">
      <span className="om-eyebrow">{t('Model')}</span>
      {settingsButton}
    </div>
  );

  return (
    <aside
      className="om-asset-composer om-creation-surface om-sound-composer"
      data-active={active}
      data-scene={tabId}
      aria-label={t('Audio generator')}
    >
      <div className="om-sound-composer-scroll">
        {cloneTab && (
          <section className="om-sound-block om-sound-sample-block">
            <div className="om-creation-row">
              <span className="om-eyebrow">{t('Voice sample')}</span>
              <span className="om-eyebrow om-sound-char-count">
                {t('{min}–{max}s · MP3, M4A or WAV', { min: VOICE_SAMPLE_MIN_SECONDS, max: VOICE_SAMPLE_MAX_SECONDS })}
              </span>
            </div>
            <input
              ref={sampleInputRef}
              type="file"
              accept=".mp3,.m4a,.wav,audio/mpeg,audio/mp4,audio/wav"
              hidden
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void chooseSample(file);
              }}
            />
            <div className="om-sound-sample-row">
              <Button
                type="button"
                variant="ghost"
                className="om-button h-auto"
                disabled={busy || sampleBusy}
                onClick={() => sampleInputRef.current?.click()}
              >
                <RemixIcon
                  name={sampleBusy ? 'loader-4-line' : 'upload-2-line'}
                  size={15}
                  className={sampleBusy ? 'om-busy-icon' : undefined}
                />
                <span>{t(sampleBusy ? 'Uploading…' : sample ? 'Replace sample' : 'Upload sample')}</span>
              </Button>
              {sample && (
                <span className="om-sound-sample-name om-muted" title={sample.name}>{sample.name}</span>
              )}
              {sample && !sampleBusy && (
                <IconButton
                  type="button"
                  variant="plain"
                  className="om-nav-item om-sound-reset-icon"
                  aria-label={t('Remove sample')}
                  onClick={clearSample}
                  icon={<RemixIcon name="close-line" size={14} />}
                />
              )}
            </div>
            <div className="om-sound-param-field">
              <div className="om-sound-param-head">
                <label className="om-sound-field-label" htmlFor={transcriptId}>
                  {t('Words in the sample')}
                  <span className="om-eyebrow">({t('Optional')})</span>
                </label>
              </div>
              <label className="om-field">
                <input
                  id={transcriptId}
                  aria-label={t('Words in the sample')}
                  maxLength={VOICE_SAMPLE_TEXT_MAX}
                  placeholder={t('Type exactly what is spoken in the sample…')}
                  value={transcript}
                  disabled={busy}
                  onChange={event => setTranscript(event.target.value)}
                />
              </label>
            </div>
            {sampleError && <p className="om-sound-sample-error" role="alert">{sampleError}</p>}
          </section>
        )}

        <section className="om-sound-block om-sound-prompt-block">
          <div className="om-sound-prompt-header">
            <label className="om-sound-field-label" htmlFor={promptId}>
              {t(INPUT_LABEL[tabId])}
            </label>
            <div className="om-sound-prompt-meta">
              {(tabId === 'speech' || cloneTab) && estimatedSeconds > 0 && (
                <span className="om-badge om-sound-estimate" title={t('Estimated speaking duration')}>
                  ~{estimatedSeconds}s
                </span>
              )}
              {(cloneTab || draft.prompt.length >= 1000) && (
                <span className="om-eyebrow om-sound-char-count">
                  {draft.prompt.length.toLocaleString()} / {cloneTab ? VOICE_CLONE_PREVIEW_MAX.toLocaleString() : '20k'}
                </span>
              )}
              {draft.prompt.length > 0 && (
                <Button
                  type="button"
                  variant="plain"
                  className="om-nav-item om-sound-clear-btn"
                  disabled={busy}
                  onClick={() => {
                    setDraft(current => ({ ...current, prompt: '' }));
                    promptRef.current?.focus();
                  }}
                >
                  {t('Clear')}
                </Button>
              )}
            </div>
          </div>

          <textarea
            ref={promptRef}
            id={promptId}
            className="om-sound-textarea"
            maxLength={promptLimit}
            aria-label={t('Asset prompt')}
            placeholder={t(INPUT_PLACEHOLDER[tabId])}
            value={draft.prompt}
            onChange={event => setDraft(current => ({ ...current, prompt: event.target.value }))}
            onKeyDown={event => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit) {
                event.preventDefault();
                if (cloudGuestSubmit) {
                  if (hasEntitlementModalListeners()) {
                    openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' });
                  } else {
                    (openAccountSettings ?? openModelSettings)();
                  }
                  return;
                }
                if (cloudFreeUpgradeSubmit) {
                  openEntitlementModal({ mode: 'upgrade', hookId: 'studio_free_gate' });
                  return;
                }
                void submit();
              }
            }}
          />

          <div className="om-sound-prompt-tools">
            {tabId === 'speech' || cloneTab ? (
              <div className="om-sound-tag-rail" role="group" aria-label={t('Script starters')}>
                {SOUND_SPEECH_SCRIPTS.map(item => {
                  const localizedScript = t(item.script);
                  return (
                    <Button
                      type="button"
                      variant="plain"
                      key={item.id}
                      className="om-sound-tag"
                      disabled={busy}
                      onClick={() => {
                        setDraft(current => ({ ...current, prompt: localizedScript }));
                        promptRef.current?.focus();
                      }}
                    >
                      <RemixIcon name="add-line" size={12} />
                      <span>{t(item.title)}</span>
                    </Button>
                  );
                })}
              </div>
            ) : (
              <div className="om-sound-tag-rail" role="group" aria-label={t(tabId === 'sfx' ? 'Sound cue tags' : 'Style & mood tags')}>
                {tags.map(tag => {
                  const phrase = t(tag.phrase);
                  const pressed = hasPromptTag(draft.prompt, phrase);
                  return (
                    <Button
                      type="button"
                      variant="plain"
                      key={tag.id}
                      className="om-sound-tag"
                      aria-pressed={pressed}
                      disabled={busy}
                      onClick={() => {
                        setDraft(current => ({ ...current, prompt: togglePromptTag(current.prompt, phrase, cjkLocale) }));
                        promptRef.current?.focus();
                      }}
                    >
                      <RemixIcon name={pressed ? 'check-line' : 'add-line'} size={12} />
                      <span>{t(tag.label)}</span>
                    </Button>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {previewModel && (
          <SoundParameters
            key={`primary:${previewModel.id}`}
            tabId={tabId}
            model={previewModel}
            draft={parameters}
            disabled={busy}
            voicePreview={voicePreview}
            onChange={value => handleParamChange(previewModel, value)}
          />
        )}

        <section className="om-sound-block om-sound-model-block">
          <div className="om-creation-model">
            {studio.guestPreview ? (
              <GenerationModelPickers models={compatible} preferred={preferred} modelHeading={fallbackModelHeading} disabled={!compatible.length} onChoose={studio.chooseModel} />
            ) : gateway && !failed && compatible.length > 0 ? (
              <CreationModelPicker
                models={compatible}
                providers={gateway.status.providers}
                selected={preferred}
                accountPrompt={pickerAccountPrompt}
                providerHeading={providerHeading}
                modelHeading={<span className="om-eyebrow">{t('Model')}</span>}
                disabled={busy}
                onChoose={model => studio.chooseModel(model)}
                onManageProviders={openModelSettings}
                onConfigureProvider={providerId => providerId === 'account'
                  ? (openAccountSettings ?? openModelSettings)()
                  : openProviderSettings ? openProviderSettings(providerId) : openModelSettings()}
              />
            ) : (
              <>
                {!(cloudEmptyCatalog && hostedPlanUpgrade) && fallbackModelHeading}
                {cloudGuestSubmit && (failed || cloudEmptyCatalog) ? (
                  <div className="om-creation-setup" role="status" data-guest-model-guide="true">
                    <RemixIcon name="lock-line" size={18} />
                    <p className="om-muted">{t('Sign in with OpenDesign to continue.')}</p>
                    <Button
                      type="button"
                      variant="ghost"
                      className="om-button h-auto"
                      onClick={() => openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' })}
                    >
                      {t('Sign in with OpenDesign')}
                    </Button>
                  </div>
                ) : failed ? (
                  <Button type="button" variant="ghost" className="om-button h-auto" onClick={retry}>
                    <RemixIcon name="refresh-line" size={16} />
                    {t('Retry loading models')}
                  </Button>
                ) : !gateway ? (
                  <Skeleton className="om-asset-model-skeleton" />
                ) : cloudEmptyCatalog ? (
                  hostedPlanUpgrade ? null : (
                    <CloudEmptyModelsNotice
                      consoleUrl={gateway.status.consoleUrl}
                      mediaIncluded={Boolean(
                        account?.mediaEntitlement === 'included'
                        || gateway.status.providers.some(provider => provider.id === 'opendesign' && provider.mediaEntitlement === 'included'),
                      )}
                      onSyncModels={retry}
                      onOpenSubscription={openSubscription}
                    />
                  )
                ) : unifiedCloudOnly ? (
                  <div className="om-creation-setup" role="status">
                    <RemixIcon name="information-line" size={18} />
                    <p className="om-muted">{t('No models available')}</p>
                    <Button
                      type="button"
                      variant="ghost"
                      className="om-button h-auto"
                      onClick={openModelSettings}
                    >
                      {t('Model gateway')}
                    </Button>
                  </div>
                ) : (
                  <div className="om-creation-setup">
                    <RemixIcon name="plug-line" size={18} />
                    <p className="om-muted">
                      {t(tabId === 'sfx'
                        ? 'Configure a sound-effects provider such as fal.'
                        : 'Configure a provider or sign in to use media models.')}
                    </p>
                    <Button
                      type="button"
                      variant="ghost"
                      className="om-button h-auto"
                      onClick={() => tabId === 'sfx' && openProviderSettings ? openProviderSettings('fal') : openModelSettings()}
                    >
                      {tabId === 'sfx' ? t('Configure {provider}', { provider: 'fal' }) : t('Model providers')}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>

          {!studio.guestPreview && !cloudGuestSubmit && !hostedPlanUpgrade && unconfiguredPreferred && (
            <div className="om-creation-setup" role="status">
              <RemixIcon name="plug-line" size={18} />
              <p className="om-muted">
                {t('{provider} needs setup before generating.', { provider: preferredProvider!.label ?? preferredProvider!.id })}
              </p>
              <Button
                type="button"
                variant="ghost"
                className="om-button h-auto"
                onClick={() => preferredProvider!.id === 'account'
                  ? (openAccountSettings ?? openModelSettings)()
                  : openProviderSettings ? openProviderSettings(preferredProvider!.id) : openModelSettings()}
              >
                {preferredProvider!.id === 'account'
                  ? t('Sign in with OpenDesign')
                  : t('Configure {provider}', { provider: preferredProvider!.label ?? preferredProvider!.id })}
              </Button>
            </div>
          )}

          {!studio.guestPreview && !cloudGuestSubmit && !hostedPlanUpgrade && gateway && !available.length && compatible.length > 0 && !unconfiguredPreferred && (
            <Button type="button" variant="ghost" className="om-button h-auto" onClick={openModelSettings}>
              {t('Configure a provider or sign in to use media models.')}
            </Button>
          )}

          {accountNotIncluded && !hostedPlanUpgrade && (
            <div className="om-creation-setup" role="status">
              <RemixIcon name="bank-card-line" size={18} />
              <p className="om-muted">{t('Signed in; multimodal generation requires OpenDesign Plus or above')}</p>
              <Button
                type="button"
                variant="ghost"
                className="om-button h-auto"
                onClick={openSubscription}
              >
                {t('Manage subscription')}
              </Button>
            </div>
          )}

          {!studio.guestPreview && accountBalanceLow && (
            <div className="om-creation-setup" role="status" data-balance-warning="true">
              <RemixIcon name="bank-card-line" size={18} />
              <p className="om-muted">{t('Your OpenDesign balance is too low for this request. Top up in OpenDesign Console, then try again.')}</p>
              <Button
                type="button"
                variant="ghost"
                className="om-button h-auto"
                onClick={openSubscription}
              >
                {t('Top up balance')}
              </Button>
            </div>
          )}

          {!studio.guestPreview && gateway && modelId && !selected && !unconfiguredPreferred && !cloudEmptyCatalog && (
            <p className="om-muted" role="status">
              <strong>{gateway.models.find(model => model.id === modelId)?.label ?? modelId} · </strong>
              {t('This task’s model is unavailable. Choose a model to continue.')}
            </p>
          )}
        </section>

        {previewModel && (
          <SoundAdvancedParameters
            key={`advanced:${previewModel.id}`}
            model={previewModel}
            draft={parameters}
            disabled={busy}
            onChange={value => handleParamChange(previewModel, value)}
          />
        )}
      </div>

      <div className="om-creation-submit om-sound-submit">
        {entitlementGate}
        <Button
          type="button"
          variant="plain"
          className="om-button om-creation-submit-button"
          data-primary
          disabled={!canSubmit}
          onClick={() => {
            if (cloudGuestSubmit) {
              if (hasEntitlementModalListeners()) {
                openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' });
              } else {
                (openAccountSettings ?? openModelSettings)();
              }
              return;
            }
            if (cloudFreeUpgradeSubmit) {
              openEntitlementModal({ mode: 'upgrade', hookId: 'studio_free_gate' });
              return;
            }
            void submit();
          }}
        >
          <RemixIcon
            name={busy ? 'loader-4-line' : 'sparkling-fill'}
            size={17}
            className={busy ? 'om-busy-icon' : undefined}
          />
          <span>{t(SUBMIT_LABEL[tabId])}</span>
          {!busy && <kbd className="om-sound-kbd" aria-hidden="true">⌘↵</kbd>}
        </Button>
      </div>
    </aside>
  );
}
