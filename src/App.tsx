import { lazy, Suspense, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { AppProvider, useApp } from './context/AppContext';
import { LOCATION_SYNC_EVENT } from './i18n/locationSync';
import { useI18n } from './context/I18nContext';
import { LocationInput } from './components/LocationInput';
import { SkipToContent } from './components/SkipToContent';
import { UpdateToast } from './components/UpdateToast';
import { AgentModeChips } from './components/AgentModeChips';
import { SearchFilters } from './components/SearchFilters';
import { CoffeeShopList } from './components/CoffeeShopList';
import { LanguageSwitcher } from './components/LanguageSwitcher';
import { GithubLink } from './components/GithubLink';
import { AccountMenu } from './components/AccountMenu';
import { SyncIndicator } from './components/SyncIndicator';
import { SavedPlacesMenu } from './components/SavedPlacesMenu';
import { VisitedPlacesMenu } from './components/VisitedPlacesMenu';
import { SiteBottomNav } from './components/SiteBottomNav';
import { HeaderNavLinks } from './components/HeaderNavLinks';
import { BottomSheet } from './components/BottomSheet';
import { AppHero, HeroQuickStarts } from './components/AppHero';
import { CoffeeNudge } from './components/CoffeeNudge';
import { GoogleNetworkBanner } from './components/GoogleNetworkBanner';
import { StreakReminder } from './components/StreakReminder';
import { usePathname } from './hooks/usePathname';
import { useInterceptInternalLinks } from './hooks/useInterceptInternalLinks';
import { buildLocalizedPathname, stripLocalePrefix } from './i18n/detectLocale';
import { isUpdatesPath } from './i18n/changelog';
import {
  isAccountPath,
  isAccountSetupPath,
  isBookingCancelPath,
  isBookingConfirmPath,
  isBookingsPath,
  isPassportPath,
  matchProfileUsername,
  matchProposalId,
  matchMeetupId,
} from './routes';
import { useTrackPageViews } from './utils/analytics';
import './App.css';

/**
 * Reload once when a dynamic chunk fails to load — almost always means the
 * tab was opened before the latest deploy and the hashed file is gone. The
 * session flag stops us from looping if the failure is something else.
 */
function reloadOnChunkError<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((err) => {
    const flag = 'ac:reloaded-for-chunk-error';
    if (typeof sessionStorage !== 'undefined' && !sessionStorage.getItem(flag)) {
      sessionStorage.setItem(flag, '1');
      window.location.reload();
    }
    throw err;
  });
}

const Map = lazy(() =>
  reloadOnChunkError(import('./components/Map').then((m) => ({ default: m.Map }))),
);
const UpdateLogPage = lazy(() =>
  reloadOnChunkError(
    import('./components/UpdateLogPage').then((m) => ({ default: m.UpdateLogPage })),
  ),
);
const PassportPage = lazy(() =>
  reloadOnChunkError(
    import('./components/PassportPage').then((m) => ({ default: m.PassportPage })),
  ),
);
const AccountPage = lazy(() =>
  reloadOnChunkError(
    import('./components/AccountPage').then((m) => ({ default: m.AccountPage })),
  ),
);
const AccountSetupPage = lazy(() =>
  reloadOnChunkError(
    import('./components/AccountSetupPage').then((m) => ({ default: m.AccountSetupPage })),
  ),
);
const BookingsPage = lazy(() =>
  reloadOnChunkError(
    import('./components/BookingsPage').then((m) => ({ default: m.BookingsPage })),
  ),
);
const CancelBookingPage = lazy(() =>
  reloadOnChunkError(
    import('./components/CancelBookingPage').then((m) => ({ default: m.CancelBookingPage })),
  ),
);
const ConfirmBookingPage = lazy(() =>
  reloadOnChunkError(
    import('./components/ConfirmBookingPage').then((m) => ({ default: m.ConfirmBookingPage })),
  ),
);
const ProposalPage = lazy(() =>
  reloadOnChunkError(
    import('./components/ProposalPage').then((m) => ({ default: m.ProposalPage })),
  ),
);
const MeetupPage = lazy(() =>
  reloadOnChunkError(
    import('./components/MeetupPage').then((m) => ({ default: m.MeetupPage })),
  ),
);
const PublicProfilePage = lazy(() =>
  reloadOnChunkError(
    import('./components/PublicProfilePage').then((m) => ({ default: m.PublicProfilePage })),
  ),
);

function AppShell() {
  const { t, locale } = useI18n();
  const { midpoint, isLoading, clearSearch } = useApp();
  const homeHref = buildLocalizedPathname('/', locale);

  // Tapping the logo from a results view rewrites the URL via SPA pushState
  // but leaves AppContext's search state alone, so the page would visually
  // freeze on the old results. Reset search state when the URL lands on the
  // home path with no a/b/near params.
  //
  // midpoint goes through a ref (not deps) on purpose: the search functions
  // call setMidpoint() *before* their internal replaceState updates the URL.
  // If midpoint were a dep we'd race that gap and wipe the freshly-set
  // midpoint while ?near= / ?a&b= aren't in the URL yet. The LOCATION_SYNC
  // event isn't fired by replaceState (only pushState dispatches it), so the
  // listener never sees the search's internal URL update — exactly what we
  // want. Mount-time check still handles cross-page nav (e.g. /passport → /).
  const midpointRef = useRef(midpoint);
  useEffect(() => {
    midpointRef.current = midpoint;
  }, [midpoint]);
  useEffect(() => {
    function checkAndClear() {
      const params = new URLSearchParams(window.location.search);
      const hasSearchParams = params.has('a') || params.has('b') || params.has('near');
      if (!hasSearchParams && midpointRef.current) {
        clearSearch();
      }
    }
    checkAndClear();
    window.addEventListener(LOCATION_SYNC_EVENT, checkAndClear);
    return () => window.removeEventListener(LOCATION_SYNC_EVENT, checkAndClear);
  }, [clearSearch]);

  // Pre-search (no midpoint, no in-flight search): skip the map and the
  // BottomSheet entirely. Until there's something to show on the map it's
  // just a giant grey rectangle either squashed under the hero (mobile) or
  // sitting empty next to the form (desktop). Both layouts get a clean
  // hero + centered form instead. Once a search starts or resolves, we
  // flip to the map + sheet layout: mobile gets the Google-Maps-style
  // full-bleed map + overlapping sheet, desktop gets sidebar + map.
  const showMapLayout = !!midpoint || isLoading;
  const useInlinePreSearch = !showMapLayout;

  return (
    <div className="app">
      <SkipToContent />
      <header className="header">
        <div className="headerInner">
          <a className="logo" href={homeHref} aria-label={t('app.logoAlt')}>
            <span className="logoWordmark">ACoffee</span>
          </a>
          <HeaderNavLinks />
          <div className="headerAside headerAsideBar">
            <VisitedPlacesMenu />
            <SavedPlacesMenu />
            <LanguageSwitcher />
            <GithubLink />
            {import.meta.env.VITE_AUTH_ENABLED === 'true' && (
              <>
                <SyncIndicator />
                <AccountMenu />
              </>
            )}
          </div>
        </div>
      </header>

      <AppHero />

      <GoogleNetworkBanner />
      <CoffeeNudge />
      <StreakReminder />

      <main
        id="content"
        tabIndex={-1}
        className={useInlinePreSearch ? 'main mainInline' : 'main'}
      >
        {useInlinePreSearch ? (
          <aside className="sidebar sidebarInline">
            <LocationInput inlineFilters />
            <HeroQuickStarts />
            <AgentModeChips />
            <CoffeeShopList />
          </aside>
        ) : (
          <>
            <section className="map-section">
              <Suspense fallback={<div className="mapFallback" aria-hidden="true" />}>
                <Map />
              </Suspense>
            </section>

            <BottomSheet>
              <aside className="sidebar">
                <LocationInput />
                <SearchFilters />
                <CoffeeShopList />
              </aside>
            </BottomSheet>
          </>
        )}
      </main>
      <SiteBottomNav />
    </div>
  );
}

function AppRoute() {
  const pathname = usePathname();
  useTrackPageViews(pathname);
  useInterceptInternalLinks();
  const logicalPath = stripLocalePrefix(pathname);

  let body: ReactNode;
  // Routes that use the Maps SDK: the home search, the passport map, and
  // the café/address autocomplete on /account and /bookings. Everything
  // else (notably public profiles) skips the SDK download entirely.
  let loadMaps = false;
  if (isUpdatesPath(logicalPath)) {
    body = (
      <>
        <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
          <UpdateLogPage />
        </Suspense>
        <SiteBottomNav />
      </>
    );
  } else if (isPassportPath(logicalPath)) {
    loadMaps = true;
    body = (
      <>
        <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
          <PassportPage />
        </Suspense>
        <SiteBottomNav />
      </>
    );
  } else if (isAccountSetupPath(logicalPath)) {
    /* Wizard route — checked BEFORE the generic /account branch so
     * /account/setup hits the lighter setup chrome (no SiteBottomNav,
     * no full TOC). */
    body = (
      <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
        <AccountSetupPage />
      </Suspense>
    );
  } else if (isAccountPath(logicalPath)) {
    loadMaps = true;
    body = (
      <>
        <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
          <AccountPage />
        </Suspense>
        <SiteBottomNav />
      </>
    );
  } else if (isBookingsPath(logicalPath)) {
    loadMaps = true;
    body = (
      <>
        <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
          <BookingsPage />
        </Suspense>
        <SiteBottomNav />
      </>
    );
  } else if (isBookingCancelPath(logicalPath)) {
    body = (
      <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
        <CancelBookingPage />
      </Suspense>
    );
  } else if (isBookingConfirmPath(logicalPath)) {
    body = (
      <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
        <ConfirmBookingPage />
      </Suspense>
    );
  } else if (matchProposalId(logicalPath) != null) {
    const pid = matchProposalId(logicalPath)!;
    body = (
      <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
        <ProposalPage id={pid} />
      </Suspense>
    );
  } else if (matchMeetupId(logicalPath) != null) {
    // Maps SDK for the starting-point autocomplete.
    loadMaps = true;
    const mid = matchMeetupId(logicalPath)!;
    body = (
      <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
        <MeetupPage id={mid} />
      </Suspense>
    );
  } else if (matchProfileUsername(logicalPath) != null) {
    const username = matchProfileUsername(logicalPath)!;
    body = (
      <>
        <Suspense fallback={<div className="routeFallback" aria-hidden="true" />}>
          <PublicProfilePage username={username} />
        </Suspense>
        <SiteBottomNav />
      </>
    );
  } else {
    loadMaps = true;
    body = <AppShell />;
  }

  // AppProvider wraps every route so PassportPage / UpdateLogPage can share
  // visitedShops + (when auth flag is on) the cloud-sync layer with AppShell.
  // UpdateToast is rendered as a sibling so the "new version" pill shows
  // on whatever route the user happens to be looking at when the SW
  // detects an update (rather than only on home).
  return (
    <AppProvider loadMaps={loadMaps}>
      {body}
      <UpdateToast />
    </AppProvider>
  );
}

export default function App() {
  return <AppRoute />;
}
