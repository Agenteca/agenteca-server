import { createHash } from 'node:crypto';

export const textHash = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Part of the words that may change without making a translation wrong. */
const TOLERANCE = 0.1;
/** Words that turn a sentence around: a change that adds or drops one is never a small one. */
const TURNING = new Set(
  'not no never none without except only unless cannot deprecated obsolete archived discontinued unmaintained'.split(
    ' ',
  ),
);
const words = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize('NFKC')
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** Whether `after` says the same as `before`, give or take a few words of a long text ("Java v2" in a list). */
export function almostSame(before: string, after: string): boolean {
  const from = words(before);
  const left = new Map<string, number>();
  for (const w of from) left.set(w, (left.get(w) ?? 0) + 1);
  const changed: string[] = [];
  for (const w of words(after)) {
    const n = left.get(w) ?? 0;
    if (n > 0) left.set(w, n - 1);
    else changed.push(w);
  }
  for (const [w, n] of left) for (let i = 0; i < n; i++) changed.push(w);
  return changed.length <= from.length * TOLERANCE && !changed.some((w) => TURNING.has(w));
}

export interface TranslatedFrom {
  source_hash: string;
  /** The text that was translated; null when it changed before the server kept it. */
  source_text: string | null;
}

/** Whether a translation still stands for the description as it is now. */
export const stillTranslates = (t: TranslatedFrom, original: string, hash = textHash(original)): boolean =>
  t.source_hash === hash || (t.source_text !== null && almostSame(t.source_text, original));
