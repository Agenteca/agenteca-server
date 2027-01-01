import {
  canonicalDepString,
  createContext,
  type DepRef,
  ensureMirror,
  git,
  hasBlocking,
  inspectPackage,
  isVirtualFile,
  lsRemote,
  parseDepString,
  type ProjectContext,
  repoLocation,
  revParse,
  scanFiles,
  settleRepository,
  sha256Hex,
  SUPPORTED_TARGETS,
  versionsFromTags,
} from '@agenteca/core';
import { mkdir, readdir, rm, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import type { Db, FileRow, PackageRow, PackageStatus, VersionRow } from './db.js';
import { textStore } from './texts.js';

export interface IndexerOptions {
  env?: NodeJS.ProcessEnv;
  /** Maximum number of versions (most recent SemVer tags) indexed per package. */
  maxVersions?: number;
  /** Largest content read for one version (400 MB). */
  maxBytes?: number;
  /** Room left on the disk under which no repository is copied (2 GB). */
  minFreeBytes?: number;
}

export interface IndexResult {
  packageId: number;
  name: string;
  versions: string[];
  /** Every indexed version is blocked by the security scan. */
  scanBlocked: boolean;
  status: PackageStatus;
  skipped: Array<{ ref: string; reason: string }>;
}

type Inspected = Awaited<ReturnType<typeof inspectPackage>>;

/** What reading a repository found, before anything is written. */
export interface Inspection {
  /** Repository reference without a version (OpenAPM form). */
  source: string;
  ref: DepRef;
  /** Name declared by the package. */
  name: string;
  description: string | null;
  license: string | null;
  inferredTools: string[];
  nativePlugin: boolean;
  /** Versions read, most recent first. */
  versions: Array<{ version: string; ref: string; info: Inspected; readme: string | null }>;
  /** Index in `versions` of the most recent version that the scan does not block. */
  latestClean: number | undefined;
  hasTags: boolean;
  /** When its author last changed the package, in the version offered; `null` when git does not say. */
  changedAt: string | null;
  skipped: Array<{ ref: string; reason: string }>;
}

export class IndexError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function indexerContext(env: NodeJS.ProcessEnv | undefined): ProjectContext {
  return createContext({ cwd: os.tmpdir(), env: env ?? process.env });
}

/** Reads the source without the reference: the server indexes several versions of the same repository. */
export function parseSource(source: string): { ref: DepRef; base: string } {
  let ref: DepRef;
  try {
    ref = parseDepString(source);
  } catch (e) {
    throw new IndexError(422, 'SOURCE_INVALID', e instanceof Error ? e.message : String(e));
  }
  if (ref.kind !== 'git')
    throw new IndexError(
      422,
      'SOURCE_INVALID',
      'the source must be a git repository (owner/repo or URL), not a local path',
    );
  return { ref, base: baseOf(ref) };
}

function baseOf({ ref: _ref, ...rest }: DepRef): string {
  return canonicalDepString(rest);
}

const README = /^readme(\.md|\.markdown)?$/i;
const README_MAX = 256 * 1024;

/**
 * README of the package at a commit, read from the local mirror of the repository. It is shown on
 * the site only, never installed; a README that the scan would block (hidden text) is not shown.
 */
async function readReadme(
  ref: DepRef,
  ctx: ProjectContext,
  commit: string | undefined,
): Promise<string | null> {
  if (!commit) return null;
  try {
    const dir = await ensureMirror(repoLocation(ref, ctx.git), ctx.git, false);
    const prefix = ref.virtualPath ? `${ref.virtualPath.replace(/\/+$/, '')}/` : '';
    const names = (await git(['--git-dir', dir, 'ls-tree', '--name-only', commit, prefix || '.']))
      .split('\n')
      .map((n) => n.slice(prefix.length))
      .filter((n) => README.test(n));
    if (names.length === 0) return null;
    const text = await git(['--git-dir', dir, 'show', `${commit}:${prefix}${names.sort()[0]}`]);
    if (text.length > README_MAX || text.includes('\u0000')) return null;
    if (hasBlocking(scanFiles([{ path: 'README.md', bytes: Buffer.from(text) }]))) return null;
    return text;
  } catch {
    return null;
  }
}

const LICENSE_FILE = /^(licen[cs]e|copying)(\.md|\.txt|\.markdown)?$/i;
const LICENSE_MAX = 128 * 1024;

/** SPDX identifier of a license text, for the licenses whose wording is unambiguous; `null` otherwise. */
export function detectLicense(text: string): string | null {
  const t = text.replace(/\s+/g, ' ');
  if (/Apache License,? Version 2\.0/i.test(t)) return 'Apache-2.0';
  if (/GNU AFFERO GENERAL PUBLIC LICENSE Version 3/i.test(t)) return 'AGPL-3.0';
  if (/GNU LESSER GENERAL PUBLIC LICENSE Version 3/i.test(t)) return 'LGPL-3.0';
  if (/GNU GENERAL PUBLIC LICENSE Version 3/i.test(t)) return 'GPL-3.0';
  if (/GNU GENERAL PUBLIC LICENSE Version 2/i.test(t)) return 'GPL-2.0';
  if (/Mozilla Public License,? (Version )?2\.0/i.test(t)) return 'MPL-2.0';
  if (
    /Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(t) &&
    /The above copyright notice and this permission notice shall be included/i.test(t)
  )
    return 'MIT';
  if (/Permission to use, copy, modify, and\/or distribute this software for any purpose/i.test(t))
    return 'ISC';
  if (/Redistribution and use in source and binary forms/i.test(t))
    return /Neither the name/i.test(t) ? 'BSD-3-Clause' : 'BSD-2-Clause';
  if (/This is free and unencumbered software released into the public domain/i.test(t)) return 'Unlicense';
  if (/CC0 1\.0 Universal/i.test(t)) return 'CC0-1.0';
  // The others of the family forbid selling or changing: their title is longer, and is not recognized here.
  const cc = /\bAttribution(-ShareAlike)? 4\.0 International/i.exec(t);
  if (cc && !/NonCommercial|NoDerivatives/i.test(t)) return cc[1] ? 'CC-BY-SA-4.0' : 'CC-BY-4.0';
  return null;
}

/**
 * License of a package that does not declare one: the license file of its folder, failing that
 * the one at the root of its repository. Read from the local mirror; nothing is executed.
 */
async function readLicense(
  ref: DepRef,
  ctx: ProjectContext,
  commit: string | undefined,
): Promise<string | null> {
  if (!commit) return null;
  try {
    const dir = await ensureMirror(repoLocation(ref, ctx.git), ctx.git, false);
    const folder = ref.virtualPath ? ref.virtualPath.replace(/\/+$/, '') : '';
    // A virtual file (an agent or prompt file) is covered by the license of its folder.
    const base = folder && isVirtualFile(folder) ? folder.split('/').slice(0, -1).join('/') : folder;
    for (const prefix of base ? [`${base}/`, ''] : ['']) {
      const names = (await git(['--git-dir', dir, 'ls-tree', '--name-only', commit, prefix || '.']))
        .split('\n')
        .map((n) => n.slice(prefix.length))
        .filter((n) => LICENSE_FILE.test(n))
        .sort();
      for (const name of names) {
        const text = await git(['--git-dir', dir, 'show', `${commit}:${prefix}${name}`]);
        if (text.length > LICENSE_MAX || text.includes('\u0000')) continue;
        const spdx = detectLicense(text);
        if (spdx) return spdx;
      }
      if (names.length > 0) return null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Date of the last commit that changed the package: its folder only, in a repository that holds
 * others. A date in the future (the clock of the author) is not believed.
 */
async function lastChange(
  ref: DepRef,
  ctx: ProjectContext,
  commit: string | undefined,
): Promise<string | null> {
  if (!commit) return null;
  try {
    const dir = await ensureMirror(repoLocation(ref, ctx.git), ctx.git, false);
    const folder = ref.virtualPath?.replace(/\/+$/, '');
    const out = await git([
      '--git-dir',
      dir,
      'log',
      '-1',
      '--format=%cI',
      commit,
      ...(folder ? ['--', folder] : []),
    ]);
    const date = new Date(out.trim());
    return Number.isNaN(date.getTime()) || date.getTime() > Date.now() ? null : date.toISOString();
  } catch {
    return null;
  }
}

/**
 * Tools declared by the package itself; failing that, every supported tool. A publisher can state
 * them explicitly (a native plugin of a single tool declares no target), and that choice is kept.
 * Either way, the tools for which an installation would write nothing are left out (an agent for a
 * tool without agents, a hook that runs a script of the package): the catalog does not promise them.
 */
export function toolsFromSummary(summary: {
  declaredTargets?: string[];
  deployableTargets?: string[];
}): string[] {
  const declared = summary.declaredTargets?.filter((t) =>
    (SUPPORTED_TARGETS as readonly string[]).includes(t),
  );
  const tools =
    declared && declared.length > 0 && !summary.declaredTargets!.includes('all')
      ? declared
      : [...SUPPORTED_TARGETS];
  const deployable = summary.deployableTargets;
  return deployable ? tools.filter((t) => deployable.includes(t)) : tools;
}

/** Largest content read for one version: a package is text, and everything read is held in memory. */
const MAX_BYTES = 400 * 1024 * 1024;
const MAX_FILES = 30_000;

const tooLarge = (w: Weight, maxBytes: number): boolean => w.bytes > maxBytes || w.files > MAX_FILES;

/**
 * Refuses a version whose files, once unpacked, would take the memory of the server: those of its
 * folder, in a repository that holds others. Returns whether the rest of the repository can be read
 * too, for its hash.
 */
async function assertReasonable(
  ref: DepRef,
  ctx: ProjectContext,
  version: string | undefined,
  maxBytes = MAX_BYTES,
): Promise<boolean> {
  const dir = await ensureMirror(repoLocation(ref, ctx.git), ctx.git, false);
  const commit = await revParse(dir, version ?? 'HEAD');
  // A reference that is not there: said by the reading itself.
  if (!commit) return true;
  const folder = ref.virtualPath?.replace(/\/+$/, '');
  const own = await weigh(dir, commit, folder);
  if (tooLarge(own, maxBytes))
    throw new IndexError(
      422,
      'REPOSITORY_TOO_LARGE',
      `the repository is too large to be read (${Math.round(own.bytes / 1024 / 1024)} MB, ${own.files} files)`,
    );
  return !folder || !tooLarge(await weigh(dir, commit), maxBytes);
}

interface Weight {
  files: number;
  bytes: number;
}

/** Number and size of the files of a commit, or of one folder of it, read from git alone. */
async function weigh(dir: string, commit: string, folder?: string): Promise<Weight> {
  const list = [
    '--git-dir',
    dir,
    'ls-tree',
    '-r',
    '-l',
    '--full-tree',
    commit,
    ...(folder ? ['--', folder] : []),
  ];
  const files = (await git(list)).split('\n').filter(Boolean);
  const bytes = files.reduce((sum, line) => sum + (Number(/^\S+ blob \S+ +(\d+)\t/.exec(line)?.[1]) || 0), 0);
  return { files: files.length, bytes };
}

/** Room kept on the disk of the copies: the database, next to them, stops working without any. */
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

async function assertRoom(cacheDir: string, minFreeBytes = MIN_FREE_BYTES): Promise<void> {
  await mkdir(cacheDir, { recursive: true });
  const { bavail, bsize } = await statfs(cacheDir);
  if (bavail * bsize < minFreeBytes)
    throw new IndexError(503, 'STORAGE_FULL', 'the server has no room left to read a repository');
}

/** Removes the copies that a stop of the server interrupted: nothing would ever use nor erase them. */
export async function removeUnfinishedCopies(cacheDir: string): Promise<void> {
  const dir = path.join(cacheDir, 'git');
  for (const name of await readdir(dir).catch(() => []))
    if (name.includes('.tmp-')) await rm(path.join(dir, name), { recursive: true, force: true });
}

/** Repositories read at the same time, whoever asks; the next ones wait for their turn. */
const MAX_READINGS = 2;
let readings = 0;
const waiting: Array<() => void> = [];
async function inTurn<T>(read: () => Promise<T>): Promise<T> {
  if (readings >= MAX_READINGS) await new Promise<void>((go) => waiting.push(go));
  else readings++;
  try {
    return await read();
  } finally {
    const next = waiting.shift();
    // The place goes straight to the next one.
    if (next) next();
    else readings--;
  }
}

/**
 * What a reading of this source would start from: the last commit and the tags of its repository, as one
 * hash. While it stays the same, a reading finds the same thing. Nothing is copied; `asked` keeps the
 * answers, for the packages that share a repository.
 */
export async function remoteState(
  source: string,
  opts: IndexerOptions = {},
  asked = new Map<string, Promise<string>>(),
): Promise<string> {
  const { ref } = parseSource(source);
  const ctx = indexerContext(opts.env);
  await settleRepository(ref, ctx.git);
  const where = repoLocation(ref, ctx.git);
  let state = asked.get(where);
  if (!state) {
    state = lsRemote(where).then(({ head, defaultBranch, tags }) =>
      sha256Hex(JSON.stringify([head, defaultBranch, [...tags].sort()])),
    );
    asked.set(where, state);
  }
  return state;
}

/** Reads a repository: its tags, then for each version kept the manifest, the content and the scan. Nothing is executed or written. */
export async function inspectSource(source: string, opts: IndexerOptions = {}): Promise<Inspection> {
  const where = repoLocation(parseSource(source).ref, indexerContext(opts.env).git);
  // The same repository, one reading after the other: they share its copy on the disk.
  const before = beingRead.get(where);
  const reading = (async () => {
    await before?.catch(() => undefined);
    return inTurn(() => readSource(source, opts));
  })();
  beingRead.set(where, reading);
  try {
    return await reading;
  } finally {
    if (beingRead.get(where) === reading) beingRead.delete(where);
  }
}
const beingRead = new Map<string, Promise<Inspection>>();

async function readSource(source: string, opts: IndexerOptions): Promise<Inspection> {
  const { ref } = parseSource(source);
  const ctx = indexerContext(opts.env);
  await assertRoom(ctx.git.cacheDir, opts.minFreeBytes);

  let refs;
  try {
    // In a subgroup of GitLab, the address alone does not say where the repository ends.
    await settleRepository(ref, ctx.git);
    refs = await lsRemote(repoLocation(ref, ctx.git));
  } catch (e) {
    throw new IndexError(
      422,
      'SOURCE_UNREACHABLE',
      `repository unreachable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const base = baseOf(ref);
  const shortName = ref.virtualPath ? ref.virtualPath.split('/').pop()! : ref.repo!;
  const tagged = versionsFromTags(refs.tags.keys(), shortName);
  const ordered = semver.rsort([...tagged.keys()]).filter((v) => semver.prerelease(v) === null);
  const targets: Array<{ version: string; ref: string | undefined }> = ordered
    .slice(0, opts.maxVersions ?? 10)
    .map((v) => ({ version: v, ref: tagged.get(v)! }));
  // Without a SemVer tag, the default branch stands in for a version.
  if (targets.length === 0) targets.push({ version: refs.defaultBranch ?? 'HEAD', ref: ref.ref });

  const versions: Inspection['versions'] = [];
  const skipped: Inspection['skipped'] = [];
  for (const t of targets) {
    const dep = t.ref ? `${base}#${t.ref}` : base;
    try {
      const wholeTree = await assertReasonable(ref, ctx, t.ref, opts.maxBytes);
      const info = await inspectPackage(ctx, dep, { includeText: true, wholeTree });
      versions.push({
        version: t.version,
        ref: t.ref ?? refs.defaultBranch ?? 'HEAD',
        info,
        readme: await readReadme(ref, ctx, info.commit),
      });
    } catch (e) {
      skipped.push({ ref: t.ref ?? 'HEAD', reason: e instanceof Error ? e.message : String(e) });
    }
  }
  // In a repository whose tags version something else (a monorepo), or predate the folder, no
  // tagged version holds the package: its default branch stands in for a version.
  let fromTags = ordered.length > 0;
  if (versions.length === 0 && fromTags) {
    try {
      const wholeTree = await assertReasonable(ref, ctx, undefined, opts.maxBytes);
      const info = await inspectPackage(ctx, base, { includeText: true, wholeTree });
      versions.push({
        version: refs.defaultBranch ?? 'HEAD',
        ref: refs.defaultBranch ?? 'HEAD',
        info,
        readme: await readReadme(ref, ctx, info.commit),
      });
      fromTags = false;
      skipped.length = 0;
    } catch (e) {
      skipped.push({ ref: refs.defaultBranch ?? 'HEAD', reason: e instanceof Error ? e.message : String(e) });
    }
  }
  if (versions.length === 0) {
    throw new IndexError(
      422,
      'PACKAGE_INVALID',
      `no readable version: ${skipped.map((s) => `${s.ref} — ${s.reason}`).join('; ')}`,
    );
  }
  const summary = versions[0]!.info.summary;
  const clean = versions.findIndex((v) => !v.info.blocked);
  return {
    source: base,
    ref,
    name: summary.name,
    description: summary.description ?? null,
    license: summary.license ?? (await readLicense(ref, ctx, versions[0]!.info.commit)),
    inferredTools: toolsFromSummary(summary),
    nativePlugin: summary.layout === 'plugin',
    versions,
    latestClean: clean === -1 ? undefined : clean,
    hasTags: fromTags,
    changedAt: await lastChange(ref, ctx, versions[clean === -1 ? 0 : clean]!.info.commit),
    skipped,
  };
}

export interface IndexOverrides {
  name?: string;
  tags?: string[];
  tools?: string[];
  /** Forced status (premium validation workflow). */
  status?: 'published' | 'pending';
  /** Account that adds the package; kept when the package already exists. */
  ownerUserId?: number;
}

/**
 * Writes what `inspectSource` found. The most recent version that passes the scan becomes the
 * latest one; when none passes, the package is `blocked`. A package taken down by a moderator
 * stays down, and one waiting for a validation keeps waiting.
 */
export function writeIndex(
  db: Db,
  catalogId: number,
  insp: Inspection,
  overrides: IndexOverrides = {},
): IndexResult {
  const name = overrides.name ?? insp.name;
  const latest = insp.versions[insp.latestClean ?? 0]!;
  const allBlocked = insp.latestClean === undefined;
  const now = new Date().toISOString();

  const write = db.transaction((): { id: number; status: PackageStatus } => {
    const existing = db
      .prepare('SELECT * FROM packages WHERE catalog_id = ? AND name = ?')
      .get(catalogId, name) as PackageRow | undefined;
    if (existing && existing.source !== insp.source)
      throw new IndexError(
        409,
        'NAME_TAKEN',
        `a package "${name}" already exists in this catalog with another source; give this one another name with the "name" field`,
      );
    const statedTools: string[] | null =
      overrides.tools ??
      (existing?.declared_tools ? (JSON.parse(existing.declared_tools) as string[]) : null);
    let status: PackageStatus;
    let reason: string | null;
    if (existing?.status === 'removed') {
      status = 'removed';
      reason = existing.status_reason;
    } else if (allBlocked) {
      status = 'blocked';
      reason = 'the security scan blocks every indexed version';
    } else {
      status = overrides.status ?? (existing?.status === 'pending' ? 'pending' : 'published');
      reason = null;
    }
    const values = {
      source: insp.source,
      description: insp.description,
      license: insp.license,
      tools: JSON.stringify(statedTools ?? insp.inferredTools),
      declared_tools: statedTools ? JSON.stringify(statedTools) : null,
      tags: JSON.stringify(overrides.tags ?? (existing ? (JSON.parse(existing.tags) as string[]) : [])),
      native_plugin: insp.nativePlugin ? 1 : 0,
      latest_version: latest.version,
      latest_ref: insp.hasTags ? latest.ref : null,
      status,
      status_reason: reason,
      now,
      // Not the time of this reading, which comes back every few hours whether anything changed or not.
      changed: insp.changedAt ?? existing?.updated_at ?? now,
    };
    let packageId: number;
    if (existing) {
      packageId = existing.id;
      db.prepare(
        `UPDATE packages SET description=@description, license=@license, tools=@tools, declared_tools=@declared_tools, tags=@tags,
         native_plugin=@native_plugin, latest_version=@latest_version, latest_ref=@latest_ref, status=@status,
         status_reason=@status_reason, refreshed_at=@now, updated_at=@changed WHERE id=@id`,
      ).run({ ...values, id: packageId });
    } else {
      const info = db
        .prepare(
          `INSERT INTO packages (catalog_id, name, source, description, license, tools, declared_tools, tags, native_plugin,
           latest_version, latest_ref, status, status_reason, owner_user_id, refreshed_at, created_at, updated_at)
           VALUES (@catalog_id, @name, @source, @description, @license, @tools, @declared_tools, @tags, @native_plugin,
           @latest_version, @latest_ref, @status, @status_reason, @owner, @now, @now, @changed)`,
        )
        .run({ ...values, catalog_id: catalogId, name, owner: overrides.ownerUserId ?? null });
      packageId = Number(info.lastInsertRowid);
    }
    for (const v of insp.versions) writeVersion(db, packageId, v, now);
    return { id: packageId, status };
  });
  const out = write();
  return {
    packageId: out.id,
    name,
    versions: insp.versions.map((v) => v.version),
    scanBlocked: allBlocked,
    status: out.status,
    skipped: insp.skipped,
  };
}

/** Order of the versions of a package: the numbers from the last one down, then the branches. */
export function mostRecentFirst(a: VersionRow, b: VersionRow): number {
  const [x, y] = [semver.valid(a.version), semver.valid(b.version)];
  if (x && y) return semver.rcompare(x, y);
  return Number(y !== null) - Number(x !== null) || b.id - a.id;
}

/**
 * Writes a version. The packages are read again every few hours and nearly never change: only what
 * differs from the last reading is written, and the date of this one.
 */
function writeVersion(db: Db, packageId: number, v: Inspection['versions'][number], now: string): void {
  const row = {
    version: v.version,
    commit_sha: v.info.commit ?? null,
    tree_sha256: v.info.treeSha256 ?? null,
    summary: JSON.stringify(v.info.summary),
    scan_blocked: v.info.blocked ? 1 : 0,
    findings: JSON.stringify(v.info.findings),
    readme: v.readme,
  };
  // The same version number under another tag: what the repository says now replaces it.
  db.prepare('DELETE FROM package_versions WHERE package_id = ? AND version = ? AND ref <> ?').run(
    packageId,
    v.version,
    v.ref,
  );
  const before = db
    .prepare('SELECT * FROM package_versions WHERE package_id = ? AND ref = ?')
    .get(packageId, v.ref) as VersionRow | undefined;
  let id: number;
  if (!before) {
    const info = db
      .prepare(
        `INSERT INTO package_versions (package_id, version, ref, commit_sha, tree_sha256, summary, scan_blocked, findings, indexed_at, readme)
         VALUES (@package_id, @version, @ref, @commit_sha, @tree_sha256, @summary, @scan_blocked, @findings, @now, @readme)`,
      )
      .run({ ...row, package_id: packageId, ref: v.ref, now });
    id = Number(info.lastInsertRowid);
  } else {
    id = before.id;
    if ((Object.keys(row) as Array<keyof typeof row>).every((k) => row[k] === before[k]))
      db.prepare('UPDATE package_versions SET indexed_at = ? WHERE id = ?').run(now, id);
    else
      db.prepare(
        `UPDATE package_versions SET version=@version, commit_sha=@commit_sha, tree_sha256=@tree_sha256, summary=@summary,
         scan_blocked=@scan_blocked, findings=@findings, indexed_at=@now, readme=@readme WHERE id=@id`,
      ).run({ ...row, now, id });
  }

  const known = new Map(
    (db.prepare('SELECT * FROM package_files WHERE version_id = ?').all(id) as FileRow[]).map((f) => [
      f.path,
      f,
    ]),
  );
  const textId = textStore(db);
  const put = db.prepare(
    `INSERT INTO package_files (version_id, path, size, sha256, text_id) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (version_id, path) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256, text_id = excluded.text_id`,
  );
  for (const f of v.info.files) {
    const text = f.text ?? null;
    const sha256 = sha256Hex(text ?? `${f.path}:${f.size}`);
    const old = known.get(f.path);
    known.delete(f.path);
    if (old && old.size === f.size && old.sha256 === sha256 && (old.text_id === null) === (text === null))
      continue;
    put.run(id, f.path, f.size, sha256, text === null ? null : textId(sha256, text));
  }
  // What is left is no longer in this version. Last: a renamed file keeps its text.
  const gone = db.prepare('DELETE FROM package_files WHERE id = ?');
  for (const f of known.values()) gone.run(f.id);
}

/** Reads a repository and writes its index (see `inspectSource` and `writeIndex`). */
export async function indexPackage(
  db: Db,
  catalogId: number,
  source: string,
  overrides: IndexOverrides,
  opts: IndexerOptions = {},
): Promise<IndexResult> {
  return writeIndex(db, catalogId, await inspectSource(source, opts), overrides);
}
