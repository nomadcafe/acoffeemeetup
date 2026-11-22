import { z } from 'zod';
import {
  SOCIAL_LINKS_MAX,
  normalizeSocialLinks,
  parseSocialHandle,
  type SocialPlatformId,
} from '../../../src/utils/socialPlatforms';
import { asc, eq } from 'drizzle-orm';
import { createAuth, type AuthEnv } from '../../_lib/auth';
import { getDb } from '../../_lib/db';
import { user, featuredCafes } from '../../_lib/db/schema';
import { getSessionUser, jsonError, jsonErrorCoded } from '../../_lib/passport';
import { cleanProfileText, profileTextIssue } from '../../../src/utils/profileText';
import { notifyProfileReview } from '../../_lib/profileReview';
import { deleteAvatarObjects } from '../../_lib/avatarStore';
import { blockEmail } from '../../_lib/emailBlock';
import {
  GoogleMapsError,
  fetchPlaceWebsiteUri,
  geocodeAddress,
  lookupTimezone,
} from '../../_lib/googleMaps';
import { fetchBusyWindows, UnsupportedCalendarHostError } from '../../_lib/icsBusy';
import { verifyOwnerByEmailDomain } from '../../_lib/ownerVerify';

/**
 * GET — return account-scope data that doesn't fit on the Better Auth
 * session object. Currently just the user's featured-cafes list (lives
 * in its own table, can't piggyback on the session). AccountPage calls
 * this on mount so the form can render with the existing rows.
 */
export const onRequestGet: PagesFunction<AuthEnv> = async ({ request, env }) => {
  const sessionUser = await getSessionUser(env, request);
  if (!sessionUser) return jsonError('Unauthorized', 401);

  const db = getDb(env);
  const rows = await db
    .select()
    .from(featuredCafes)
    .where(eq(featuredCafes.userId, sessionUser.id))
    .orderBy(asc(featuredCafes.position));

  return Response.json({
    featuredCafes: rows.map((r) => ({
      placeId: r.placeId,
      name: r.name,
      address: r.address,
      lat: r.lat,
      lng: r.lng,
      relation: r.relation === 'owned' ? 'owned' : 'favorite',
      position: r.position,
      note: r.note ?? null,
      linkInstagram: r.linkInstagram ?? null,
      linkWebsite: r.linkWebsite ?? null,
      linkMenu: r.linkMenu ?? null,
      linkBookingExternal: r.linkBookingExternal ?? null,
      googleMapsUri: r.googleMapsUri ?? null,
      ownerPinnedNote: r.ownerPinnedNote ?? null,
      ownerVerified: r.ownerVerified === true,
    })),
  });
};

/**
 * Hard-delete the signed-in user's account. FK constraints in schema.ts
 * cascade-clean session, account, visited_shops, starred_shops — verifying:
 *
 *   user.id ← session.user_id              (onDelete: cascade)
 *   user.id ← account.user_id              (onDelete: cascade)
 *   user.id ← visited_shops.user_id        (onDelete: cascade)
 *   user.id ← starred_shops.user_id        (onDelete: cascade)
 *
 * Server-side signOut runs first so Better Auth emits Set-Cookie headers
 * that expire the session cookie; we forward them in our 204 response so
 * the browser can't keep a cookie that references a now-deleted user.id.
 * Without this, a tab that closed before client-side signOut could
 * resurface a stale cookie pointing at an orphaned (or future-recreated)
 * user record.
 */
export const onRequestDelete: PagesFunction<AuthEnv> = async ({ request, env }) => {
  const sessionUser = await getSessionUser(env, request);
  if (!sessionUser) return jsonError('Unauthorized', 401);

  const auth = createAuth(env);
  let cookieHeaders: string[] = [];
  try {
    const signOutResp = await auth.api.signOut({
      headers: request.headers,
      asResponse: true,
    });
    // Workers' Headers exposes getSetCookie() in recent runtimes; fall
    // back to undefined-safe access for older deployments.
    cookieHeaders = signOutResp.headers.getSetCookie?.() ?? [];
  } catch {
    /* signOut can fail if the session row is already gone — proceed.
     * The fallback Set-Cookie below still expires the cookie. */
  }

  const db = getDb(env);
  /* A taken-down profile lives on the user row, so deleting the account
   * would erase the takedown and let the same person sign straight back
   * up and republish. Carry it over to the email blocklist first. */
  const [row] = await db
    .select({ email: user.email, suspendedAt: user.profileSuspendedAt })
    .from(user)
    .where(eq(user.id, sessionUser.id));
  if (row?.suspendedAt) {
    await blockEmail(db, row.email, 'deleted-while-suspended', sessionUser.id);
    console.warn('[account] suspended user deleted account; email blocked', { userId: sessionUser.id });
  }
  await db.delete(user).where(eq(user.id, sessionUser.id));
  // The uploaded photo lives in R2, outside the cascade — delete it too or
  // it stays public at its predictable URL after the account is gone.
  await deleteAvatarObjects(env, sessionUser.id);

  const headers = new Headers();
  if (cookieHeaders.length > 0) {
    for (const c of cookieHeaders) headers.append('Set-Cookie', c);
  } else {
    /* Belt-and-braces: if signOut didn't return Set-Cookie (older
     * Better Auth, or signOut threw), explicitly expire the default
     * session cookie. */
    headers.append(
      'Set-Cookie',
      'better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=lax',
    );
  }
  return new Response(null, { status: 204, headers });
};

/* Social links are allowlisted platforms + a handle — never a free URL or
 * label (see src/utils/socialPlatforms.ts). The handle may arrive as a
 * pasted profile URL; it's normalised to the bare handle here, and the
 * public URL is always rebuilt from the platform's fixed template. */
const SocialLinkSchema = z
  .object({
    platform: z.string().max(20),
    handle: z.string().trim().min(1).max(300),
  })
  .transform((l, ctx) => {
    const handle = parseSocialHandle(l.platform, l.handle);
    if (!handle) {
      ctx.addIssue({ code: 'custom', message: `Invalid ${l.platform} handle` });
      return z.NEVER;
    }
    return { platform: l.platform as SocialPlatformId, handle };
  });

/* "HH:MM" 24-hour clock — narrow enough to validate at the schema level so
 * downstream code can assume well-formed times. */
const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;
const DaySlotSchema = z
  .object({
    enabled: z.boolean(),
    start: z.string().regex(TIME_OF_DAY),
    end: z.string().regex(TIME_OF_DAY),
  })
  .refine((s) => !s.enabled || s.start < s.end, {
    message: 'end time must be after start',
  });
/* Availability is a sparse map of weekday → slot. Missing keys mean the day
 * is off; we don't enforce all 7 keys to be present so /account can PATCH
 * just the day that changed if we ever go granular. */
const AvailabilitySchema = z
  .object({
    mon: DaySlotSchema.optional(),
    tue: DaySlotSchema.optional(),
    wed: DaySlotSchema.optional(),
    thu: DaySlotSchema.optional(),
    fri: DaySlotSchema.optional(),
    sat: DaySlotSchema.optional(),
    sun: DaySlotSchema.optional(),
  })
  .strict();

/* Featured-cafe payload from the AccountPage picker. The client picks via
 * Places autocomplete (or one-tap from the passport list) and sends the
 * resolved Place ID + display fields + relation in one body — saves a
 * server-side Places API hit on every save and keeps the canonical
 * name/address aligned with what the user actually picked. We still bound
 * each field to defend against odd payloads.
 *
 * `websiteUri` is consumed (not stored) — used at upsert time to decide
 * `ownerVerified` for 'owned' rows. Sent only when the picker has it
 * from Places Place Details; if absent or empty, the row stays
 * unverified, which is the safe default. */
const FeaturedCafeSchema = z
  .object({
    placeId: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(120),
    address: z.string().trim().min(1).max(300),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    /* 'owned' = the user runs / works at the cafe; 'favorite' = it's just
     * a shop they want to highlight. Drives copy on the public profile
     * and the reverse-link chip on search results. */
    relation: z.enum(['owned', 'favorite']),
    /* "Why this café" — short static blurb. ~140 chars to match what the
     * card layout can render without truncation. Empty / null → field
     * stored as NULL, card just doesn't render the line. */
    note: z.string().trim().max(140).nullable().optional(),
    /* Up to 4 typed external links. Each is optional and validated to be
     * http(s) URL or empty; the public profile picks an icon per slot. */
    linkInstagram: z.string().trim().max(200).nullable().optional(),
    linkWebsite: z.string().trim().max(200).nullable().optional(),
    linkMenu: z.string().trim().max(200).nullable().optional(),
    linkBookingExternal: z.string().trim().max(200).nullable().optional(),
    /* Owned-only "what's brewing this week" pinned note. Server doesn't
     * enforce — if the user puts it on a 'favorite' row it just won't
     * render. ~80 chars to match the smaller pill layout. */
    ownerPinnedNote: z.string().trim().max(80).nullable().optional(),
    /* Cafe website host, used only for owner-domain verification at save
     * time. Never persisted on its own. Populated by the picker when
     * Places returns websiteUri; absent for cafes Google doesn't list a
     * site for. */
    websiteUri: z.string().trim().max(300).nullable().optional(),
    /* Google Maps deep link from the picker (Place.googleMapsURI).
     *  Persisted so the booking-approve flow can surface "Open in Maps"
     *  in the visitor's confirmation email when the host picks this cafe
     *  from their featured list. */
    googleMapsUri: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .refine(
    (c) =>
      [c.linkInstagram, c.linkWebsite, c.linkMenu, c.linkBookingExternal].every(
        (l) => l == null || l === '' || /^https?:\/\//i.test(l),
      ),
    'Links must start with http(s)',
  );

const PatchSchema = z.object({
  profilePublic: z.boolean().optional(),
  displayName: z.string().trim().max(50).nullable().optional(),
  bio: z.string().trim().max(160).nullable().optional(),
  socialLinks: z.array(SocialLinkSchema).max(SOCIAL_LINKS_MAX).optional(),
  showSocialLinks: z.boolean().optional(),
  /* Public-profile theme preset. Closed enum so we can guarantee the
   * matching CSS rule exists; unknown values would render as default
   * silently which is worse than rejecting at the API. */
  themePreset: z.enum(['default', 'sage', 'sunset', 'midnight', 'rose', 'mono']).optional(),
  /* Full replacement of the user's featured-cafes list. Up to 5 entries.
   * Empty array clears all. Omitting the key leaves the existing rows
   * untouched. The server wipes + re-inserts on every save (atomic enough
   * at v1 scale; one user, ≤5 rows). */
  featuredCafes: z.array(FeaturedCafeSchema).max(5).optional(),
  homeBaseAddress: z.string().trim().max(200).nullable().optional(),
  availabilitySlots: AvailabilitySchema.optional(),
  /* IANA tz captured from the organizer's browser when they save
   * availability. Length cap is generous; longest realistic IANA name is
   * about 30 chars (`America/Argentina/Buenos_Aires`). */
  timezone: z.string().trim().min(1).max(64).optional(),
  /* iCal subscription URL. Empty / null clears it. We probe-fetch on save
   * so the user gets immediate feedback if they pasted a wrong URL or
   * their calendar's "secret iCal" is mis-shared. */
  busyCalendarIcsUrl: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .optional()
    .refine(
      (v) => v == null || v === '' || /^(https?|webcal):\/\//i.test(v),
      'Calendar URL must start with http(s) or webcal://',
    ),
});

/** Patch toggles + bio fields for the user account. profilePublic is a
 *  boolean; displayName / bio are short strings (null clears them);
 *  socialLinks is a small array of {platform, handle}. Profile publish requires
 *  a username to exist already — there'd be no URL to host the page at
 *  otherwise. */
export const onRequestPatch: PagesFunction<AuthEnv> = async ({ request, env, waitUntil }) => {
  const sessionUser = await getSessionUser(env, request);
  if (!sessionUser) return jsonError('Unauthorized', 401);

  let input: z.infer<typeof PatchSchema>;
  try {
    input = PatchSchema.parse(await request.json());
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : 'Invalid request body', 400);
  }

  const db = getDb(env);
  // Current state: needed for the publish gate, the suspension gate, and
  // to notify the admin only on the private → public transition.
  const [before] = await db
    .select({
      username: user.username,
      profilePublic: user.profilePublic,
      profileSuspendedAt: user.profileSuspendedAt,
    })
    .from(user)
    .where(eq(user.id, sessionUser.id));
  if (input.profilePublic === true) {
    if (!before?.username) return jsonError('Set a username before publishing', 400);
    if (before.profileSuspendedAt) {
      return jsonErrorCoded('This profile has been taken down by ACoffee', 'profile_suspended', 403);
    }
  }

  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (input.profilePublic !== undefined) patch.profilePublic = input.profilePublic;
  // Free-text profile fields are shown under our domain (profile, share
  // previews, café cards, booking emails): store the cleaned form and refuse
  // links, contact details and staff/brand impersonation.
  for (const field of ['displayName', 'bio'] as const) {
    const raw = input[field];
    if (raw === undefined) continue;
    const cleaned = raw ? cleanProfileText(raw) : '';
    const issue = cleaned ? profileTextIssue(cleaned, field) : null;
    if (issue) {
      return jsonErrorCoded(`${field} contains a ${issue}`, `profile_text_${issue}`, 400);
    }
    patch[field] = cleaned || null;
  }
  if (input.socialLinks !== undefined) {
    // normalize() dedupes by platform and re-checks every handle.
    patch.socialLinks = JSON.stringify(normalizeSocialLinks(input.socialLinks));
  }
  if (input.showSocialLinks !== undefined) patch.showSocialLinks = input.showSocialLinks;
  if (input.themePreset !== undefined) patch.themePreset = input.themePreset;
  // featuredCafes: handled separately from the user-table patch because
  // it lives in its own table. We skip the user-table touch unless the
  // top-level patch object also has user-row fields to set.
  if (input.homeBaseAddress !== undefined) {
    const next = input.homeBaseAddress ? input.homeBaseAddress : null;
    patch.homeBaseAddress = next;
    // Address is the source of truth for timezone — geocode it then ask
    // Google what TZ governs that point, so "Mon 14:00-17:00" always
    // means 2-5pm at the place the meetup happens. Browser-sent TZ is
    // ignored when we have an address (it stays as a fallback for users
    // who haven't set one yet).
    if (next) {
      try {
        const loc = await geocodeAddress(env, next);
        patch.timezone = await lookupTimezone(env, loc);
      } catch (e) {
        if (e instanceof GoogleMapsError) {
          return jsonError(`Couldn't validate that address — ${e.message}`, e.status);
        }
        throw e;
      }
    }
  }
  if (input.availabilitySlots !== undefined) {
    patch.availabilitySlots = JSON.stringify(input.availabilitySlots);
  }
  // Browser-sent timezone only sticks when there's no home base address
  // (or it didn't change) — home_base lookup wins above.
  if (input.timezone !== undefined && patch.timezone === undefined) {
    patch.timezone = input.timezone;
  }
  if (input.busyCalendarIcsUrl !== undefined) {
    const next = input.busyCalendarIcsUrl ? input.busyCalendarIcsUrl.trim() : null;
    if (next) {
      // Probe-fetch a small window so the user knows immediately if their
      // pasted URL is unreachable / not actually iCal. Failure → 400 with
      // the parser's error so the form can show a useful message.
      try {
        const now = Date.now();
        await fetchBusyWindows(next, now, now + 7 * 86_400_000);
      } catch (e) {
        if (e instanceof UnsupportedCalendarHostError) {
          return jsonErrorCoded(e.message, 'calendar_host_not_supported', 400);
        }
        return jsonError(
          `Couldn't read that calendar — ${e instanceof Error ? e.message : 'unknown error'}`,
          400,
        );
      }
      patch.busyCalendarIcsUrl = next;
      patch.busyCalendarSyncedAt = new Date();
    } else {
      patch.busyCalendarIcsUrl = null;
      patch.busyCalendarSyncedAt = null;
    }
  }

  /* Collect all writes into a D1 batch so the user-row update and the
   * featured_cafes delete+re-insert commit atomically. Without this, a
   * mid-batch failure would leave half the patch applied — themePreset
   * changed but featured cafes wiped, or display name saved but the new
   * cafe rows missing. The ≤5-row cap on featuredCafes keeps the batch
   * size trivial. */
  type BatchStmt = Parameters<typeof db.batch>[0][number];
  const statements: BatchStmt[] = [];

  if (Object.keys(patch).length > 1) {
    statements.push(
      db.update(user).set(patch).where(eq(user.id, sessionUser.id)) as BatchStmt,
    );
  }

  // featured_cafes lives in its own table — wipe + re-insert when the
  // client sends the array. (Omitting the key leaves rows alone.) The
  // user-only WHERE keeps blast radius tight; we don't bother with
  // diff-and-merge logic.
  if (input.featuredCafes !== undefined) {
    statements.push(
      db.delete(featuredCafes).where(eq(featuredCafes.userId, sessionUser.id)) as BatchStmt,
    );
    if (input.featuredCafes.length > 0) {
      const now = new Date();
      const verifiedAt = await resolveOwnerVerification(
        env,
        db,
        sessionUser.id,
        sessionUser.email,
        input.featuredCafes,
      );
      const rows = input.featuredCafes.map((c, idx) => {
        const verifiedSince = verifiedAt.get(c.placeId) ?? null;
        const verified = verifiedSince !== null;
        // Empty-string nullable fields collapse to NULL so the public
        // renderer's "if not null, render" checks stay clean.
        const norm = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);
        return {
          userId: sessionUser.id,
          placeId: c.placeId,
          name: c.name,
          address: c.address,
          lat: c.lat,
          lng: c.lng,
          relation: c.relation,
          position: idx,
          note: norm(c.note),
          linkInstagram: norm(c.linkInstagram),
          linkWebsite: norm(c.linkWebsite),
          linkMenu: norm(c.linkMenu),
          linkBookingExternal: norm(c.linkBookingExternal),
          googleMapsUri: norm(c.googleMapsUri),
          // Owner-only field — stored on favorite rows too so a relation
          // flip later doesn't lose the text, but the renderer only shows
          // it on owned cards.
          ownerPinnedNote: norm(c.ownerPinnedNote),
          ownerVerified: verified,
          ownerVerifiedAt: verifiedSince,
          createdAt: now,
          updatedAt: now,
        };
      });
      statements.push(db.insert(featuredCafes).values(rows) as BatchStmt);
    }
  }

  if (statements.length > 0) {
    await db.batch(statements as [BatchStmt, ...BatchStmt[]]);
  }

  // Post-publication review: tell the admin when a profile goes public.
  // (Edits to an already-public profile don't notify.)
  if (before && patch.profilePublic === true && !before.profilePublic) {
    waitUntil(notifyProfileReview(env, db, request, waitUntil, sessionUser.id, ['published']));
  }

  return Response.json({ ok: true });
};

/**
 * Decide which owned cafés get the verified-owner badge. Returns
 * placeId → the time it was (or stays) verified.
 *
 * The client-sent websiteUri is only a cheap pre-filter: if it doesn't
 * match the user's email domain there's nothing to verify. When it does
 * match, the real website is fetched from Places so a forged websiteUri
 * can't earn the badge. Cafés already verified on a previous save keep
 * their status without another Places call, and a Places failure leaves
 * the badge off rather than blocking the save.
 */
async function resolveOwnerVerification(
  env: AuthEnv,
  db: ReturnType<typeof getDb>,
  userId: string,
  email: string | null | undefined,
  cafes: ReadonlyArray<{ placeId: string; relation: string; websiteUri?: string | null }>,
): Promise<Map<string, Date>> {
  const result = new Map<string, Date>();
  const candidates = cafes.filter(
    (c) => c.relation === 'owned' && verifyOwnerByEmailDomain(email, c.websiteUri),
  );
  if (candidates.length === 0) return result;

  const existing = await db
    .select({
      placeId: featuredCafes.placeId,
      ownerVerified: featuredCafes.ownerVerified,
      ownerVerifiedAt: featuredCafes.ownerVerifiedAt,
    })
    .from(featuredCafes)
    .where(eq(featuredCafes.userId, userId));
  const previouslyVerified = new Map(
    existing
      .filter((r) => r.ownerVerified && r.ownerVerifiedAt)
      .map((r) => [r.placeId, r.ownerVerifiedAt as Date]),
  );

  const now = new Date();
  await Promise.all(
    candidates.map(async (c) => {
      const prior = previouslyVerified.get(c.placeId);
      if (prior) {
        result.set(c.placeId, prior);
        return;
      }
      try {
        const realWebsite = await fetchPlaceWebsiteUri(env, c.placeId);
        if (verifyOwnerByEmailDomain(email, realWebsite)) result.set(c.placeId, now);
      } catch (e) {
        console.error('owner verification: Places lookup failed', c.placeId, e);
      }
    }),
  );
  return result;
}
