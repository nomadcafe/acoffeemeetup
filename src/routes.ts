/** URL path segment (without locale prefix) for the standalone passport page. */
export const PASSPORT_PATH = '/passport';

export function isPassportPath(logicalPath: string): boolean {
  return logicalPath === PASSPORT_PATH || logicalPath.startsWith(`${PASSPORT_PATH}/`);
}

/** URL path segment (without locale prefix) for the user account page. */
export const ACCOUNT_PATH = '/account';

export function isAccountPath(logicalPath: string): boolean {
  return logicalPath === ACCOUNT_PATH || logicalPath.startsWith(`${ACCOUNT_PATH}/`);
}

/** First-run setup wizard for new users. Lives under /account so the
 *  existing AccountPage Suspense boundary catches it; the AccountPage
 *  component itself decides whether to render the wizard or the full
 *  settings UI based on the path. */
export const ACCOUNT_SETUP_PATH = '/account/setup';

export function isAccountSetupPath(logicalPath: string): boolean {
  return logicalPath === ACCOUNT_SETUP_PATH;
}

/** URL path segment (without locale prefix) for the organizer's bookings page. */
export const BOOKINGS_PATH = '/bookings';

export function isBookingsPath(logicalPath: string): boolean {
  return logicalPath === BOOKINGS_PATH || logicalPath.startsWith(`${BOOKINGS_PATH}/`);
}

/** Visitor-side cancel link from their confirmation email. */
export const BOOKING_CANCEL_PATH = '/booking/cancel';

export function isBookingCancelPath(logicalPath: string): boolean {
  return logicalPath === BOOKING_CANCEL_PATH;
}

/** Visitor-side double-opt-in confirmation link. */
export const BOOKING_CONFIRM_PATH = '/booking/confirm';

export function isBookingConfirmPath(logicalPath: string): boolean {
  return logicalPath === BOOKING_CONFIRM_PATH;
}

/** Lightweight proposal share links live at /p/<id>. Distinct from the
 *  full booking flow — proposals don't need accounts on either side. */
const PROPOSAL_PATH_REGEX = /^\/p\/([0-9a-f-]{8,40})$/i;

export function matchProposalId(logicalPath: string): string | null {
  const m = logicalPath.match(PROPOSAL_PATH_REGEX);
  return m ? m[1] : null;
}

/** Group invite links live at /m/<id>: each person adds their own
 *  starting point, then anyone runs the normal search with them. */
const MEETUP_PATH_REGEX = /^\/m\/([0-9a-f-]{36})$/i;

export function matchMeetupId(logicalPath: string): string | null {
  const m = logicalPath.match(MEETUP_PATH_REGEX);
  return m ? m[1].toLowerCase() : null;
}

/** Same shape the server enforces in functions/_lib/username.ts.
 *  Anything matching this AND not already a known route is a profile slug. */
const USERNAME_PATH_REGEX = /^\/([a-z][a-z0-9_-]{2,29})$/;

/** Returns the username when `logicalPath` looks like a public profile URL,
 *  or null when it matches no real user (caller still has to verify by
 *  hitting the profile API). */
export function matchProfileUsername(logicalPath: string): string | null {
  const m = logicalPath.match(USERNAME_PATH_REGEX);
  return m ? m[1] : null;
}

/** True only for a real public-profile URL: App.tsx resolves every named
 *  route first, and a bare slug like "updatelog" also has username shape. */
export function isPublicProfilePath(logicalPath: string): boolean {
  if (
    isPassportPath(logicalPath) ||
    isAccountPath(logicalPath) ||
    isAccountSetupPath(logicalPath) ||
    isBookingsPath(logicalPath) ||
    isBookingCancelPath(logicalPath) ||
    isBookingConfirmPath(logicalPath) ||
    matchProposalId(logicalPath) != null ||
    matchMeetupId(logicalPath) != null ||
    logicalPath === '/updatelog' ||
    logicalPath.startsWith('/updatelog/')
  ) {
    return false;
  }
  return matchProfileUsername(logicalPath) != null;
}
