import { createHash } from 'node:crypto';
import { toUser } from '../auth.js';
import type { Db, SpaceRole, SpaceRow, UserRow } from '../db.js';
import type { User } from '../extensions.js';
import { newSlug } from '../spaces/names.js';
import { loseManagement } from '../spaces/people.js';
import type { DirectoryPerson } from './oidc.js';

/** Marks an account that signs in with the directory of the company: `verifyPassword` always refuses it. */
export const DIRECTORY_ONLY = '!directory';

export const companySpace = (db: Db): SpaceRow | undefined =>
  db.prepare('SELECT * FROM spaces WHERE company = 1').get() as SpaceRow | undefined;

/**
 * The space of the company, made at the first start; its name follows the settings of the server. The
 * account of the installation always administers it: it opens the door when the directory does not answer.
 */
export function openCompanySpace(db: Db, name: string): void {
  db.transaction(() => {
    const now = new Date().toISOString();
    const known = companySpace(db);
    if (known) db.prepare('UPDATE spaces SET name = ? WHERE id = ?').run(name, known.id);
    else
      db.prepare('INSERT INTO spaces (slug, name, created_at, company) VALUES (?, ?, ?, 1)').run(
        newSlug(name),
        name,
        now,
      );
    db.prepare(
      `INSERT INTO space_members (space_id, user_id, role, joined_at)
       SELECT s.id, u.id, 'admin', ? FROM spaces s, users u
       WHERE s.company = 1 AND u.role = 'admin' AND u.directory_id IS NULL AND u.github_id IS NULL
       ON CONFLICT DO UPDATE SET role = 'admin'`,
    ).run(now);
  })();
}

/**
 * Lets in someone whom the directory has just recognised. Everything that the directory decides is
 * written again at each sign-in, and taken back when it is no longer there: whether they administer the
 * space, their groups, and through them their teams.
 */
export function letIn(db: Db, person: DirectoryPerson, days: number, now = new Date()): User {
  return db.transaction(() => {
    const space = companySpace(db);
    if (!space) throw new Error('the space of the company is missing');
    const at = now.toISOString();
    const known = db.prepare('SELECT id FROM users WHERE directory_id = ?').get(person.id) as
      { id: number } | undefined;
    const said = {
      id: known?.id ?? null,
      directory: person.id,
      email: addressFor(db, person, known?.id),
      name: person.name,
      role: person.admin ? 'admin' : 'reader',
      at,
      until: new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString(),
    };
    const row = (
      known
        ? db
            .prepare(
              `UPDATE users SET email = @email, display_name = @name, role = @role, directory_seen_at = @at,
                 directory_until = @until WHERE id = @id RETURNING *`,
            )
            .get(said)
        : db
            .prepare(
              `INSERT INTO users (email, password_hash, role, created_at, display_name, directory_id,
                 directory_seen_at, directory_until)
               VALUES (@email, '${DIRECTORY_ONLY}', @role, @at, @name, @directory, @at, @until) RETURNING *`,
            )
            .get(said)
    ) as UserRow;

    const place: SpaceRole = person.admin ? 'admin' : 'member';
    db.prepare(
      `INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET role = excluded.role`,
    ).run(space.id, row.id, place, at);
    if (place !== 'admin') loseManagement(db, space.id, row.id);

    db.prepare('DELETE FROM user_groups WHERE user_id = ?').run(row.id);
    const add = db.prepare('INSERT INTO user_groups (user_id, name) VALUES (?, ?)');
    for (const group of person.groups) add.run(row.id, group);
    followGroups(db, space.id);
    return toUser(row);
  })();
}

/**
 * Closes the space to someone at once: their account goes, with its sessions and its tokens. They come
 * back, with a new one, only if the directory still recognises them. To be called in a transaction.
 */
export function showOut(db: Db, spaceId: number, userId: number): void {
  loseManagement(db, spaceId, userId);
  db.prepare('DELETE FROM users WHERE id = ? AND directory_id IS NOT NULL').run(userId);
}

/**
 * Closes the sessions and the tokens of someone whom the directory still knows, but who no longer comes
 * in. Their account stays, as after the days without an answer of the directory: it opens nothing.
 */
export function shut(db: Db, directoryId: string, now = new Date()): void {
  db.prepare('UPDATE users SET directory_until = ? WHERE directory_id = ? AND directory_until > ?').run(
    now.toISOString(),
    directoryId,
    now.toISOString(),
  );
}

/**
 * Puts in each team that is a group of the directory the people of that group, and nobody else. To be
 * called in a transaction, after a change of the groups of someone or of the group of a team.
 */
export function followGroups(db: Db, spaceId: number): void {
  db.prepare(
    `DELETE FROM space_team_members WHERE space_id = @space
       AND team_id IN (SELECT id FROM space_teams WHERE space_id = @space AND directory_group IS NOT NULL)
       AND NOT EXISTS (
         SELECT 1 FROM space_teams t JOIN user_groups g ON g.name = t.directory_group
         WHERE t.id = space_team_members.team_id AND g.user_id = space_team_members.user_id)`,
  ).run({ space: spaceId });
  db.prepare(
    `INSERT OR IGNORE INTO space_team_members (team_id, space_id, user_id)
     SELECT t.id, t.space_id, m.user_id FROM space_teams t
       JOIN user_groups g ON g.name = t.directory_group
       JOIN space_members m ON m.space_id = t.space_id AND m.user_id = g.user_id
     WHERE t.space_id = ?`,
  ).run(spaceId);
}

/** Stands for the address of an account that has none, or whose address is now someone else's. */
export const noAddress = (directoryId: string): string =>
  `${createHash('sha256').update(directoryId).digest('hex').slice(0, 16)}@directory.invalid`;

/**
 * The address to write for someone. An address goes from one person to the next in a company: the last
 * one whom the directory gives it to has it. It is never taken from an account with a password.
 */
function addressFor(db: Db, person: DirectoryPerson, own: number | undefined): string {
  if (person.email === null) return noAddress(person.id);
  const other = db
    .prepare('SELECT id, directory_id FROM users WHERE email = ? AND id IS NOT ?')
    .get(person.email, own ?? null) as { id: number; directory_id: string | null } | undefined;
  if (!other) return person.email;
  if (other.directory_id === null) return noAddress(person.id);
  db.prepare('UPDATE users SET email = ? WHERE id = ?').run(noAddress(other.directory_id), other.id);
  return person.email;
}
