import { z } from 'zod';
import type { AuthEnv } from '../../_lib/auth';
import { getDb } from '../../_lib/db';
import { meetups } from '../../_lib/db/schema';
import { jsonError } from '../../_lib/jsonError';
import {
  MEETUP_TTL_MS,
  NAME_MAX,
  ORIGIN_MAX,
  buildView,
  cleanEntry,
  insertIfRoom,
} from '../../_lib/meetup';
import { getSessionUser } from '../../_lib/passport';
import { rateLimit, rateLimitResponse } from '../../_lib/rateLimit';
import { rejectCrossSite } from '../../_lib/sameOrigin';

/**
 * Create a group invite link. No account needed — a signed-in organizer
 * just also gets an email when everyone has joined. The organizer can add
 * their own starting point in the same call (the home form's "A" field),
 * so the link they share already shows one person in.
 */

const InputSchema = z.object({
  size: z.union([z.literal(2), z.literal(3)]),
  name: z.string().max(NAME_MAX * 2).optional(),
  origin: z.string().max(ORIGIN_MAX * 2).optional(),
  locale: z.enum(['en', 'ja', 'zh']).optional(),
});

export const onRequestPost: PagesFunction<AuthEnv> = async ({ request, env, waitUntil }) => {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;

  // Creating is anonymous, so cap per IP: it only writes a couple of D1 rows.
  const limit = await rateLimit(request, { waitUntil }, {
    bucket: 'meetup-create',
    limit: 20,
    windowSec: 3600,
  });
  if (!limit.ok) return rateLimitResponse(limit);

  let input: z.infer<typeof InputSchema>;
  try {
    input = InputSchema.parse(await request.json());
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : 'Invalid request body', 400);
  }

  const sessionUser = await getSessionUser(env, request).catch(() => null);

  let entry: { name: string; origin: string } | null = null;
  if (input.origin?.trim()) {
    const cleaned = cleanEntry(input.name ?? sessionUser?.name ?? '', input.origin);
    if (!cleaned.ok) return jsonError(cleaned.error, 400);
    entry = cleaned;
  }

  const id = crypto.randomUUID();
  const now = new Date();
  const row = {
    id,
    organizerUserId: sessionUser?.id ?? null,
    size: input.size,
    readyNotifiedAt: null,
    createdAt: now,
    expiresAt: new Date(now.getTime() + MEETUP_TTL_MS),
  };
  const db = getDb(env);
  await db.insert(meetups).values(row);

  let key: string | null = null;
  if (entry) {
    key = crypto.randomUUID();
    await insertIfRoom(env, row, { key, ...entry });
  }

  const prefix = input.locale && input.locale !== 'en' ? `${input.locale}/` : '';
  return Response.json({
    id,
    key,
    url: `https://acoffee.com/${prefix}m/${id}`,
    meetup: await buildView(db, row, key),
  });
};
