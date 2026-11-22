import { eq } from 'drizzle-orm';
import type { AuthEnv } from '../../_lib/auth';
import { getDb } from '../../_lib/db';
import { session, user } from '../../_lib/db/schema';
import { blockEmail, findEmailBlock, normalizeEmail, unblockEmail } from '../../_lib/emailBlock';
import {
  loadReviewSnapshot,
  renderProfileFacts,
  verifyAdminProfileToken,
} from '../../_lib/profileReview';

/**
 * Admin review page linked from profile-review emails. Authorised by the
 * signed, user-scoped, expiring token in the link — no admin login.
 *
 * GET only renders the page; the change happens on POST from its button.
 * Mail providers (Gmail, Outlook Safe Links…) pre-fetch links in emails, so
 * a GET that took a profile down would fire without anyone clicking.
 *
 *   suspend → profile_public=false + profile_suspended_at=now. Every public
 *             read already requires profile_public, so the profile, share
 *             preview, booking form and café attributions all disappear.
 *   ban     → suspend + put the account's email on the sign-in blocklist
 *             + delete its sessions (signed out everywhere, can't sign
 *             back in by magic link or Google, can't re-sign-up).
 *   restore → clears the suspension (and any exact-address ban) and makes
 *             the profile public again.
 */

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title></head>
<body style="margin:0;background:#f7f3ee;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#2c1810">
<main style="max-width:560px;margin:40px auto;padding:24px;background:#fff;border-radius:12px;border:1px solid #e6dcd2">
<h1 style="font-size:20px;margin:0 0 16px">${esc(title)}</h1>
${body}
</main></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      },
    },
  );
}

const BTN =
  'padding:10px 18px;border:0;border-radius:999px;font:inherit;font-weight:600;cursor:pointer;color:#fff';

type Action = 'suspend' | 'ban' | 'restore';

const ACTION_STYLE: Record<Action, { label: string; bg: string }> = {
  suspend: { label: 'Take profile down', bg: '#b3261e' },
  ban: { label: 'Ban account', bg: '#5c0f0a' },
  restore: { label: 'Restore profile', bg: '#4d7c0f' },
};

function actionForm(userId: string, token: string, action: Action): string {
  const { label, bg } = ACTION_STYLE[action];
  return `<form method="post" style="display:inline-block;margin:20px 8px 0 0">
<input type="hidden" name="u" value="${esc(userId)}">
<input type="hidden" name="t" value="${esc(token)}">
<input type="hidden" name="action" value="${action}">
<button type="submit" style="${BTN};background:${bg}">${label}</button>
</form>`;
}

/** Buttons for the current state. A domain-level block can't be lifted
 *  from here (it covers other people), so it's only reported. */
async function renderPage(
  db: ReturnType<typeof getDb>,
  userId: string,
  token: string,
  origin: string,
  title?: string,
): Promise<Response> {
  const p = await loadReviewSnapshot(db, userId);
  if (!p) return page('Account not found', '<p>This account no longer exists.</p>', 404);
  const block = await findEmailBlock(db, p.email);
  const exactBan = block?.value === normalizeEmail(p.email);
  const banNote = block
    ? `<p style="margin-top:16px;color:#b3261e;font-size:14px"><strong>Sign-in blocked</strong> (${esc(
        block.value.startsWith('@') ? `domain ${block.value}` : 'this address',
      )}${block.reason ? ` — ${esc(block.reason)}` : ''})</p>`
    : '';
  const actions: Action[] = [];
  if (p.profileSuspendedAt || exactBan) actions.push('restore');
  else actions.push('suspend');
  if (!block) actions.push('ban');
  return page(
    title ?? (p.username ? `Review @${p.username}` : 'Review profile'),
    renderProfileFacts(p, origin) + banNote + actions.map((a) => actionForm(userId, token, a)).join(''),
  );
}

async function authorise(env: AuthEnv, userId: string | null, token: string | null) {
  if (!userId || !token) return false;
  return verifyAdminProfileToken(env.AUTH_SECRET, userId, token);
}

export const onRequestGet: PagesFunction<AuthEnv> = async ({ request, env }) => {
  const url = new URL(request.url);
  const userId = url.searchParams.get('u');
  const token = url.searchParams.get('t');
  if (!(await authorise(env, userId, token))) {
    return page('Link invalid or expired', '<p>Open the latest review email for a fresh link.</p>', 403);
  }
  return renderPage(getDb(env), userId!, token!, url.origin);
};

export const onRequestPost: PagesFunction<AuthEnv> = async ({ request, env }) => {
  const form = await request.formData().catch(() => null);
  const userId = (form?.get('u') as string | null) ?? null;
  const token = (form?.get('t') as string | null) ?? null;
  const action = form?.get('action');
  if (
    !(await authorise(env, userId, token)) ||
    (action !== 'suspend' && action !== 'ban' && action !== 'restore')
  ) {
    return page('Link invalid or expired', '<p>Open the latest review email for a fresh link.</p>', 403);
  }
  const db = getDb(env);
  if (action === 'suspend' || action === 'ban') {
    await db
      .update(user)
      .set({ profilePublic: false, profileSuspendedAt: new Date(), updatedAt: new Date() })
      .where(eq(user.id, userId!));
    if (action === 'ban') {
      const p = await loadReviewSnapshot(db, userId!);
      if (p) await blockEmail(db, p.email, 'admin-ban', userId!);
      // Sessions are read from the DB on every request (no cookie
      // cache), so deleting the rows signs them out immediately.
      await db.delete(session).where(eq(session.userId, userId!));
    }
    console.warn(`[admin] profile ${action === 'ban' ? 'banned' : 'suspended'}`, { userId });
  } else {
    const current = await loadReviewSnapshot(db, userId!);
    if (current) await unblockEmail(db, current.email);
    await db
      .update(user)
      .set({ profilePublic: !!current?.username, profileSuspendedAt: null, updatedAt: new Date() })
      .where(eq(user.id, userId!));
    console.warn('[admin] profile restored', { userId });
  }
  const titles: Record<Action, string> = {
    suspend: 'Profile taken down',
    ban: 'Account banned',
    restore: 'Profile restored',
  };
  return renderPage(db, userId!, token!, new URL(request.url).origin, titles[action]);
};
