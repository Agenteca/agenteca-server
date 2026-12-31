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
      this.#version = version;
    }
    if (this.#kept.has(key)) return this.#kept.get(key) as T;
    const value = compute();
    this.#kept.set(key, value);
    return value;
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
      for (const key of this.#kept.keys()) if (changes(key)) this.#kept.delete(key);
    }
  }
}
