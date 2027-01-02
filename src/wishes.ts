/**
 * What people would like their assistant to help with, in one sentence, on a public page. Nothing is
 * shown before the catalog team has read it, and nothing says who wrote it: what is kept is the
 * sentence, its language, the day, and how many times someone said "me too".
 */
import type { Db } from './db.js';
import { HttpError } from './http-error.js';

const day = (d: Date): string => d.toISOString().slice(0, 10);

export const WISH_MIN = 4;
export const WISH_LENGTH = 200;
/** Sentences waiting to be read: beyond, someone is inventing them. */
const WAITING = 300;
/** Shown to everybody, of those with an answer and of those without. */
const SHOWN = 200;
const DAY_MS = 86_400_000;
/** A sentence that nobody has read. */
const UNREAD_DAYS = 30;
/** From the day it was sent, or from that of its answer. */
const KEPT_DAYS = 365;

export interface WishRow {
  id: number;
  words: string;
  language: string;
  /** `waiting`: the team alone sees it. */
  status: 'waiting' | 'shown';
  /** JSON array: numbers of the packages that answer it. */
  packages: string;
  votes: number;
  day: string;
  answered_day: string | null;
}

/**
 * The sentence as it is kept; nothing when it says nothing, and when it holds what can lead to a
 * person: an address, a link, a telephone or account number.
 */
export function wishWords(typed: string): string | undefined {
  const words = typed
    .normalize('NFC')
    .replace(/[\p{C}\s]+/gu, ' ')
    .trim();
  if (words.length < WISH_MIN || words.length > WISH_LENGTH) return undefined;
  if (words.replace(/\P{L}/gu, '').length < WISH_MIN) return undefined;
  if (/@|:\/\/|www\./i.test(words) || words.replace(/\P{Nd}/gu, '').length >= 6) return undefined;
  return words;
}
/** Two sentences that only differ by their capitals and the sign at the end are the same one. */
const sameAs = (words: string): string => words.toLowerCase().replace(/[\s.!?…。！？।]+$/u, '');

/** Keeps a sentence until it is read, or counts one more person for one already there; false when too many wait. */
export function recordWish(db: Db, words: string, language: string, now = new Date()): boolean {
  return db.transaction(() => {
    const known = db.prepare('UPDATE wishes SET votes = votes + 1 WHERE same = ?').run(sameAs(words));
    if (known.changes > 0) return true;
    const waiting = db
      .prepare("SELECT COUNT(*) FROM wishes WHERE status = 'waiting'")
      .pluck()
      .get() as number;
    if (waiting >= WAITING) return false;
    db.prepare('INSERT INTO wishes (words, same, language, day) VALUES (?, ?, ?, ?)').run(
      words,
      sameAs(words),
      language,
      day(now),
    );
    return true;
  })();
}

/** One more "me too"; the new total, or nothing when this one is not shown. */
export const supportWish = (db: Db, id: number): number | undefined =>
  db
    .prepare("UPDATE wishes SET votes = votes + 1 WHERE id = ? AND status = 'shown' RETURNING votes")
    .pluck()
    .get(id) as number | undefined;

/** The latest answers first, and what is still without one by how many want it. */
export const shownWishes = (db: Db): WishRow[] =>
  [
    "packages = '[]' ORDER BY votes DESC, id DESC",
    "packages <> '[]' ORDER BY answered_day DESC, id DESC",
  ].flatMap(
    (which) =>
      db
        .prepare(`SELECT * FROM wishes WHERE status = 'shown' AND ${which} LIMIT ${SHOWN}`)
        .all() as WishRow[],
  );

/** Everything, for the team: what nobody has read yet first. */
export const allWishes = (db: Db): WishRow[] =>
  db
    .prepare("SELECT * FROM wishes ORDER BY status = 'waiting' DESC, packages = '[]' DESC, id")
    .all() as WishRow[];

/** Shows a sentence, as it is or as the team wrote it again, with the packages that answer it. */
export function showWish(
  db: Db,
  id: number,
  change: { words?: string | undefined; packages: number[] },
  now = new Date(),
): WishRow | undefined {
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM wishes WHERE id = ?').get(id) as WishRow | undefined;
    if (!row) return undefined;
    const words = change.words ?? row.words;
    // What the person wrote is not kept next to what the team made of it.
    if (db.prepare('SELECT 1 FROM wishes WHERE same = ? AND id <> ?').get(sameAs(words), id))
      throw new HttpError(409, 'CONFLICT', 'the same request is already there');
    return db
      .prepare(
        "UPDATE wishes SET words = ?, same = ?, packages = ?, status = 'shown', answered_day = ? WHERE id = ? RETURNING *",
      )
      .get(
        words,
        sameAs(words),
        JSON.stringify(change.packages),
        change.packages.length === 0 ? null : (row.answered_day ?? day(now)),
        id,
      ) as WishRow;
  })();
}

export const eraseWish = (db: Db, id: number): boolean =>
  db.prepare('DELETE FROM wishes WHERE id = ?').run(id).changes > 0;

/** Called with the totals of the site, at each round of the catalog. */
export function forgetOldWishes(db: Db, now = new Date()): void {
  const before = (days: number): string => day(new Date(now.getTime() - days * DAY_MS));
  db.prepare(
    "DELETE FROM wishes WHERE COALESCE(answered_day, day) < ? OR (status = 'waiting' AND day < ?)",
  ).run(before(KEPT_DAYS), before(UNREAD_DAYS));
}
