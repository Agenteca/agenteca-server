import { createHash } from 'node:crypto';
import { toUser } from '../auth.js';
import { DIRECTORY_ONLY, noAddress } from '../company/people.js';
import type { Db, SpaceRow, UserRow } from '../db.js';
import type { User } from '../extensions.js';
import type { WorkPerson } from './directories.js';

/**
 * Opens the account of someone whom Google or Microsoft has just recognised. It is theirs alone: the same
 * address in another account, whatever it signs in with, is another person here. It never has a role on the
 * server, and what the company says of them is written again at each sign-in.
 */
export function welcome(db: Db, person: WorkPerson, days: number, now = new Date()): User {
  return db.transaction(() => {
    const row = db
      .prepare(
        `INSERT INTO users (email, password_hash, role, created_at, display_name, directory_id, directory_seen_at,
           directory_until, work_company, work_company_name, work_email, work_email_checked)
         VALUES (@address, '${DIRECTORY_ONLY}', 'reader', @at, @name, @id, @at, @until, @company, @companyName,
           @email, @checked)
         ON CONFLICT (directory_id) WHERE directory_id IS NOT NULL DO UPDATE SET
           role = 'reader', display_name = excluded.display_name, directory_seen_at = excluded.directory_seen_at,
           directory_until = excluded.directory_until, work_company = excluded.work_company,
           work_company_name = excluded.work_company_name, work_email = excluded.work_email,
           work_email_checked = excluded.work_email_checked
         RETURNING *`,
      )
      .get({
        address: noAddress(person.id),
        id: person.id,
        name: person.name,
        at: now.toISOString(),
        until: new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString(),
        company: person.company,
        companyName: person.companyName,
        email: person.email,
        checked: person.emailChecked ? 1 : 0,
      }) as UserRow;
    // Another company manages this account now: what the door of the first one had opened is closed.
    db.prepare(
      'DELETE FROM space_members WHERE user_id = ? AND door_company IS NOT NULL AND door_company <> ?',
    ).run(row.id, person.company);
    return toUser(row);
  })();
}

/** What is kept of someone who was shown out of a space: enough to know them again, not to say who it is. */
const markOf = (directoryId: string): string =>
  createHash('sha256').update(`shown out ${directoryId}`).digest('hex');

/** Keeps someone from coming back by the door of their company. To be called in a transaction. */
export function closeDoorTo(db: Db, spaceId: number, person: Pick<UserRow, 'directory_id'>): void {
  if (person.directory_id === null) return;
  db.prepare('INSERT OR IGNORE INTO space_shown_out (space_id, person, at) VALUES (?, ?, ?)').run(
    spaceId,
    markOf(person.directory_id),
    new Date().toISOString(),
  );
}

/** Someone who was invited again is no longer kept out. To be called in a transaction. */
export function forgetShownOut(db: Db, spaceId: number, person: Pick<UserRow, 'directory_id'>): void {
  if (person.directory_id === null) return;
  db.prepare('DELETE FROM space_shown_out WHERE space_id = ? AND person = ?').run(
    spaceId,
    markOf(person.directory_id),
  );
}

/**
 * The spaces that someone can join by the door of their company: those where they are not yet, and that did
 * not show them out. The only place that says it.
 */
export function openDoors(db: Db, userId: number): SpaceRow[] {
  const person = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  if (!person?.directory_id || !person.work_company) return [];
  return db
    .prepare(
      `SELECT s.* FROM spaces s WHERE s.company = 0 AND s.door_company = @company
         AND NOT EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = s.id AND m.user_id = @user)
         AND NOT EXISTS (SELECT 1 FROM space_shown_out o WHERE o.space_id = s.id AND o.person = @mark)
       ORDER BY s.name, s.id`,
    )
    .all({ company: person.work_company, user: userId, mark: markOf(person.directory_id) }) as SpaceRow[];
}
