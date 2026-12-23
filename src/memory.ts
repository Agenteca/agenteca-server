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
    const version = `${String(this.#here.get())}/${String(this.#elsewhere.get())}`;
    if (version !== this.#version) {
      this.#kept.clear();
      this.#version = version;
    }
    if (this.#kept.has(key)) return this.#kept.get(key) as T;
    const value = compute();
    this.#kept.set(key, value);
    return value;
  }
}
