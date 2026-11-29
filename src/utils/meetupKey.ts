/**
 * A participant's secret for one group invite link (`/m/<id>`) — lets
 * them edit or withdraw their own entry. Browser storage only: losing it
 * just means they can no longer edit; they can still view, and the
 * group can still search.
 */
const storageKey = (id: string) => `acoffee-meetup-key:${id}`;

export function readMeetupKey(id: string): string | null {
  try {
    return localStorage.getItem(storageKey(id));
  } catch {
    return null;
  }
}

export function writeMeetupKey(id: string, key: string | null): void {
  try {
    if (key) localStorage.setItem(storageKey(id), key);
    else localStorage.removeItem(storageKey(id));
  } catch {
    /* storage blocked — the entry still saved server-side */
  }
}

/** Request header the meetup API reads the key from. */
export function meetupKeyHeaders(id: string): Record<string, string> {
  const key = readMeetupKey(id);
  return key ? { 'x-meetup-key': key } : {};
}
