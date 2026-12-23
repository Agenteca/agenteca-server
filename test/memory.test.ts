import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { Memory } from '../src/memory.js';
import { tmpDir } from './helpers.js';

const addUser = (db: ReturnType<typeof openDb>, email: string) =>
  db
    .prepare(
      "INSERT INTO users (email, password_hash, role, created_at) VALUES (?, 'x', 'reader', '2026-01-01')",
    )
    .run(email);

describe('what is kept in memory', () => {
  it('is computed again when the database changes, here or in another process', async () => {
    const file = path.join(await tmpDir('agenteca-memory-'), 'a.sqlite');
    const db = openDb(file);
    const other = openDb(file);
    const memory = new Memory(db);
    let computed = 0;
    const users = () =>
      memory.get('users', () => {
        computed++;
        return (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
      });
    expect([users(), users(), users()]).toEqual([0, 0, 0]);
    expect(computed).toBe(1);
    addUser(db, 'a@example.test');
    expect([users(), users()]).toEqual([1, 1]);
    addUser(other, 'b@example.test');
    expect([users(), users()]).toEqual([2, 2]);
    expect(computed).toBe(3);
    db.exec('DELETE FROM users');
    expect(users()).toBe(0);
    other.close();
    db.close();
  });

  it('keeps nothing read in a transaction that is undone', () => {
    const db = openDb(':memory:');
    const memory = new Memory(db);
    const users = () => memory.get('users', () => db.prepare('SELECT * FROM users').all().length);
    expect(() =>
      db.transaction(() => {
        addUser(db, 'a@example.test');
        expect(users()).toBe(1);
        throw new Error('undone');
      })(),
    ).toThrow('undone');
    expect(users()).toBe(0);
  });
});
