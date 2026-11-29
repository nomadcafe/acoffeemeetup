import { and, asc, eq, isNull } from 'drizzle-orm';
import { Resend } from 'resend';
import { cleanProfileText, profileTextIssue } from '../../src/utils/profileText';
import type { AuthEnv } from './auth';
import { getDb, type Db } from './db';
import { meetupParticipants, meetups, user } from './db/schema';
import { sendEmail } from './sendEmail';

/**
 * Shared logic for group invite links (`/m/<id>`): the view shape, input
 * cleaning, and the one-time "everyone's in" email. Endpoints live in
 * functions/api/meetups/.
 */

export const MEETUP_TTL_MS = 7 * 24 * 60 * 60_000;
export const NAME_MAX = 40;
export const ORIGIN_MAX = 200;

/** Header carrying the participant's secret. A header rather than a query
 *  param so it never lands in access logs or the Referer. */
export const PARTICIPANT_KEY_HEADER = 'x-meetup-key';

export interface MeetupView {
  id: string;
  size: number;
  expiresAt: number;
  expired: boolean;
  participants: { name: string; origin: string; isYou: boolean }[];
}

export type MeetupRow = typeof meetups.$inferSelect;

function ms(v: Date | number): number {
  return v instanceof Date ? v.getTime() : Number(v);
}

export async function loadMeetup(db: Db, id: string): Promise<MeetupRow | null> {
  const [row] = await db.select().from(meetups).where(eq(meetups.id, id));
  return row ?? null;
}

export async function buildView(db: Db, row: MeetupRow, yourKey: string | null): Promise<MeetupView> {
  const rows = await db
    .select()
    .from(meetupParticipants)
    .where(eq(meetupParticipants.meetupId, row.id))
    .orderBy(asc(meetupParticipants.createdAt));
  const expiresAt = ms(row.expiresAt);
  return {
    id: row.id,
    size: row.size,
    expiresAt,
    expired: expiresAt < Date.now(),
    participants: rows.map((p) => ({
      name: p.name,
      origin: p.origin,
      isYou: yourKey != null && p.key === yourKey,
    })),
  };
}

/** Adds a participant only while the group has room. One statement, so two
 *  people joining the last seat at once can't both get in (D1 serialises
 *  writes). Returns false when the group is already full. */
export async function insertIfRoom(
  env: AuthEnv,
  row: MeetupRow,
  entry: { key: string; name: string; origin: string },
): Promise<boolean> {
  const now = Date.now();
  const res = await env.DB.prepare(
    `INSERT INTO meetup_participants (key, meetup_id, name, origin, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?5
     WHERE (SELECT count(*) FROM meetup_participants WHERE meetup_id = ?2) < ?6`,
  )
    .bind(entry.key, row.id, entry.name, entry.origin, now, row.size)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export type CleanResult =
  | { ok: true; name: string; origin: string }
  | { ok: false; error: string };

/** Names and origins are shown to everyone holding the link, so they get
 *  the same no-links / no-contact-bait rules as profile names. Origins only
 *  reject links: real addresses can look like phone numbers. */
export function cleanEntry(rawName: string, rawOrigin: string): CleanResult {
  const name = cleanProfileText(rawName).slice(0, NAME_MAX);
  const origin = cleanProfileText(rawOrigin).slice(0, ORIGIN_MAX);
  if (!origin) return { ok: false, error: 'Add where you are coming from' };
  if (name && profileTextIssue(name, 'displayName')) {
    return { ok: false, error: 'That name is not allowed' };
  }
  if (profileTextIssue(origin, 'bio') === 'link') {
    return { ok: false, error: 'Use a place name or address, not a link' };
  }
  return { ok: true, name, origin };
}

/**
 * Emails a signed-in organizer once, the first time the group is full.
 * The conditional UPDATE claims the send, so two people joining at the
 * same moment can't both trigger it. Awaited by the caller: Pages
 * Functions end the Worker when the response returns.
 */
export async function notifyIfReady(env: AuthEnv, row: MeetupRow, count: number, locale: string | null): Promise<void> {
  if (count < row.size || !row.organizerUserId || row.readyNotifiedAt) return;
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL) return;
  const db = getDb(env);
  const claimed = await db
    .update(meetups)
    .set({ readyNotifiedAt: new Date() })
    .where(and(eq(meetups.id, row.id), isNull(meetups.readyNotifiedAt)))
    .returning({ id: meetups.id });
  if (claimed.length === 0) return;

  const [organizer] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, row.organizerUserId));
  if (!organizer?.email) return;

  const prefix = locale === 'ja' || locale === 'zh' ? `${locale}/` : '';
  const url = `https://acoffee.com/${prefix}m/${row.id}`;
  try {
    await sendEmail(new Resend(env.RESEND_API_KEY), {
      from: env.RESEND_FROM_EMAIL,
      to: organizer.email,
      subject: "Everyone's in — pick your café ☕",
      html: renderReadyHtml(url, row.size),
    });
  } catch (e) {
    console.warn('[meetups] ready email failed', row.id, e);
  }
}

function renderReadyHtml(url: string, size: number): string {
  const safeUrl = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family:system-ui,-apple-system,sans-serif;color:#1a1a1a;background:#faf6f1;margin:0;padding:24px;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:14px;padding:28px 26px;">
    <h1 style="margin:0 0 8px;font-size:22px;color:#2c1810;">Everyone's in ☕</h1>
    <p style="margin:0 0 20px;color:#5c4030;font-size:14px;line-height:1.5;">
      All ${size} of you have added where you're coming from. Open the link to
      find a café that's fair for everyone.
    </p>
    <p style="text-align:center;margin:0 0 18px;">
      <a href="${safeUrl}" style="display:inline-block;padding:0.7rem 1.4rem;background:#5e7a52;color:#fff;font-weight:600;border-radius:999px;text-decoration:none;">Find our café</a>
    </p>
    <p style="margin:24px 0 0;color:#a09080;font-size:12px;">
      Sent by <a href="https://acoffee.com/" style="color:#a36b3e;text-decoration:none;">ACoffee</a>.
    </p>
  </div>
</body></html>`;
}
