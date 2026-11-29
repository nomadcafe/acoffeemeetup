import { useState } from 'react';
import { useI18n } from '../context/I18nContext';
import { useNavigate } from '../hooks/usePathname';
import { buildLocalizedPathname } from '../i18n/detectLocale';
import { track } from '../utils/analytics';
import { writeMeetupKey } from '../utils/meetupKey';
import styles from './InviteLinkButton.module.css';

interface Props {
  /** 2 or 3 — follows whether the form has the third person open. */
  size: 2 | 3;
  /** The organizer's own "A" address, if typed: it becomes their entry. */
  origin: string;
  disabled?: boolean;
}

/**
 * "Don't know their address?" — creates a group invite link (`/m/<id>`)
 * where each person adds their own starting point, and takes the
 * organizer there to share it.
 */
export function InviteLinkButton({ size, origin, disabled }: Props) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const onClick = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const r = await fetch('/api/meetups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ size, origin: origin.trim() || undefined, locale }),
      });
      const j = (await r.json().catch(() => ({}))) as { id?: string; key?: string | null };
      if (!r.ok || !j.id) {
        setFailed(true);
        return;
      }
      if (j.key) writeMeetupKey(j.id, j.key);
      track('meetup_created', { size, withOrigin: !!origin.trim() });
      navigate(buildLocalizedPathname(`/m/${j.id}`, locale));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.wrap}>
      <button
        type="button"
        className={styles.button}
        onClick={() => void onClick()}
        disabled={disabled || busy}
      >
        {busy ? t('invite.creating') : t('invite.button')}
      </button>
      <p className={styles.hint} role={failed ? 'alert' : undefined}>
        {failed ? t('invite.failed') : t('invite.hint')}
      </p>
    </div>
  );
}
