import { randomBytes, randomInt } from 'node:crypto';
import { hashToken } from '../auth.js';

/** Letters that are not taken for others, and that make no word. */
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const CODE_LENGTH = 8;
const CODE_MS = 10 * 60 * 1000;
/** Between the agreement of the person and the moment `ahub` uses it. */
const GRANT_MS = 5 * 60 * 1000;
const MAX_WAITING = 2000;
/** Tells an agreement given here from one of GitHub. */
export const GRANT_PREFIX = 'agd_';
/** Seconds between two questions of `ahub`. */
export const POLL_SECONDS = 5;

/** The number of an account goes to the next one when it is deleted: the date tells them apart. */
export interface DevicePerson {
  id: number;
  createdAt: string;
}

interface Waiting {
  code: string;
  until: number;
  /** Undefined until the person has answered; null when they refused. */
  person?: DevicePerson | null;
}

/**
 * Sign-in of `ahub`, the app and the extensions on the site itself: they show a code, which the person
 * enters where the directory of their company has recognised them (device flow of OAuth, RFC 8628). In
 * memory only: a restart of the server cancels the sign-ins that had begun.
 */
export class DeviceSignIns {
  /** By the hash of the secret that `ahub` keeps. */
  private readonly waiting = new Map<string, Waiting>();
  private readonly grants = new Map<string, { person: DevicePerson; until: number }>();

  /** Undefined when too many are waiting. */
  begin(now = Date.now()): { deviceCode: string; userCode: string; expiresIn: number } | undefined {
    for (const [k, w] of this.waiting) if (w.until <= now) this.waiting.delete(k);
    for (const [k, g] of this.grants) if (g.until <= now) this.grants.delete(k);
    if (this.waiting.size >= MAX_WAITING) return undefined;
    let code: string;
    do code = Array.from({ length: CODE_LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    while (this.find(code, now));
    const deviceCode = randomBytes(32).toString('base64url');
    this.waiting.set(hashToken(deviceCode), { code, until: now + CODE_MS });
    return { deviceCode, userCode: `${code.slice(0, 4)}-${code.slice(4)}`, expiresIn: CODE_MS / 1000 };
  }

  /** The answer of the person to the code they entered; false when the code is unknown or already used. */
  answer(userCode: string, person: DevicePerson | null, now = Date.now()): boolean {
    const found = this.find(userCode.toUpperCase().replace(/[^A-Z]/g, ''), now);
    if (!found) return false;
    found.person = person;
    return true;
  }

  /** What `ahub` is told when it asks. An agreement is given once. */
  poll(deviceCode: string, now = Date.now()): 'pending' | 'denied' | 'expired' | { accessToken: string } {
    const hash = hashToken(deviceCode);
    const w = this.waiting.get(hash);
    if (!w || w.until <= now) return 'expired';
    if (w.person === undefined) return 'pending';
    this.waiting.delete(hash);
    if (w.person === null) return 'denied';
    const accessToken = `${GRANT_PREFIX}${randomBytes(32).toString('base64url')}`;
    this.grants.set(hashToken(accessToken), { person: w.person, until: now + GRANT_MS });
    return { accessToken };
  }

  /** Whose agreement this is, once. */
  redeem(accessToken: string, now = Date.now()): DevicePerson | undefined {
    const hash = hashToken(accessToken);
    const grant = this.grants.get(hash);
    this.grants.delete(hash);
    return grant && grant.until > now ? grant.person : undefined;
  }

  private find(code: string, now: number): Waiting | undefined {
    for (const w of this.waiting.values())
      if (w.code === code && w.until > now && w.person === undefined) return w;
    return undefined;
  }
}
