import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useI18n } from '../context/I18nContext';
import { useAddressAutocomplete } from '../hooks/useAddressAutocomplete';
import { buildLocalizedPathname } from '../i18n/detectLocale';
import { track } from '../utils/analytics';
import { PARTY_COLORS } from '../utils/partyColors';
import { meetupKeyHeaders, writeMeetupKey } from '../utils/meetupKey';
import { shareLink } from '../utils/shareLink';
import { AddressField } from './LocationInput';
import styles from './MeetupPage.module.css';

interface MeetupView {
  id: string;
  size: number;
  expiresAt: number;
  expired: boolean;
  participants: { name: string; origin: string; isYou: boolean }[];
}

type Phase =
  | { kind: 'loading' }
  | { kind: 'ready'; data: MeetupView }
  | { kind: 'error'; message: string };

const PARTY_KEYS = ['a', 'b', 'c'] as const;
const POLL_MS = 10_000;

type FetchResult = { kind: 'ok'; data: MeetupView } | { kind: 'gone' } | { kind: 'failed' };

async function fetchMeetup(id: string): Promise<FetchResult> {
  try {
    const r = await fetch(`/api/meetups/${encodeURIComponent(id)}`, { headers: meetupKeyHeaders(id) });
    if (r.status === 404) return { kind: 'gone' };
    if (!r.ok) return { kind: 'failed' };
    return { kind: 'ok', data: (await r.json()) as MeetupView };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * Group invite page (`/m/<id>`). Each person opens the shared link and
 * adds where they're coming from; once two or more are in, anyone can
 * jump to the normal search with those starting points. The page polls
 * while open so the organizer sees friends arrive without refreshing.
 */
export function MeetupPage({ id }: { id: string }) {
  const { t, locale } = useI18n();
  const homeHref = buildLocalizedPathname('/', locale);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [editing, setEditing] = useState(false);

  /* A failed poll keeps the last good state; only the first load shows
   * the error. 'gone' (404) always replaces it. */
  const apply = useCallback(
    (res: FetchResult) => {
      if (res.kind === 'ok') setPhase({ kind: 'ready', data: res.data });
      else if (res.kind === 'gone') setPhase({ kind: 'error', message: t('meetup.notFound') });
      else
        setPhase((p) => (p.kind === 'ready' ? p : { kind: 'error', message: t('meetup.loadFailed') }));
    },
    [t],
  );

  useEffect(() => {
    let cancelled = false;
    fetchMeetup(id).then((res) => {
      if (!cancelled) apply(res);
    });
    return () => {
      cancelled = true;
    };
  }, [id, apply]);

  // Poll while the group is still filling and the tab is visible.
  const data = phase.kind === 'ready' ? phase.data : null;
  const stillFilling = !!data && !data.expired && data.participants.length < data.size;
  useEffect(() => {
    if (!stillFilling || editing) return;
    let cancelled = false;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      fetchMeetup(id).then((res) => {
        if (!cancelled) apply(res);
      });
    };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [id, stillFilling, editing, apply]);

  return (
    <div className={styles.app}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <a className={styles.logo} href={homeHref}>ACoffee</a>
        </div>
      </header>
      <main className={styles.main}>
        {phase.kind === 'loading' ? (
          <section className={styles.card} aria-busy="true">
            <p className={styles.lead}>…</p>
          </section>
        ) : phase.kind === 'error' ? (
          <section className={styles.card}>
            <div className={styles.errorBox}>
              <div className={styles.errorEmoji} aria-hidden>☕</div>
              <p>{phase.message}</p>
              <a className={styles.errorCta} href={homeHref}>{t('proposal.goHome')}</a>
            </div>
          </section>
        ) : (
          <MeetupCard
            data={phase.data}
            editing={editing}
            setEditing={setEditing}
            onChange={(next) => setPhase({ kind: 'ready', data: next })}
          />
        )}
      </main>
    </div>
  );
}

interface CardProps {
  data: MeetupView;
  editing: boolean;
  setEditing: (v: boolean) => void;
  onChange: (next: MeetupView) => void;
}

function MeetupCard({ data, editing, setEditing, onChange }: CardProps) {
  const { t, locale } = useI18n();
  const joined = data.participants.length;
  const mine = data.participants.find((p) => p.isYou) ?? null;
  const full = joined >= data.size;

  if (data.expired) {
    return (
      <section className={styles.card}>
        <div className={styles.errorBox}>
          <div className={styles.errorEmoji} aria-hidden>☕</div>
          <p>{t('meetup.expired')}</p>
        </div>
      </section>
    );
  }

  const showForm = editing || (!mine && !full);

  const goSearch = () => {
    const params = new URLSearchParams();
    data.participants.slice(0, 3).forEach((p, i) => params.set(PARTY_KEYS[i], p.origin));
    track('meetup_group_search', { size: data.size, joined });
    // Full load: the home search reads ?a=&b=&c= once, when it mounts.
    window.location.assign(`${buildLocalizedPathname('/', locale)}?${params.toString()}`);
  };

  return (
    <section className={styles.card}>
      <p className={styles.lead}>{t('meetup.lead')}</p>
      <h1 className={styles.title}>{t('meetup.title')}</h1>
      <p className={styles.progress} aria-live="polite">
        {t('meetup.progress', { joined, size: data.size })}
      </p>

      <ol className={styles.slots}>
        {Array.from({ length: data.size }, (_, i) => {
          const p = data.participants[i];
          const color = PARTY_COLORS[PARTY_KEYS[i]];
          return (
            <li key={i} className={p ? styles.slot : `${styles.slot} ${styles.slotEmpty}`}>
              <span
                className={styles.marker}
                style={p ? { backgroundColor: color } : { borderColor: color, color }}
                aria-hidden
              >
                {PARTY_KEYS[i].toUpperCase()}
              </span>
              {p ? (
                <span className={styles.slotBody}>
                  <span className={styles.slotName}>
                    {p.name || t('meetup.person', { n: i + 1 })}
                    {p.isYou ? <span className={styles.youBadge}>{t('meetup.you')}</span> : null}
                  </span>
                  <span className={styles.slotOrigin}>{p.origin}</span>
                </span>
              ) : (
                <span className={styles.slotWaiting}>{t('meetup.waiting')}</span>
              )}
              {p?.isYou && !editing ? (
                <button type="button" className={styles.linkBtn} onClick={() => setEditing(true)}>
                  {t('meetup.edit')}
                </button>
              ) : null}
            </li>
          );
        })}
      </ol>

      {showForm ? (
        <JoinForm
          id={data.id}
          initial={mine}
          onSaved={(next) => {
            setEditing(false);
            onChange(next);
          }}
          onCancel={editing ? () => setEditing(false) : null}
        />
      ) : null}

      {!showForm && !full && mine ? <ShareRow id={data.id} /> : null}
      {!mine && full ? <p className={styles.note}>{t('meetup.full')}</p> : null}

      {joined >= 2 ? (
        <button
          type="button"
          className={full ? styles.btnPrimary : styles.btnSecondary}
          onClick={goSearch}
          disabled={editing}
        >
          {full ? t('meetup.find') : t('meetup.findPartial')}
        </button>
      ) : !showForm ? (
        <p className={styles.note}>{t('meetup.needTwo')}</p>
      ) : null}

      <p className={styles.note}>{t('meetup.note')}</p>
    </section>
  );
}

interface JoinFormProps {
  id: string;
  initial: { name: string; origin: string } | null;
  onSaved: (next: MeetupView) => void;
  onCancel: (() => void) | null;
}

function JoinForm({ id, initial, onSaved, onCancel }: JoinFormProps) {
  const { t, locale } = useI18n();
  const [name, setName] = useState(initial?.name ?? '');
  const [origin, setOrigin] = useState(initial?.origin ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const originRef = useRef<HTMLInputElement | null>(null);
  const auto = useAddressAutocomplete(locale === 'zh' ? 'zh-CN' : locale);

  const send = async (method: 'POST' | 'DELETE') => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/meetups/${encodeURIComponent(id)}`, {
        method,
        headers: { 'content-type': 'application/json', ...meetupKeyHeaders(id) },
        body: method === 'POST' ? JSON.stringify({ name, origin, locale }) : undefined,
      });
      const j = (await r.json().catch(() => ({}))) as {
        key?: string | null;
        meetup?: MeetupView;
        error?: string;
      };
      if (!r.ok || !j.meetup) {
        setError(j.error ?? t('meetup.saveFailed'));
        return;
      }
      writeMeetupKey(id, j.key ?? null);
      if (method === 'POST' && !initial) track('meetup_joined', { joined: j.meetup.participants.length });
      onSaved(j.meetup);
    } catch {
      setError(t('meetup.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!origin.trim()) {
      originRef.current?.focus();
      return;
    }
    void send('POST');
  };

  return (
    <form className={styles.form} onSubmit={onSubmit}>
      <div className={styles.fields}>
        <div className={styles.fieldRow}>
          <label className={styles.fieldLabel} htmlFor="meetupName">{t('meetup.nameLabel')}</label>
          <input
            id="meetupName"
            className={styles.fieldInput}
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('meetup.namePlaceholder')}
            autoComplete="given-name"
            disabled={busy}
          />
        </div>
        <div className={styles.fieldRow}>
          <AddressField
            id="meetupOrigin"
            inputRef={originRef}
            label={t('meetup.originLabel')}
            placeholder={t('meetup.originPlaceholder')}
            value={origin}
            onChange={setOrigin}
            disabled={busy}
            autocomplete={auto}
          />
        </div>
      </div>
      <p className={styles.privacy}>{t('meetup.privacy')}</p>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      <button type="submit" className={styles.btnPrimary} disabled={busy || !origin.trim()}>
        {busy ? t('meetup.saving') : initial ? t('meetup.save') : t('meetup.join')}
      </button>
      {onCancel ? (
        <div className={styles.formActions}>
          <button type="button" className={styles.linkBtn} onClick={onCancel} disabled={busy}>
            {t('meetup.cancelEdit')}
          </button>
          <button type="button" className={styles.linkBtnDanger} onClick={() => void send('DELETE')} disabled={busy}>
            {t('meetup.remove')}
          </button>
        </div>
      ) : null}
    </form>
  );
}

function ShareRow({ id }: { id: string }) {
  const { t, locale } = useI18n();
  const [flash, setFlash] = useState<string | null>(null);

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 2500);
    return () => window.clearTimeout(timer);
  }, [flash]);

  const onShare = async () => {
    const url = `${window.location.origin}${buildLocalizedPathname(`/m/${id}`, locale)}`;
    const result = await shareLink({ title: t('meetup.shareTitle'), text: t('meetup.shareText'), url });
    if (result === 'shared') setFlash(t('meetup.shared'));
    else if (result === 'copied') setFlash(t('meetup.copied'));
    if (result !== 'cancelled') track('meetup_link_shared', { result });
  };

  return (
    <button type="button" className={styles.btnShare} onClick={() => void onShare()}>
      {flash ?? t('meetup.share')}
    </button>
  );
}
