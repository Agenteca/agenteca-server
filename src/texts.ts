import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { Db } from './db.js';

/** The text of a file as the database keeps it: compressed, about a third of its size. */
export const packText = (text: string): Buffer => deflateRawSync(text);

export function unpackText(packed: Buffer): string;
export function unpackText(packed: Buffer | null): string | null;
export function unpackText(packed: Buffer | null): string | null {
  return packed === null ? null : inflateRawSync(packed).toString('utf8');
}

/**
 * Gives the number under which a text is kept. The same text is kept once, however many versions and
 * packages hold it; the database erases it with the last file that uses it (migration 17).
 */
export function textStore(db: Db): (sha256: string, text: string) => number {
  const find = db.prepare('SELECT id FROM file_texts WHERE sha256 = ?').pluck();
  const add = db.prepare('INSERT INTO file_texts (sha256, content) VALUES (?, ?)');
  return (sha256, text) =>
    (find.get(sha256) as number | undefined) ?? Number(add.run(sha256, packText(text)).lastInsertRowid);
}
