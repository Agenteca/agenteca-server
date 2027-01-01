import type { Db } from './db.js';

/**
 * What is computed from the whole catalog (words to search, ratings, installs…), kept in memory
 * until the database changes, by this process or by another one.
 *
 * What it gives is shared by every request: never change it.
 */
export class Memory {
  readonly #db: Db;
  readonly #here: { get(): unknown };
  readonly #elsewhere: { get(): unknown };
  readonly #kept = new Map<string, unknown>();
  /** Rows written that change nothing of what is kept. */
  #quiet = 0;
  #version = '';
  /** Names and sizes of the texts kept, the oldest first. */
  readonly #texts = new Map<string, number>();
  #size = 0;

  constructor(db: Db) {
    this.#db = db;
    // Rows written by this connection, and a number that changes when another one writes.
    this.#here = db.prepare('SELECT total_changes()').pluck();
    this.#elsewhere = db.prepare('PRAGMA data_version').pluck();
  }

  get<T>(key: string, compute: () => T): T {
    // Written in a transaction that may still be undone.
    if (this.#db.inTransaction) return compute();
    const version = `${Number(this.#here.get()) - this.#quiet}/${String(this.#elsewhere.get())}`;
    if (version !== this.#version) {
      this.#kept.clear();
      this.#texts.clear();
      this.#size = 0;
      this.#version = version;
    }
    if (this.#kept.has(key)) return this.#kept.get(key) as T;
    const value = compute();
    this.#kept.set(key, value);
    return value;
  }

  /**
   * The same for a text that anyone can ask for in endless variants: beyond `room` characters in all,
   * the oldest texts make way for the new ones.
   */
  text(key: string, compute: () => string, room = 16_000_000): string {
    const text = this.get(key, compute);
    if (this.#texts.has(key) || !this.#kept.has(key)) return text;
    this.#texts.set(key, text.length);
    this.#size += text.length;
    for (const oldest of this.#texts.keys()) {
      if (this.#size <= room) break;
      this.#forget(oldest);
    }
    return text;
  }

  #forget(key: string): void {
    this.#kept.delete(key);
    this.#size -= this.#texts.get(key) ?? 0;
    this.#texts.delete(key);
  }

  /**
   * Writes a count: anyone can cause one, and the whole catalog would be read again each time. Only what
   * `changes` names is forgotten; without it, nothing that is kept here comes from what is written.
   */
  quietly<T>(write: () => T, changes: (key: string) => boolean = () => false): T {
    const before = Number(this.#here.get());
    try {
      return write();
    } finally {
      this.#quiet += Number(this.#here.get()) - before;
      for (const key of this.#kept.keys()) if (changes(key)) this.#forget(key);
    }
  }
}
