import { and, count, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthEnv } from '../../_lib/auth';
import { getDb } from '../../_lib/db';
import { meetupParticipants } from '../../_lib/db/schema';
import { jsonError } from '../../_lib/jsonError';
import {
  NAME_MAX,
  ORIGIN_MAX,
  PARTICIPANT_KEY_HEADER,
  buildView,
  cleanEntry,
  insertIfRoom,
  loadMeetup,
  notifyIfReady,
} from '../../_lib/meetup';
import { rateLimit, rateLimitResponse } from '../../_lib/rateLimit';
import { rejectCrossSite } from '../../_lib/sameOrigin';

/**
 * One group invite link.
 *   GET    — who's in so far (names + starting points; `isYou` marks the
 *            caller's own entry when they send their key).
 *   POST   — add yourself, or update your entry when you send your key.
 *   DELETE — withdraw your entry (key required).
 * The id is the secret, like /p/<id>. The per-person key only decides
 * whose entry you can change; it's never sent back to anyone else.
 */

const KEY_RE = /^[0-9a-f-]{36}$/i;

function readKey(request: Request): string | null {
  const k = request.headers.get(PARTICIPANT_KEY_HEADER)?.trim() ?? '';
  return KEY_RE.test(k) ? k.toLowerCase() : null;
}

function readId(params: Record<string, unknown>): string | null {
  const id = typeof params.id === 'string' ? params.id.toLowerCase() : '';
  return KEY_RE.test(id) ? id : null;
}

export const onRequestGet: PagesFunction<AuthEnv> = async ({ request, env, params, waitUntil }) => {
  const id = readId(params);
  if (!id) return jsonError('Meetup not found', 404);
  // Polled every ~10s while the page is open; generous but bounded.
  const limit = await rateLimit(request, { waitUntil }, {
    bucket: 'meetup-read',
    limit: 240,
    windowSec: 600,
  });
  if (!limit.ok) return rateLimitResponse(limit);

  const db = getDb(env);
  const row = await loadMeetup(db, id);
  if (!row) return jsonError('Meetup not found', 404);
  return Response.json(await buildView(db, row, readKey(request)), {
    headers: { 'cache-control': 'no-store' },
  });
};

const JoinSchema = z.object({
  name: z.string().max(NAME_MAX * 2).default(''),
  origin: z.string().max(ORIGIN_MAX * 2),
  locale: z.enum(['en', 'ja', 'zh']).optional(),
});

export const onRequestPost: PagesFunction<AuthEnv> = async ({ request, env, params, waitUntil }) => {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  const id = readId(params);
  if (!id) return jsonError('Meetup not found', 404);

  const limit = await rateLimit(request, { waitUntil }, {
    bucket: 'meetup-write',
    limit: 30,
    windowSec: 600,
  });
  if (!limit.ok) return rateLimitResponse(limit);

  let input: z.infer<typeof JoinSchema>;
  try {
    input = JoinSchema.parse(await request.json());
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : 'Invalid request body', 400);
  }
  const cleaned = cleanEntry(input.name, input.origin);
  if (!cleaned.ok) return jsonError(cleaned.error, 400);

  const db = getDb(env);
  const row = await loadMeetup(db, id);
  if (!row) return jsonError('Meetup not found', 404);
  const expiresMs = row.expiresAt instanceof Date ? row.expiresAt.getTime() : Number(row.expiresAt);
  if (expiresMs < Date.now()) return jsonError('This link has expired', 410);

  let key = readKey(request);
  let updated = false;
  if (key) {
    const res = await db
      .update(meetupParticipants)
      .set({ name: cleaned.name, origin: cleaned.origin, updatedAt: new Date() })
      .where(and(eq(meetupParticipants.key, key), eq(meetupParticipants.meetupId, id)))
      .returning({ key: meetupParticipants.key });
    updated = res.length > 0;
  }
  if (!updated) {
    // No key, or a key from a withdrawn entry: join as a new person.
    key = crypto.randomUUID();
    const joined = await insertIfRoom(env, row, { key, name: cleaned.name, origin: cleaned.origin });
    if (!joined) return jsonError('This group is already full', 409);

    const [{ n }] = await db
      .select({ n: count() })
      .from(meetupParticipants)
      .where(eq(meetupParticipants.meetupId, id));
    await notifyIfReady(env, row, n, input.locale ?? null);
  }

  return Response.json({ key, meetup: await buildView(db, row, key) });
};

export const onRequestDelete: PagesFunction<AuthEnv> = async ({ request, env, params, waitUntil }) => {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  const id = readId(params);
  const key = readKey(request);
  if (!id || !key) return jsonError('Meetup not found', 404);

  const limit = await rateLimit(request, { waitUntil }, {
    bucket: 'meetup-write',
    limit: 30,
    windowSec: 600,
  });
  if (!limit.ok) return rateLimitResponse(limit);

  const db = getDb(env);
  const row = await loadMeetup(db, id);
  if (!row) return jsonError('Meetup not found', 404);
  await db
    .delete(meetupParticipants)
    .where(and(eq(meetupParticipants.key, key), eq(meetupParticipants.meetupId, id)));
  return Response.json({ key: null, meetup: await buildView(db, row, null) });
};
