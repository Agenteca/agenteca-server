import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Db, SpaceRepositoryRow, SpaceSourceRow } from '../db.js';
import { SourceError, type SourceProblem } from './errors.js';
import { type Findings, findExtensions } from './find.js';
import { type CopyLimits, PrivateRepository } from './git.js';
import { gitAuthorization, type HostRepository, type KeyInfo, listRepositories } from './hosts.js';
import type { NetworkRules } from './network.js';
import type { SecretBox } from './secrets.js';

export interface SpaceReaderOptions {
  db: Db;
  secrets: SecretBox;
  /** Folder of the temporary copies: each one is erased as soon as its repository has been read. */
  workDir: string;
  rules?: NetworkRules;
  limits?: CopyLimits;
  /** Repositories read in one source. */
  maxRepositories?: number;
  log?: (line: string) => void;
}

/** To be raised when the reading finds more, or otherwise, in the same files. */
const READER = 1;
const COPY = 'space-';
/** Sources read at the same time. */
const MAX_READINGS = 2;

/** What a key may open: this host, for this space, and nothing else. */
export const keyPurpose = (s: Pick<SpaceSourceRow, 'space_id' | 'kind' | 'base'>): string =>
  `space ${s.space_id} ${s.kind} ${s.base}`;

/** Reads the repositories that the spaces link, and keeps what describes their extensions. */
export class SpaceReader {
  private readonly readings = new Map<number, Promise<void>>();
  private readonly waiting: Array<() => void> = [];
  private running = 0;

  constructor(private readonly o: SpaceReaderOptions) {}

  /** Erases the copies that a stop of the server interrupted. */
  async clean(): Promise<void> {
    for (const name of await readdir(this.o.workDir).catch(() => []))
      if (name.startsWith(COPY)) await rm(path.join(this.o.workDir, name), { recursive: true, force: true });
  }

  /** Waiting for its turn, or being read. */
  isReading(sourceId: number): boolean {
    return this.readings.has(sourceId);
  }

  /** Reads a source; joins the reading under way when there is one. Never fails: the source says why. */
  read(sourceId: number): Promise<void> {
    const before = this.readings.get(sourceId);
    if (before) return before;
    const reading = this.inTurn(() => this.readSource(sourceId))
      .catch((e: unknown) => {
        this.o.log?.(
          JSON.stringify({ spaceReadingError: { source: sourceId, message: (e as Error).message } }),
        );
      })
      .finally(() => this.readings.delete(sourceId));
    this.readings.set(sourceId, reading);
    return reading;
  }

  /** After a change of key: a reading under way still uses the former one, and stops by itself. */
  async readAgain(sourceId: number): Promise<void> {
    await this.readings.get(sourceId);
    await this.read(sourceId);
  }

  /** Reads every source, the one read longest ago first. */
  async readAll(): Promise<void> {
    const rows = this.o.db
      .prepare("SELECT id FROM space_sources ORDER BY COALESCE(read_at, '')")
      .all() as Array<{ id: number }>;
    await Promise.all(rows.map((r) => this.read(r.id)));
  }

  private async inTurn(read: () => Promise<void>): Promise<void> {
    if (this.running >= MAX_READINGS) await new Promise<void>((go) => this.waiting.push(go));
    else this.running++;
    try {
      await read();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  private source(id: number): SpaceSourceRow | undefined {
    return this.o.db.prepare('SELECT * FROM space_sources WHERE id = ?').get(id) as
      SpaceSourceRow | undefined;
  }

  private async readSource(id: number): Promise<void> {
    const { db } = this.o;
    const source = this.source(id);
    if (!source) return;
    const failed = (problem: SourceProblem): void =>
      void db
        .prepare('UPDATE space_sources SET problem = ?, read_at = ? WHERE id = ?')
        .run(problem, new Date().toISOString(), id);
    const key = this.o.secrets.open(source.sealed_key, keyPurpose(source));
    if (key === undefined) return failed('KEY_LOST');
    let listing;
    try {
      listing = await listRepositories(source, key, this.o.rules, this.o.maxRepositories);
    } catch (e) {
      return failed(problemOf(e));
    }
    saveKeyInfo(db, id, listing.key);
    // The rights of a key can be widened after it was given.
    if (listing.key.canWrite) return failed('KEY_CAN_WRITE');

    const known = db
      .prepare('SELECT * FROM space_repositories WHERE source_id = ?')
      .all(id) as SpaceRepositoryRow[];
    const paths = new Set(listing.repositories.map((r) => r.path));
    // Gone from the group, or no longer shown to the key: its extensions go too.
    for (const r of known) {
      if (paths.has(r.path)) continue;
      // A group too large to be read whole: it may only be beyond what was listed.
      if (listing.truncated && (await this.isStillSeen(source, r.path, key))) continue;
      db.prepare('DELETE FROM space_repositories WHERE id = ?').run(r.id);
    }
    for (const repository of listing.repositories) {
      // Unlinked meanwhile, or given another key: this reading no longer has a reason to be.
      if (this.source(id)?.sealed_key !== source.sealed_key) return;
      const before = known.find((r) => r.path === repository.path);
      await this.readRepository(source, repository, before, gitAuthorization(source.kind, key));
    }
    db.prepare('UPDATE space_sources SET problem = NULL, truncated = ?, read_at = ? WHERE id = ?').run(
      listing.truncated ? 1 : 0,
      new Date().toISOString(),
      id,
    );
  }

  /** Whether the key still sees one repository. A host that does not answer does not make it gone. */
  private async isStillSeen(source: SpaceSourceRow, path: string, key: string): Promise<boolean> {
    try {
      const { repositories } = await listRepositories({ ...source, path }, key, this.o.rules);
      return repositories.some((r) => r.path === path);
    } catch (e) {
      return problemOf(e) !== 'SOURCE_NOT_FOUND';
    }
  }

  private async readRepository(
    source: SpaceSourceRow,
    repository: HostRepository,
    before: SpaceRepositoryRow | undefined,
    authorization: string,
  ): Promise<void> {
    await mkdir(this.o.workDir, { recursive: true });
    const work = await mkdtemp(path.join(this.o.workDir, COPY));
    try {
      const dir = path.join(work, 'git');
      await mkdir(dir);
      const { rules, limits } = this.o;
      const git = await PrivateRepository.open(repository.cloneUrl, authorization, dir, rules, limits);
      const head = await git.head();
      const same = before && head === before.commit_sha && before.reader === READER && !before.problem;
      let found: Findings = { extensions: [], unread: [], truncated: false };
      let commit: string | null = head ?? null;
      if (head && !same) {
        const list = await git.list();
        commit = list.commit;
        found = await findExtensions(git, list.files, path.posix.basename(repository.path), work);
      }
      this.save(source, repository, { commit, ...(same ? {} : { found }) });
    } catch (e) {
      // What was found before stays: a passing failure does not empty the space.
      this.save(source, repository, { problem: problemOf(e) });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  private save(
    before: SpaceSourceRow,
    repository: HostRepository,
    result: { commit?: string | null; found?: Findings; problem?: SourceProblem },
  ): void {
    const { db } = this.o;
    const now = new Date().toISOString();
    db.transaction(() => {
      const source = this.source(before.id);
      // Unlinked, or given another key, while this repository was read. No two sealed keys are the same.
      if (source?.sealed_key !== before.sealed_key) return;
      const { id } = db
        .prepare(
          `INSERT INTO space_repositories (source_id, path, web_url, problem, read_at) VALUES (@source, @path, @url, @problem, @now)
           ON CONFLICT (source_id, path) DO UPDATE SET web_url = @url, problem = @problem, read_at = @now RETURNING id`,
        )
        .get({
          source: source.id,
          path: repository.path,
          url: repository.webUrl,
          problem: result.problem ?? null,
          now,
        }) as { id: number };
      const { found } = result;
      if (!found) return;
      db.prepare(
        'UPDATE space_repositories SET commit_sha = ?, reader = ?, unread = ?, truncated = ? WHERE id = ?',
      ).run(result.commit ?? null, READER, JSON.stringify(found.unread), found.truncated ? 1 : 0, id);
      const kept = new Set(found.extensions.map((e) => e.folder));
      const known = db
        .prepare('SELECT id, folder FROM space_extensions WHERE repository_id = ?')
        .all(id) as Array<{ id: number; folder: string }>;
      for (const old of known)
        if (!kept.has(old.folder)) db.prepare('DELETE FROM space_extensions WHERE id = ?').run(old.id);
      const seen = new Set(known.map((old) => old.folder));
      const write = db.prepare(
        `INSERT INTO space_extensions (repository_id, folder, name, description, license, version, tools, native_plugin,
           summary, files, findings, scan_blocked, fingerprint, audience, found_at, changed_at)
         VALUES (@repository, @folder, @name, @description, @license, @version, @tools, @plugin,
           @summary, @files, @findings, @blocked, @fingerprint, @audience, @now, @now)
         ON CONFLICT (repository_id, folder) DO UPDATE SET name = @name, description = @description, license = @license,
           version = @version, tools = @tools, native_plugin = @plugin, summary = @summary, files = @files,
           findings = @findings, scan_blocked = @blocked, fingerprint = @fingerprint,
           audience = CASE WHEN @blocked = 1 THEN 'admins' ELSE audience END,
           changed_at = CASE WHEN fingerprint = @fingerprint THEN changed_at ELSE @now END
         RETURNING id`,
      );
      for (const e of found.extensions) {
        const written = write.get({
          repository: id,
          folder: e.folder,
          name: e.name,
          description: e.description,
          license: e.license,
          version: e.version,
          tools: JSON.stringify(e.tools),
          plugin: e.nativePlugin ? 1 : 0,
          summary: JSON.stringify(e.summary),
          files: JSON.stringify(e.files),
          findings: JSON.stringify(e.findings),
          blocked: e.blocked ? 1 : 0,
          fingerprint: e.fingerprint,
          audience: e.blocked ? 'admins' : source.new_audience,
          now,
        }) as { id: number };
        // Blocked, it is taken back from those who saw it: once corrected, someone decides again.
        if (e.blocked) db.prepare('DELETE FROM space_extension_teams WHERE extension_id = ?').run(written.id);
        else if (!seen.has(e.folder) && source.new_audience === 'teams')
          db.prepare(
            'INSERT INTO space_extension_teams (extension_id, team_id) SELECT ?, team_id FROM space_source_teams WHERE source_id = ?',
          ).run(written.id, source.id);
      }
    })();
  }
}

export function saveKeyInfo(db: Db, sourceId: number, key: KeyInfo): void {
  db.prepare('UPDATE space_sources SET key_can_write = ?, key_expires_at = ? WHERE id = ?').run(
    key.canWrite === null ? null : key.canWrite ? 1 : 0,
    key.expiresAt,
    sourceId,
  );
}

function problemOf(e: unknown): SourceProblem {
  return e instanceof SourceError ? e.code : 'REPOSITORY_UNREADABLE';
}

/** Reads every source again at regular times. Returns a function that stops it. */
export function startSpaceLoop(reader: SpaceReader, intervalMs: number): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void reader.readAll().finally(() => {
      running = false;
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
