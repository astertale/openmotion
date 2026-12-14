import { useEffect, type MouseEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { useI18n } from '../i18n/I18n';
import styles from './BlackFridayTopBanner.module.css';
import { useAccountSummary } from './AccountSettings';
import { BLACK_FRIDAY_CAMPAIGN, COUNTDOWN_CYCLE_SECONDS, blackFridayActive, readBlackFridayCountdown } from './campaignAttribution';
import type { CreativePage } from './exploreTracking';
import { trackMotion } from './tracking';

export { COUNTDOWN_CYCLE_SECONDS, readBlackFridayCountdown };

/** Official WAND site behind the top banner link. */
export const WAND_BANNER_URL = 'https://wand.cloud.tencent.com/';

/** Legacy Happywan rollout timestamp export preserved for compatibility. */
export const HAPPYWAN_BANNER_STARTS_AT = Date.parse('2026-12-08T00:10:00+08:00');
export const happywanBannerActive = (now = Date.now()) => now >= HAPPYWAN_BANNER_STARTS_AT;

function isUltraPlanTier(plan: string | null | undefined): boolean {
  const raw = plan?.trim().toLowerCase();
  if (!raw) return false;
  const base = raw.replace(/[-_\s]*(annual|yearly|year|monthly|month)$/i, '');
  return base === 'ultra' || base === 'go_ultra' || base === 'go-ultra';
}

// One impression per page load: the banner remounts when the workspace frame does, which is not a new view.
let impressionReported = false;
/** Test hook: start a fresh page load. */
export function resetBlackFridayImpression() { impressionReported = false; }

/** `onClose` is the visitor's dismissal; `onExpire` hides the banner when the campaign window ends while the page is open. */
export function BlackFridayTopBanner({ onClose, onExpire, trackingPage }: { onClose: () => void; onExpire?: () => void; trackingPage: CreativePage }) {
  const { t } = useI18n();
  const { account } = useAccountSummary();
  const isUltra = account?.state === 'signed-in' && !account.billingUnavailable && isUltraPlanTier(account.plan);

  useEffect(() => {
    if (isUltra || impressionReported) return;
    impressionReported = true;
    void trackMotion('surface_view', { page_name: trackingPage, area: 'campaign_banner', element: 'banner', campaign_id: BLACK_FRIDAY_CAMPAIGN, hook_id: 'bf_banner' });
  }, [isUltra, trackingPage]);

  useEffect(() => {
    if (isUltra) return;
    let timer: number | undefined;
    const stopTimer = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const tick = () => {
      if (document.hidden) {
        stopTimer();
        return;
      }
      if (!blackFridayActive()) {
        stopTimer();
        onExpire?.();
      }
    };
    if (!document.hidden) {
      timer = window.setInterval(tick, 1000);
    }
    document.addEventListener('visibilitychange', tick);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', tick);
    };
  }, [isUltra, onExpire]);

  if (isUltra) return null;

  const method = (event: MouseEvent) => event.detail === 0 ? 'keyboard' as const : 'pointer' as const;
  function close(event: MouseEvent) {
    void trackMotion('ui_click', { page_name: trackingPage, area: 'campaign_banner', element: 'close_banner', campaign_id: BLACK_FRIDAY_CAMPAIGN, interaction_method: method(event) });
    onClose();
  }

  return (
    <aside className={styles.banner} data-bf-top-banner="true" aria-label={t('WAND campaign banner')}>
      <div className={styles.content}>
        <p className={styles.offer}>
          <b>{t('WAND, change the world, change you')}</b>
        </p>
        <a className={styles.cta} href={WAND_BANNER_URL} target="_blank" rel="noopener noreferrer">
          WAND
        </a>
      </div>

      <Button variant="plain" className={styles.close} type="button" aria-label={t('Close campaign banner')} onClick={close}>
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="m5 5 10 10M15 5 5 15" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      </Button>
    </aside>
  );
}
