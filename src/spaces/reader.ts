import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Db, SpaceExtensionRow, SpaceRepositoryRow, SpaceSourceRow } from '../db.js';
import { SourceError, type SourceProblem } from './errors.js';
import { type ExtensionFile, type Findings, roomOf } from './find.js';
import { type CopyLimits, PrivateRepository } from './git.js';
import { type GitHubApp, type GitHubListing, readLink } from './github-app.js';
import {
  gitAuthorization,
  type HostRepository,
  type KeyInfo,
  type Listing,
  listRepositories,
} from './hosts.js';
import type { Job, JobDone, JobRunner } from './job.js';
import { Lane } from './lane.js';
import type { NetworkRules } from './network.js';
import type { SecretBox } from './secrets.js';

export interface SpaceReaderOptions {
  db: Db;
  secrets: SecretBox;
  /** `runApart` in a server: what a repository contains must not be able to stop it. */
  run: JobRunner;
  /** Folder of the temporary copies: each one is erased as soon as its repository has been read. */
  workDir: string;
  rules?: NetworkRules;
  limits?: CopyLimits;
  /** Reads the repositories linked with GitHub. */
  github?: GitHubApp;
  /** Repositories read in one source. */
  maxRepositories?: number;
  log?: (line: string) => void;
}

/** To be raised when the reading finds more, or otherwise, in the same files. */
const READER = 2;
const COPY = 'space-';
/** Repositories read at the same time, then those of one space. */
const READINGS = [2, 1] as const;
/** Extensions prepared at the same time for the people who install them, then those of one space. */
const DELIVERIES = [4, 2] as const;
/** What a space can hold in all its repositories: its lists are read whole. */
const MAX_EXTENSIONS = 5000;
const MAX_DESCRIBED = 50 * 1024 * 1024;

/** What someone installs: the files of an extension, as its repository has them at that moment. */
export interface Delivery {
  commit: string;
  fingerprint: string;
  files: ExtensionFile[];
}
/** `gone`: no longer in its repository, `blocked`: by the security check, `too-large`: to be sent. */
export type NotDelivered = 'gone' | 'blocked' | 'too-large';

/** Someone took the repositories back, on GitHub: what was read from them goes. */
const WITHDRAWN: ReadonlySet<SourceProblem> = new Set(['APP_REMOVED', 'NOT_SHARED']);
/** Says nothing of the rights: the host may answer in a moment. */
const PASSING: ReadonlySet<SourceProblem> = new Set(['HOST_UNREACHABLE', 'HOST_ERROR', 'GITHUB_OFF']);
/** The host says that a repository is not there for us; anything else can be a passing failure. */
const GONE: ReadonlySet<SourceProblem> = new Set(['SOURCE_NOT_FOUND', ...WITHDRAWN]);

type Seen = 'seen' | 'refused' | 'gone';

/** What a key may open: this host, for this space, and nothing else. */
export const keyPurpose = (s: Pick<SpaceSourceRow, 'space_id' | 'kind' | 'base'>): string =>
  `space ${s.space_id} ${s.kind} ${s.base}`;

/** Reads the repositories that the spaces link, and keeps what describes their extensions. */
export class SpaceReader {
  private readonly readings = new Map<number, Promise<void>>();
  private readonly deliveries = new Map<number, Promise<Delivery | NotDelivered>>();
  private readonly reading = new Lane(...READINGS);
  private readonly delivering = new Lane(...DELIVERIES);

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
    const reading = this.readSource(sourceId)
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

  /**
   * The files of an extension, read in its repository at this very moment: this server keeps none. The host
   * is asked again whether the space may still read that repository, and what is given is exactly what the
   * security check has gone through and the space shows. People who ask at the same time share one reading.
   * Whether someone may have the extension is for the caller to say, before and after.
   */
  deliver(extensionId: number, spaceId: number): Promise<Delivery | NotDelivered> {
    const before = this.deliveries.get(extensionId);
    if (before) return before;
    const delivery = this.delivering
      .run(spaceId, () => this.fetchExtension(extensionId))
      .finally(() => this.deliveries.delete(extensionId));
    this.deliveries.set(extensionId, delivery);
    return delivery;
  }

  private async fetchExtension(extensionId: number): Promise<Delivery | NotDelivered> {
    const { db } = this.o;
    const known = db
      .prepare(
        'SELECT r.*, e.folder FROM space_repositories r JOIN space_extensions e ON e.repository_id = r.id WHERE e.id = ?',
      )
      .get(extensionId) as (SpaceRepositoryRow & { folder: string }) | undefined;
    const source = known && this.source(known.source_id);
    if (!known || !source) return 'gone';
    const key = this.o.secrets.open(source.sealed_key, keyPurpose(source));
    if (key === undefined) throw new SourceError('KEY_LOST', 'the key of this repository cannot be opened');
    if (!this.isStillManaged(source))
      throw new SourceError(
        'PERSON_LOST',
        'the person who linked this repository no longer manages the space',
      );
    let repository: HostRepository | undefined;
    try {
      const listing: Listing & Partial<GitHubListing> = await this.list(source, key, known.path);
      if (listing.key.canWrite) throw new SourceError('KEY_CAN_WRITE', 'the key could change the repository');
      repository = listing.repositories.find(
        (r) => r.path === known.path && (r.id ?? null) === known.host_id,
      );
      if (!repository)
        throw listing.refused?.includes(known.path)
          ? new SourceError('PERSON_LOST', 'the person who linked this repository no longer administers it')
          : new SourceError('SOURCE_NOT_FOUND', 'the repository is no longer there, or has another name');
    } catch (e) {
      // What the space shows is no longer true: it is read again, which also says why to its administrators.
      if (e instanceof SourceError && !PASSING.has(e.code)) void this.read(source.id);
      throw e;
    }
    const wanted = {
      known: known.reader === READER && !known.problem ? known.commit_sha : null,
      folder: known.folder,
    };
    const { commit, found, extension } = await this.withCopy(source, repository, key, (_git, job) =>
      this.o.run({ ...job, ...wanted }),
    );
    if (found) this.save(source, repository, { commit, found });
    if (!this.isCurrent(source))
      throw new SourceError('SOURCE_NOT_FOUND', 'this repository is no longer linked');
    const e = db
      .prepare('SELECT scan_blocked, fingerprint FROM space_extensions WHERE id = ?')
      .get(extensionId) as Pick<SpaceExtensionRow, 'scan_blocked' | 'fingerprint'> | undefined;
    if (!e || !extension || extension === 'gone') return 'gone';
    if (e.scan_blocked === 1) return 'blocked';
    if (extension === 'too-large') return extension;
    if (extension.fingerprint !== e.fingerprint)
      throw new SourceError('REPOSITORY_UNREADABLE', 'the repository changed while it was being read');
    if (extension.blocked) return 'blocked';
    return { commit, fingerprint: e.fingerprint, files: extension.files };
  }

  private source(id: number): SpaceSourceRow | undefined {
    return this.o.db.prepare('SELECT * FROM space_sources WHERE id = ?').get(id) as
      SpaceSourceRow | undefined;
  }

  /** One turn to list its repositories, then one for each: the other spaces read theirs in between. */
  private async readSource(id: number): Promise<void> {
    const { db } = this.o;
    const space = this.source(id)?.space_id;
    if (space === undefined) return;
    const listed = await this.reading.run(space, () => this.listSource(id));
    if (!listed) return;
    const { source, key, repositories, truncated } = listed;
    const known = db.prepare('SELECT * FROM space_repositories WHERE source_id = ? AND path = ?');
    for (const repository of repositories)
      await this.reading.run(space, async () => {
        // Unlinked meanwhile, or given another key: this reading no longer has a reason to be.
        if (!this.isCurrent(source)) return;
        const before = known.get(id, repository.path) as SpaceRepositoryRow | undefined;
        await this.readRepository(source, repository, before, key);
      });
    if (!this.isCurrent(source)) return;
    db.prepare('UPDATE space_sources SET problem = NULL, truncated = ?, read_at = ? WHERE id = ?').run(
      truncated ? 1 : 0,
      new Date().toISOString(),
      id,
    );
  }

  /** The repositories of a source to read now, once those that are gone are erased. */
  private async listSource(
    id: number,
  ): Promise<
    { source: SpaceSourceRow; key: string; repositories: HostRepository[]; truncated: boolean } | undefined
  > {
    const { db } = this.o;
    const source = this.source(id);
    if (!source) return undefined;
    const failed = (problem: SourceProblem): undefined => {
      db.prepare('UPDATE space_sources SET problem = ?, read_at = ? WHERE id = ?').run(
        problem,
        new Date().toISOString(),
        id,
      );
      return undefined;
    };
    const key = this.o.secrets.open(source.sealed_key, keyPurpose(source));
    if (key === undefined) return failed('KEY_LOST');
    if (!this.isStillManaged(source)) return failed('PERSON_LOST');
    let listing: Listing & Partial<GitHubListing>;
    try {
      listing = await this.list(source, key);
    } catch (e) {
      const problem = problemOf(e);
      if (!this.isCurrent(source)) return undefined;
      if (WITHDRAWN.has(problem)) this.erase(source);
      return failed(problem);
    }
    // Unlinked, or linked again by someone else, while the host was answering.
    if (!this.isCurrent(source)) return undefined;
    saveKeyInfo(db, id, listing.key);
    if (listing.person)
      db.prepare('UPDATE space_sources SET github_login = ? WHERE id = ?').run(listing.person.login, id);
    // The rights of a key can be widened after it was given.
    if (listing.key.canWrite) return failed('KEY_CAN_WRITE');

    this.followNames(source, key, listing.repositories);
    const elsewhere = new Set(
      listing.repositories.filter((r) => this.isReadElsewhere(source, r.path)).map((r) => r.path),
    );
    listing.repositories = listing.repositories.filter((r) => !elsewhere.has(r.path));
    for (const path of elsewhere)
      db.prepare('DELETE FROM space_repositories WHERE source_id = ? AND path = ?').run(id, path);
    const known = db
      .prepare('SELECT * FROM space_repositories WHERE source_id = ?')
      .all(id) as SpaceRepositoryRow[];
    const paths = new Set(listing.repositories.map((r) => r.path));
    const refused = new Set(listing.refused);
    // Gone from the group, or no longer shown to the key: its extensions go too.
    for (const r of known) {
      if (paths.has(r.path)) continue;
      let found: Seen = refused.has(r.path) ? 'refused' : 'gone';
      // A group too large to be read whole: it may only be beyond what was listed.
      if (found === 'gone' && listing.truncated) found = await this.lookFor(source, r.path, key);
      // Still shared, but its person has lost their right on it: no longer read, until someone links it again.
      if (found === 'refused')
        db.prepare("UPDATE space_repositories SET problem = 'PERSON_LOST', read_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          r.id,
        );
      else if (found === 'gone') this.erase(source, r);
    }
    if (paths.size === 0 && refused.size > 0) return failed('PERSON_LOST');
    return { source, key, repositories: listing.repositories, truncated: listing.truncated };
  }

  /**
   * A repository that has only changed its name keeps what was decided on its extensions. Another one that
   * has taken its name does not inherit it. Only GitHub says which is which.
   */
  private followNames(source: SpaceSourceRow, key: string, repositories: HostRepository[]): void {
    const { db } = this.o;
    const [first] = repositories;
    if (source.kind === 'github' && first) {
      // The link has the name of its repository, or of the account they are all on.
      const path = readLink(key)?.repository ? first.path : first.path.split('/')[0]!;
      const { changes } = db
        .prepare('UPDATE OR IGNORE space_sources SET path = ? WHERE id = ?')
        .run(path, source.id);
      if (changes) source.path = path;
    }
    const known = db
      .prepare('SELECT id, path, host_id FROM space_repositories WHERE source_id = ? AND host_id IS NOT NULL')
      .all(source.id) as Array<Pick<SpaceRepositoryRow, 'id' | 'path' | 'host_id'>>;
    const byNumber = new Map(repositories.map((r) => [r.id, r.path]));
    const names = new Set(repositories.map((r) => r.path));
    const name = db.prepare('UPDATE space_repositories SET path = ? WHERE id = ?');
    db.transaction(() => {
      const moved = known.filter((r) => (byNumber.get(r.host_id!) ?? r.path) !== r.path);
      // Two of them can have swapped their names: they first leave them.
      for (const r of moved) name.run(`#${r.host_id}`, r.id);
      for (const r of known) if (!byNumber.has(r.host_id!) && names.has(r.path)) this.erase(source, r);
      for (const r of moved) name.run(byNumber.get(r.host_id!), r.id);
    })();
  }

  /**
   * Whether another link of the space reads a repository already: it is then left to it, so that nothing is
   * shown twice and a single choice says who sees it. One linked on its own comes before the group it is in.
   */
  private isReadElsewhere({ id, space_id, base, path }: SpaceSourceRow, repository: string): boolean {
    if (repository === path) return false;
    const { db } = this.o;
    const reads = db.prepare('SELECT 1 FROM space_repositories WHERE source_id = ? AND path = ?');
    return (
      db
        .prepare('SELECT id, path FROM space_sources WHERE space_id = ? AND base = ? AND id <> ?')
        .all(space_id, base, id) as Array<Pick<SpaceSourceRow, 'id' | 'path'>>
    ).some(
      (other) =>
        other.path === repository ||
        (reads.get(other.id, repository) && (other.id < id || !reads.get(id, repository))),
    );
  }

  /**
   * Erases what was read in a source, or in one of its repositories, and who saw it. Another link of the
   * space may find them at its next reading, or this one if they come back: what only some people saw must
   * not be shown to more of them by that alone. They then start as seen by the administrators.
   */
  erase(source: SpaceSourceRow, repository?: Pick<SpaceRepositoryRow, 'id' | 'path' | 'host_id'>): void {
    const { db } = this.o;
    db.transaction(() => {
      const erased = repository
        ? [repository]
        : (db
            .prepare('SELECT id, path, host_id FROM space_repositories WHERE source_id = ?')
            .all(source.id) as Array<Pick<SpaceRepositoryRow, 'id' | 'path' | 'host_id'>>);
      const remember = db.prepare(
        `INSERT OR REPLACE INTO space_erased_repositories (source_id, path, host_id)
         SELECT id, ?, ? FROM space_sources WHERE space_id = ? AND base = ?`,
      );
      // Linked on its own and not read yet: who would see it had been decided all the same.
      if (!repository) remember.run(source.path, null, source.space_id, source.base);
      for (const { id, path, host_id } of erased) {
        remember.run(path, host_id, source.space_id, source.base);
        db.prepare('DELETE FROM space_repositories WHERE id = ?').run(id);
      }
    })();
  }

  /** All the repositories of a source, or one of them by its name. */
  private list(source: SpaceSourceRow, key: string, path?: string): Promise<Listing | GitHubListing> {
    const { rules, github, maxRepositories } = this.o;
    const { kind, base } = source;
    if (kind !== 'github')
      return listRepositories(
        { kind, base, path: path ?? source.path },
        key,
        rules,
        path === undefined ? maxRepositories : undefined,
      );
    const link = readLink(key);
    if (!link) throw new SourceError('KEY_LOST', 'this link with GitHub cannot be understood');
    if (!github) throw new SourceError('GITHUB_OFF', 'this server does not link GitHub');
    return github.list(link, path, maxRepositories);
  }

  /** What git needs to read a repository. On GitHub, a token for this one alone. */
  private async authorization(
    { kind }: SpaceSourceRow,
    key: string,
    repository: HostRepository,
  ): Promise<string> {
    if (kind !== 'github') return gitAuthorization(kind, key);
    if (!this.o.github) throw new SourceError('GITHUB_OFF', 'this server does not link GitHub');
    return this.o.github.authorization(readLink(key)!, repository);
  }

  /** Whether a reading still has a reason to be. No two sealed keys are the same. */
  private isCurrent(before: SpaceSourceRow): boolean {
    const source = this.source(before.id);
    return source?.sealed_key === before.sealed_key && this.isStillManaged(source);
  }

  /** On GitHub, a space reads by the rights of a person: they must still be one of its administrators. */
  private isStillManaged(source: SpaceSourceRow): boolean {
    return (
      source.kind !== 'github' ||
      this.o.db
        .prepare("SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ? AND role = 'admin'")
        .get(source.space_id, source.linked_by) !== undefined
    );
  }

  /** Whether the key still sees one repository. A host that does not answer does not make it gone. */
  private async lookFor(source: SpaceSourceRow, path: string, key: string): Promise<Seen> {
    try {
      const listing: Listing & Partial<GitHubListing> = await this.list(source, key, path);
      if (listing.repositories.some((r) => r.path === path)) return 'seen';
      return listing.refused?.includes(path) ? 'refused' : 'gone';
    } catch (e) {
      return GONE.has(problemOf(e)) ? 'gone' : 'seen';
    }
  }

  private async readRepository(
    source: SpaceSourceRow,
    repository: HostRepository,
    before: SpaceRepositoryRow | undefined,
    key: string,
  ): Promise<void> {
    try {
      const result = await this.withCopy(
        source,
        repository,
        key,
        async (git, job): Promise<Partial<JobDone>> => {
          const head = await git.head();
          if (!head) return { found: { extensions: [], unread: [], truncated: false } };
          const same = before?.commit_sha === head && before.reader === READER && !before.problem;
          return same ? {} : this.o.run({ ...job, known: null });
        },
      );
      this.save(source, repository, result);
    } catch (e) {
      // What was found before stays: a passing failure does not empty the space.
      this.save(source, repository, { problem: problemOf(e) });
    }
  }

  /** Opens a repository, in a folder that is erased as soon as `read` is over. */
  private async withCopy<T>(
    source: SpaceSourceRow,
    repository: HostRepository,
    key: string,
    read: (git: PrivateRepository, job: Omit<Job, 'known'>) => Promise<T>,
  ): Promise<T> {
    await mkdir(this.o.workDir, { recursive: true });
    const work = await mkdtemp(path.join(this.o.workDir, COPY));
    try {
      const dir = path.join(work, 'git');
      await mkdir(dir);
      const { rules, limits } = this.o;
      const authorization = await this.authorization(source, key, repository);
      const { cloneUrl, path: name } = repository;
      return await read(await PrivateRepository.open(cloneUrl, authorization, dir, rules, limits), {
        ...{ cloneUrl, authorization, name: path.posix.basename(name), work },
        ...(rules ? { rules } : {}),
        ...(limits ? { limits } : {}),
      });
    } finally {
      // A program that has just been stopped can still be closing a file there.
      await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  /** Whether an extension is not seen by everyone, nor by those who see the next ones of its source. */
  private isKeptFrom(
    { id, audience }: Pick<SpaceExtensionRow, 'id' | 'audience'>,
    source: SpaceSourceRow,
  ): boolean {
    if (audience === 'everyone') return false;
    if (audience !== source.new_audience) return true;
    const teams = (of: 'extension' | 'source', row: number): string =>
      JSON.stringify(
        this.o.db
          .prepare(`SELECT team_id FROM space_${of}_teams WHERE ${of}_id = ? ORDER BY team_id`)
          .pluck()
          .all(row),
      );
    return audience === 'teams' && teams('extension', id) !== teams('source', source.id);
  }

  /** The extensions of a repository for which its space has room, with those of the others. */
  private whatFits(found: Findings, spaceId: number, repositoryId: number): Findings {
    const held = this.o.db
      .prepare(
        `SELECT COUNT(*) AS n,
           COALESCE(SUM(OCTET_LENGTH(e.summary) + OCTET_LENGTH(e.files) + OCTET_LENGTH(e.findings)), 0) AS size
         FROM space_extensions e JOIN space_repositories r ON r.id = e.repository_id
           JOIN space_sources s ON s.id = r.source_id WHERE s.space_id = ? AND r.id <> ?`,
      )
      .get(spaceId, repositoryId) as { n: number; size: number };
    const extensions: Findings['extensions'] = [];
    for (const e of found.extensions) {
      held.n++;
      held.size += roomOf(e);
      if (held.n > MAX_EXTENSIONS || held.size > MAX_DESCRIBED)
        return { ...found, extensions, truncated: true };
      extensions.push(e);
    }
    return found;
  }

  private save(
    before: SpaceSourceRow,
    repository: HostRepository,
    result: { commit?: string; found?: Findings; problem?: SourceProblem },
  ): void {
    const { db } = this.o;
    const now = new Date().toISOString();
    db.transaction(() => {
      const source = this.source(before.id);
      // Unlinked, or given another key, while this repository was read.
      if (!source || !this.isCurrent(before)) return;
      const { id } = db
        .prepare(
          `INSERT INTO space_repositories (source_id, path, host_id, web_url, problem, read_at)
           VALUES (@source, @path, @host, @url, @problem, @now)
           ON CONFLICT (source_id, path) DO UPDATE SET host_id = @host, web_url = @url, problem = @problem, read_at = @now RETURNING id`,
        )
        .get({
          source: source.id,
          path: repository.path,
          host: repository.id ?? null,
          url: repository.webUrl,
          problem: result.problem ?? null,
          now,
        }) as { id: number };
      if (!result.found) return;
      const found = this.whatFits(result.found, source.space_id, id);
      db.prepare(
        'UPDATE space_repositories SET commit_sha = ?, reader = ?, unread = ?, truncated = ? WHERE id = ?',
      ).run(result.commit ?? null, READER, JSON.stringify(found.unread), found.truncated ? 1 : 0, id);
      const kept = new Set(found.extensions.map((e) => e.folder));
      const known = db
        .prepare('SELECT id, folder, audience FROM space_extensions WHERE repository_id = ?')
        .all(id) as Array<Pick<SpaceExtensionRow, 'id' | 'folder' | 'audience'>>;
      const gone = known.filter((old) => !kept.has(old.folder));
      const erased = 'source_id = ? AND (path = ? OR host_id = ?)';
      const wasErased = [source.id, repository.path, repository.id ?? null] as const;
      // A folder that takes the place of another may be the same extension: moved, it is not shown to more people.
      const audience =
        gone.some((old) => this.isKeptFrom(old, source)) ||
        db.prepare(`SELECT 1 FROM space_erased_repositories WHERE ${erased}`).get(...wasErased)
          ? 'admins'
          : source.new_audience;
      for (const old of gone) db.prepare('DELETE FROM space_extensions WHERE id = ?').run(old.id);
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
          audience: e.blocked ? 'admins' : audience,
          now,
        }) as { id: number };
        // Blocked, it is taken back from those who saw it: once corrected, someone decides again.
        if (e.blocked) db.prepare('DELETE FROM space_extension_teams WHERE extension_id = ?').run(written.id);
        else if (!seen.has(e.folder) && audience === 'teams')
          db.prepare(
            'INSERT INTO space_extension_teams (extension_id, team_id) SELECT ?, team_id FROM space_source_teams WHERE source_id = ?',
          ).run(written.id, source.id);
      }
      // The next ones follow the choice of the source again.
      if (found.extensions.length > 0)
        db.prepare(`DELETE FROM space_erased_repositories WHERE ${erased}`).run(...wasErased);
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
