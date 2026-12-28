import {
  createHash,
  randomBytes,
  scrypt,
  scryptSync,
  type ScryptOptions,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import type { Db, UserRow } from './db.js';
import type { Role, User } from './extensions.js';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

const derive = promisify<string, Buffer, number, ScryptOptions, Buffer>(scrypt);
const NOBODY = hashPassword(randomBytes(16).toString('base64'));

/**
 * Checks a password without holding up the other requests. An account that does not exist, or that
 * has no password, takes as long as a wrong password: the time says nothing about who has an account.
 */
export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  const parts = (stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    await verifyPassword(password, NOBODY);
    return false;
  }
  const [, n, r, p, salt, key] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(key, 'base64');
  const actual = await derive(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Only the hash of a token is stored: a leak of the database yields no usable token. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createUser(db: Db, email: string, password: string, role: Role): User {
  const info = db
    .prepare('INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, ?, ?)')
    .run(email.trim(), hashPassword(password), role, new Date().toISOString());
  return { id: Number(info.lastInsertRowid), email: email.trim(), role };
}

export function issueToken(
  db: Db,
  userId: number,
  kind: 'session' | 'api',
  name: string,
  now = new Date(),
): { id: number; token: string; expiresAt: string | null } {
  const token = `${kind === 'api' ? 'agk' : 'ags'}_${randomBytes(32).toString('base64url')}`;
  const expiresAt = kind === 'session' ? new Date(now.getTime() + SESSION_TTL_MS).toISOString() : null;
  db.prepare('DELETE FROM tokens WHERE expires_at IS NOT NULL AND expires_at <= ?').run(now.toISOString());
  const info = db
    .prepare(
      'INSERT INTO tokens (user_id, token_hash, name, kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(userId, hashToken(token), name, kind, expiresAt, now.toISOString());
  return { id: Number(info.lastInsertRowid), token, expiresAt };
}

type UserColumns = Pick<
  UserRow,
  | 'id'
  | 'email'
  | 'role'
  | 'github_login'
  | 'display_name'
  | 'avatar_url'
  | 'work_company'
  | 'work_company_name'
  | 'work_email'
  | 'work_email_checked'
>;

/** The user as the access policy and the API see it. */
export function toUser(row: UserColumns): User {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    ...(row.github_login ? { login: row.github_login } : {}),
    ...(row.display_name ? { name: row.display_name } : {}),
    ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
    ...(row.work_company
      ? {
          work: {
            company: row.work_company,
            companyName: row.work_company_name ?? row.work_company,
            email: row.work_email,
            emailChecked: row.work_email_checked === 1,
          },
        }
      : {}),
  };
}

export function userFromToken(db: Db, token: string, now = new Date()): User | null {
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.role, u.github_login, u.display_name, u.avatar_url, u.work_company,
         u.work_company_name, u.work_email, u.work_email_checked, u.directory_until, t.expires_at
       FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
    )
    .get(hashToken(token)) as
    (UserColumns & { expires_at: string | null; directory_until: string | null }) | undefined;
  if (!row) return null;
  // Someone who has left the company is no longer recognised by its directory: their tokens stop by themselves.
  for (const end of [row.expires_at, row.directory_until])
    if (end && new Date(end).getTime() <= now.getTime()) return null;
  return toUser(row);
}

/** Marks an account that has no password: `verifyPassword` always refuses it. */
export const NO_PASSWORD = '!github';

/**
 * Creates or updates the account of a GitHub user. Its address is the GitHub no-reply address,
 * so Agenteca stores no personal address. The administrator role of GitHub accounts follows the
 * configuration only: it is given to the listed logins and taken back from the others. A login that
 * GitHub gave to someone else after its owner changed it gives nothing: the first account seen with an
 * administrator login keeps it.
 */
export function upsertGitHubUser(
  db: Db,
  profile: { id: number; login: string; name: string | null; avatarUrl: string | null },
  listedAdmin: boolean,
): User {
  const existing = db.prepare('SELECT * FROM users WHERE github_id = ?').get(profile.id) as
    UserRow | undefined;
  const taken = db
    .prepare(
      "SELECT 1 FROM users WHERE github_login = ? COLLATE NOCASE AND github_id <> ? AND role = 'admin'",
    )
    .get(profile.login, profile.id);
  const admin = listedAdmin && !taken;
  const role: Role = admin ? 'admin' : existing && existing.role !== 'admin' ? existing.role : 'reader';
  if (existing) {
    db.prepare(
      'UPDATE users SET github_login = ?, display_name = ?, avatar_url = ?, role = ? WHERE id = ?',
    ).run(profile.login, profile.name, profile.avatarUrl, role, existing.id);
    return toUser({
      ...existing,
      github_login: profile.login,
      display_name: profile.name,
      avatar_url: profile.avatarUrl,
      role,
    });
  }
  const email = `${profile.id}+${profile.login}@users.noreply.github.com`;
  const info = db
    .prepare(
      `INSERT INTO users (email, password_hash, role, created_at, github_id, github_login, display_name, avatar_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      email,
      NO_PASSWORD,
      role,
      new Date().toISOString(),
      profile.id,
      profile.login,
      profile.name,
      profile.avatarUrl,
    );
  return {
    id: Number(info.lastInsertRowid),
    email,
    role,
    login: profile.login,
    ...(profile.name ? { name: profile.name } : {}),
    ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
  };
}

export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization');
  const m = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return m?.[1];
}

/**
 * Creates the first administrator if the database has no user. Without a
 * password given, a random password is generated and returned only once.
 */
export function bootstrapAdmin(
  db: Db,
  email: string | undefined,
  password: string | undefined,
): { email: string; generatedPassword?: string } | undefined {
  const count = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  if (count > 0) return undefined;
  const adminEmail = email?.trim() || 'admin@localhost';
  if (password) {
    createUser(db, adminEmail, password, 'admin');
    return { email: adminEmail };
  }
  const generated = randomBytes(18).toString('base64url');
  createUser(db, adminEmail, generated, 'admin');
  return { email: adminEmail, generatedPassword: generated };
}
