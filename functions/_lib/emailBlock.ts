import { eq, inArray } from 'drizzle-orm';
import type { Db } from './db';
import { blockedEmails } from './db/schema';

/**
 * Canonical form of an address for abuse checks (blocklist, per-inbox
 * rate limits) — NOT for storage or sending. Collapses the aliases a
 * single inbox answers to, so `A.B+x@googlemail.com` and `ab@gmail.com`
 * count as one:
 *   - lowercase + trim
 *   - drop a `+tag` on any domain (Gmail, Outlook, iCloud, Fastmail… all
 *     deliver plus-addresses to the base inbox; for the rare host that
 *     doesn't, merging two inboxes only makes a limit slightly stricter)
 *   - Gmail only: drop dots and fold googlemail.com → gmail.com
 */
export function normalizeEmail(email: string): string {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at <= 0) return e;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1).replace(/\.+$/, '');
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

/** Blocklist keys that would match this address: the normalized address
 *  itself, plus `@domain` for whole-domain blocks. */
function candidateKeys(email: string): string[] {
  const n = normalizeEmail(email);
  const at = n.lastIndexOf('@');
  return at > 0 ? [n, n.slice(at)] : [n];
}

/** Which rule blocks this address, if any — exact address wins over domain. */
export async function findEmailBlock(
  db: Db,
  email: string,
): Promise<{ value: string; reason: string | null } | null> {
  const keys = candidateKeys(email);
  const rows = await db
    .select({ value: blockedEmails.value, reason: blockedEmails.reason })
    .from(blockedEmails)
    .where(inArray(blockedEmails.value, keys));
  return rows.find((r) => r.value === keys[0]) ?? rows[0] ?? null;
}

export async function isEmailBlocked(db: Db, email: string): Promise<boolean> {
  return (await findEmailBlock(db, email)) !== null;
}

/** Block one address (normalized). Idempotent — re-blocking keeps the
 *  original row and reason. */
export async function blockEmail(
  db: Db,
  email: string,
  reason: string,
  userId?: string,
): Promise<void> {
  await db
    .insert(blockedEmails)
    .values({ value: normalizeEmail(email), reason, userId: userId ?? null, createdAt: new Date() })
    .onConflictDoNothing();
}

/** Remove an exact-address block. Domain blocks are left alone. */
export async function unblockEmail(db: Db, email: string): Promise<void> {
  await db.delete(blockedEmails).where(eq(blockedEmails.value, normalizeEmail(email)));
}
