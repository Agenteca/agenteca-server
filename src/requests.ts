/**
 * The extensions that visitors ask for: the words of a search that found nothing, when the person
 * chooses to send them, with the day and how many times they came. Nothing says who wrote them.
 */
import type { Db } from './db.js';

const day = (d: Date): string => d.toISOString().slice(0, 10);

export const REQUEST_LENGTH = 100;
/** Different requests kept in a day: beyond, someone is inventing them. */
const PER_DAY = 500;

/**
 * The words as they are kept; nothing for those that say nothing, and for those that hold what can lead
 * to a person: an address, a link, a telephone or account number.
 */
export function requestedWords(typed: string): string | undefined {
  const words = typed
    .normalize('NFC')
    .replace(/[\p{C}\s]+/gu, ' ')
    .trim()
    .toLowerCase();
  if (words.length < 2 || words.length > REQUEST_LENGTH || !/[\p{L}\p{N}]/u.test(words)) return undefined;
  if (/@|:\/\/|www\./.test(words) || words.replace(/\P{Nd}/gu, '').length >= 6) return undefined;
  return words;
}

/** Adds a request to the total of the day; false when the day has had too many different ones. */
export function recordRequest(db: Db, words: string, now = new Date()): boolean {
  const today = day(now);
  return db.transaction(() => {
    const known = db
      .prepare('SELECT COUNT(*) AS n, SUM(words = ?) AS seen FROM extension_requests WHERE day = ?')
      .get(words, today) as { n: number; seen: number | null };
    if (!known.seen && known.n >= PER_DAY) return false;
    db.prepare(
      'INSERT INTO extension_requests (day, words, count) VALUES (?, ?, 1) ON CONFLICT (day, words) DO UPDATE SET count = count + 1',
    ).run(today, words);
    return true;
  })();
}

/** The requests since a day, the most frequent first. */
export const requestReport = (
  db: Db,
  first: string,
): Array<{ words: string; count: number; lastDay: string }> =>
  db
    .prepare(
      'SELECT words, SUM(count) AS count, MAX(day) AS lastDay FROM extension_requests WHERE day >= ? GROUP BY words ORDER BY count DESC, lastDay DESC, words LIMIT 100',
    )
    .all(first) as Array<{ words: string; count: number; lastDay: string }>;
