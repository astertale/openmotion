// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { studioEvents } from '../../../tracking/events.ts';
import { validProperties } from '../../../tracking/core.ts';
import { BlackFridayTopBanner, HAPPYWAN_BANNER_STARTS_AT, readBlackFridayCountdown, resetBlackFridayImpression } from './BlackFridayTopBanner';
import { ExploreBlackFridayHero, resetBlackFridayHeroImpression } from './ExploreBlackFridayHero';
import { consumeExternalCheckoutPending } from './entitlementModalBus';
import campaignUi from '../i18n/campaign-ui.json';
import {
  BLACK_FRIDAY_ENDS_AT,
  BLACK_FRIDAY_HERO_ENDS_AT,
  BLACK_FRIDAY_HERO_STARTS_AT,
  BLACK_FRIDAY_STARTS_AT,
  bannerDismissedToday,
  blackFridayActive,
  blackFridayHeroActive,
  campaignPricingUrl,
  dismissBannerToday,
  resetBannerDismissal,
} from './campaignAttribution';
import { trackMotion } from './tracking';

vi.mock('./tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));
const accountSummaryHook = vi.hoisted(() => ({
  account: null as Record<string, unknown> | null,
  error: false,
}));
vi.mock('./AccountSettings', () => ({
  useAccountSummary: () => ({ account: accountSummaryHook.account, error: accountSummaryHook.error }),
}));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const tracked = () => vi.mocked(trackMotion).mock.calls.map(([event, properties]) => ({ event, properties: properties as Record<string, unknown> }));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  // Inside the campaign window unless a test moves the clock.
  accountSummaryHook.account = null;
  accountSummaryHook.error = false;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-11-25T12:00:00+08:00'));
  vi.mocked(trackMotion).mockClear();
  resetBlackFridayImpression();
  resetBlackFridayHeroImpression();
  consumeExternalCheckoutPending();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); localStorage.clear(); resetBannerDismissal(); });

const render = (node: React.ReactNode) => act(() => root.render(<I18nProvider initialLocale="zh-CN">{node}</I18nProvider>));
const params = (href: string) => new URL(href).searchParams;

it('builds a Pricing link that carries the OpenMotion entry the website keeps through checkout', () => {
  const url = new URL(campaignPricingUrl('zh-CN', 'openmotion_bf_banner', '7d1c6f4e-6a1f-4c55-9a43-0c7a4a0a8f11', new Date('2026-11-22T00:00:00Z')));
  expect(url.origin + url.pathname).toBe('https://open-design.ai/zh/pricing/');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    od_origin: 'openmotion', od_entry_source: 'openmotion_manage_subscription', od_entry_id: '7d1c6f4e-6a1f-4c55-9a43-0c7a4a0a8f11', od_entry_at: '2026-11-22T00:00:00.000Z',
    utm_source: 'openmotion', utm_medium: 'banner', utm_campaign: 'black_friday_2026',
  });
  expect(new URL(campaignPricingUrl('en', 'openmotion_header_pricing', 'x')).pathname).toBe('/pricing/');
  expect(params(campaignPricingUrl('en', 'openmotion_header_pricing', 'x')).get('utm_medium')).toBe('header');
  expect(params(campaignPricingUrl('en', 'openmotion_onetap', 'x')).get('utm_medium')).toBe('onetap');
  expect(params(campaignPricingUrl('en', 'openmotion_bf_hero', 'x')).get('utm_medium')).toBe('hero');
  expect(params(campaignPricingUrl('en', 'openmotion_bf_hero', 'x')).get('od_entry_source')).toBe('openmotion_manage_subscription');
  expect(params(campaignPricingUrl('en', 'openmotion_bf_hub', 'x')).get('utm_medium')).toBe('model_hub');
  expect(params(campaignPricingUrl('en', 'openmotion_bf_hub', 'x')).get('od_entry_source')).toBe('openmotion_manage_subscription');
});

it('reports one banner impression per page load and links the banner to WAND', async () => {
  const onClose = vi.fn();
  render(<BlackFridayTopBanner trackingPage="explore" onClose={onClose} />);
  render(<BlackFridayTopBanner trackingPage="explore" onClose={onClose} />);
  expect(tracked().filter(row => row.event === 'surface_view')).toEqual([
    { event: 'surface_view', properties: { page_name: 'explore', area: 'campaign_banner', element: 'banner', campaign_id: 'black_friday_2026', hook_id: 'bf_banner' } },
  ]);

  const link = container.querySelector<HTMLAnchorElement>('a')!;
  expect(link.getAttribute('href')).toBe('https://wand.cloud.tencent.com/');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  expect(link.textContent).toBe('WAND');

  act(() => container.querySelector<HTMLButtonElement>('button[aria-label="关闭活动 Banner"]')!.click());
  expect(tracked().at(-1)).toMatchObject({ event: 'ui_click', properties: { area: 'campaign_banner', element: 'close_banner' } });
  expect(onClose).toHaveBeenCalledOnce();
});

it('registers every reported campaign event in the closed schema', () => {
  const id = '7d1c6f4e-6a1f-4c55-9a43-0c7a4a0a8f11';
  for (const [event, properties] of [
    ['surface_view', { page_name: 'explore', area: 'campaign_banner', element: 'banner', campaign_id: 'black_friday_2026' }],
    ['ui_click', { page_name: 'explore', area: 'campaign_banner', element: 'claim_offer', campaign_id: 'black_friday_2026', entry_id: id, interaction_method: 'pointer' }],
    ['ui_click', { page_name: 'studio', area: 'campaign_banner', element: 'close_banner', campaign_id: 'black_friday_2026', interaction_method: 'keyboard' }],
    ['ui_click', { page_name: 'studio', area: 'header', element: 'open_pricing', campaign_id: 'black_friday_2026', entry_id: id, interaction_method: 'pointer' }],
  ] as const) expect(validProperties(studioEvents, event, properties)).toBe(true);
  expect(validProperties(studioEvents, 'ui_click', { page_name: 'studio', area: 'header', element: 'open_pricing', campaign_id: 'cyber_monday' })).toBe(false);
});

it('shows the campaign only inside its window', () => {
  expect(BLACK_FRIDAY_STARTS_AT).toBe(Date.parse('2026-11-21T18:00:00+08:00'));
  expect(blackFridayActive(BLACK_FRIDAY_STARTS_AT - 1)).toBe(false);
  expect(blackFridayActive(BLACK_FRIDAY_STARTS_AT)).toBe(true);
  expect(blackFridayActive(Date.parse('2026-11-25T12:00:00+08:00'))).toBe(true);
  expect(blackFridayActive(BLACK_FRIDAY_ENDS_AT - 1)).toBe(true);
  expect(blackFridayActive(BLACK_FRIDAY_ENDS_AT)).toBe(false);
  expect(params(campaignPricingUrl('en', 'openmotion_header_pricing', 'x', new Date(BLACK_FRIDAY_ENDS_AT))).has('utm_campaign')).toBe(false);
});

it('keeps a dismissed banner hidden for the rest of the local day only', () => {
  const evening = new Date(2026, 10, 25, 23, 30);
  expect(bannerDismissedToday(evening)).toBe(false);
  dismissBannerToday(evening);
  expect(bannerDismissedToday(new Date(2026, 10, 25, 23, 59))).toBe(true);
  expect(bannerDismissedToday(new Date(2026, 10, 26, 0, 1))).toBe(false);
});

it('localizes the WAND banner in every supported language', () => {
  for (const locale of ['zh-CN', 'ja', 'ko', 'de', 'fr', 'ru', 'es', 'pt-BR', 'it', 'tr'] as const) {
    const messages = campaignUi[locale];
    act(() => root.render(<I18nProvider key={locale} initialLocale={locale}><BlackFridayTopBanner trackingPage="explore" onClose={() => {}} /></I18nProvider>));
    expect(container.textContent).toContain(messages['WAND, change the world, change you']);
    expect(container.textContent).toContain('WAND');
    expect(container.querySelector('aside')!.getAttribute('aria-label')).toBe(messages['WAND campaign banner']);
  }
});

it('keeps a dismissal for the day in the page when storage is unavailable', () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  const noon = new Date(2026, 10, 25, 12);
  dismissBannerToday(noon);
  expect(bannerDismissedToday(noon)).toBe(true);
  expect(bannerDismissedToday(new Date(2026, 10, 26, 9))).toBe(false);
  setItem.mockRestore();
});

it('repeats a 12-hour countdown anchored at 2026-11-21 18:00 +08:00 and expires after 2027-01-01 23:59:59 +08:00', async () => {
  expect(readBlackFridayCountdown(Date.parse('2026-11-21T18:00:00+08:00'))).toEqual({
    hours: '11', minutes: '59', seconds: '59', datetime: 'PT11H59M59S',
  });
  expect(readBlackFridayCountdown(Date.parse('2026-11-22T00:00:00+08:00'))).toEqual({
    hours: '05', minutes: '59', seconds: '59', datetime: 'PT05H59M59S',
  });
  expect(readBlackFridayCountdown(Date.parse('2026-11-22T05:59:59+08:00'))).toEqual({
    hours: '00', minutes: '00', seconds: '00', datetime: 'PT00H00M00S',
  });
  expect(readBlackFridayCountdown(Date.parse('2026-11-22T06:00:00+08:00'))).toEqual({
    hours: '11', minutes: '59', seconds: '59', datetime: 'PT11H59M59S',
  });
  expect(readBlackFridayCountdown(Date.parse('2026-11-22T18:00:00+08:00'))).toEqual({
    hours: '11', minutes: '59', seconds: '59', datetime: 'PT11H59M59S',
  });
  expect(readBlackFridayCountdown(Date.parse('2027-01-01T18:00:00+08:00'))).toEqual({
    hours: '05', minutes: '59', seconds: '59', datetime: 'PT05H59M59S',
  });
  expect(readBlackFridayCountdown(Date.parse('2027-01-01T23:59:59+08:00'))).toEqual({
    hours: '00', minutes: '00', seconds: '00', datetime: 'PT00H00M00S',
  });

  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(Date.parse('2027-01-01T23:59:58+08:00'));
  const onExpire = vi.fn();
  render(<BlackFridayTopBanner trackingPage="explore" onClose={() => {}} onExpire={onExpire} />);

  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(onExpire).not.toHaveBeenCalled();

  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(onExpire).toHaveBeenCalledOnce();
});

it('retires the Explore Black Friday hero takeover permanently', () => {
  expect(BLACK_FRIDAY_HERO_STARTS_AT).toBe(Date.parse('2026-11-25T20:00:00+08:00'));
  expect(BLACK_FRIDAY_HERO_ENDS_AT).toBe(Date.parse('2026-12-09T00:00:00+08:00'));
  expect(blackFridayHeroActive(BLACK_FRIDAY_HERO_STARTS_AT - 1)).toBe(false);
  expect(blackFridayHeroActive(BLACK_FRIDAY_HERO_STARTS_AT)).toBe(false);
  expect(blackFridayHeroActive(Date.parse('2026-12-10T12:00:00+08:00'))).toBe(false);
  expect(blackFridayHeroActive(BLACK_FRIDAY_ENDS_AT - 1)).toBe(false);
});

it('localizes the Explore Black Friday hero across all 10 non-English locales with script-aware layout hooks', () => {
  vi.setSystemTime(BLACK_FRIDAY_HERO_STARTS_AT);
  for (const locale of ['zh-CN', 'ja', 'ko', 'de', 'fr', 'ru', 'es', 'pt-BR', 'it', 'tr'] as const) {
    const messages = campaignUi[locale];
    act(() => root.render(<I18nProvider key={locale} initialLocale={locale}><ExploreBlackFridayHero /></I18nProvider>));
    const section = container.querySelector('section[data-bf-hero]')!;
    expect(section.getAttribute('aria-label')).toBe(messages['Black Friday flagship image 7 days unlimited hero']);
    expect(section.getAttribute('data-script')).toBe(locale === 'zh-CN' ? 'zh' : (locale === 'ja' || locale === 'ko') ? 'cjk' : 'latin');
    expect(container.textContent).toContain(messages['Flagship Image · 7 Days Unlimited']);
    expect(container.textContent).toContain(messages['Claim 50% Off']);
    expect(container.textContent).toContain(messages['Annual Pro & Max']);
    expect(container.textContent).toContain(messages['API Supported']);
    expect(container.textContent).toContain(messages['Up to 50% off annual']);
  }
});

it('reports ExploreBlackFridayHero impression once per page load, bf_hero CTA click with utm_medium=hero, and marks checkout return', async () => {
  vi.setSystemTime(BLACK_FRIDAY_HERO_STARTS_AT);
  render(<ExploreBlackFridayHero />);
  render(<ExploreBlackFridayHero />);
  expect(tracked().filter(row => row.event === 'surface_view')).toEqual([
    { event: 'surface_view', properties: { page_name: 'explore', area: 'campaign_banner', element: 'banner', campaign_id: 'black_friday_2026', hook_id: 'bf_hero' } },
  ]);

  const cta = container.querySelector<HTMLAnchorElement>('a[href*="pricing"]')!;
  cta.addEventListener('click', event => event.preventDefault());
  const heroEntryId = params(cta.href).get('od_entry_id');
  expect(params(cta.href).get('od_entry_source')).toBe('openmotion_manage_subscription');
  expect(params(cta.href).get('utm_medium')).toBe('hero');

  await act(async () => { cta.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(tracked().find(row => row.event === 'ui_click')?.properties).toMatchObject({
    page_name: 'explore',
    area: 'campaign_banner',
    element: 'claim_offer',
    campaign_id: 'black_friday_2026',
    hook_id: 'bf_hero',
    entry_id: heroEntryId,
  });
  expect(params(cta.href).get('od_entry_id')).not.toBe(heroEntryId);
  expect(consumeExternalCheckoutPending()).toEqual({ hookId: 'bf_hero', entryId: heroEntryId });

  for (const row of tracked()) {
    expect(validProperties(studioEvents, row.event, row.properties), JSON.stringify(row)).toBe(true);
  }
});

it('keeps WAND banner and Explore hero links opening in _blank in desktop app', () => {
  window.__OPENMOTION_HOST__ = {
    info: async () => ({
      hostKind: 'desktop',
      shellVersion: '0.2.2',
      contractVersion: '1.0',
      platform: 'darwin',
      arch: 'arm64',
      releaseChannel: 'stable',
      isPackaged: true,
    }),
    capabilities: async () => [],
    invoke: async () => ({ ok: true, data: {} }),
    subscribe: () => () => {},
  };
  try {
    render(<BlackFridayTopBanner trackingPage="explore" onClose={() => {}} />);
    const bannerCta = container.querySelector<HTMLAnchorElement>('a[href="https://wand.cloud.tencent.com/"]');
    expect(bannerCta?.getAttribute('target')).toBe('_blank');
    expect(bannerCta?.getAttribute('rel')).toBe('noopener noreferrer');

    vi.setSystemTime(BLACK_FRIDAY_HERO_STARTS_AT);
    render(<ExploreBlackFridayHero />);
    const heroCta = container.querySelector<HTMLAnchorElement>('a[href*="pricing"]');
    expect(heroCta?.getAttribute('target')).toBe('_blank');
    expect(heroCta?.getAttribute('rel')).toBe('noopener noreferrer');
  } finally {
    delete window.__OPENMOTION_HOST__;
  }
});

it('shows the WAND top banner copy with the WAND link and hides the banner for signed-in Ultra accounts', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(HAPPYWAN_BANNER_STARTS_AT);
    render(<BlackFridayTopBanner trackingPage="explore" onClose={() => {}} />);
    expect(container.querySelector('[data-bf-top-banner="true"]')).not.toBeNull();
    expect(container.textContent).toContain('WAND，改变世界，改变你');
    expect(container.textContent).not.toContain('年终狂欢');
    const link = container.querySelector<HTMLAnchorElement>('a')!;
    expect(link.textContent).toBe('WAND');
    expect(link.getAttribute('href')).toBe('https://wand.cloud.tencent.com/');

    accountSummaryHook.account = { state: 'signed-in', plan: 'ultra_annual', billingUnavailable: false };
    render(<BlackFridayTopBanner trackingPage="explore" onClose={() => {}} />);
    expect(container.querySelector('[data-bf-top-banner="true"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
