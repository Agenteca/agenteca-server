import type { Db } from '../db.js';

/** What goes with the end of someone's rights on a space, whether they stay in it or leave it. */
export function loseManagement(db: Db, spaceId: number, userId: number): void {
  // The links this person made and that nobody has used yet: they would let them back in.
  db.prepare('DELETE FROM space_invitations WHERE space_id = ? AND created_by = ?').run(spaceId, userId);
  // What GitHub gave by the rights of this person is not read any more: someone else can link it again.
  db.prepare(
    "UPDATE space_sources SET problem = 'PERSON_LOST' WHERE space_id = ? AND linked_by = ? AND kind = 'github'",
  ).run(spaceId, userId);
}
