import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  contentFingerprint,
  deployableTargets,
  type Finding,
  hasBlocking,
  parseLockfile,
  readPackage,
  scanFiles,
  summarizePackage,
} from '@agenteca/core';
import { toolsFromSummary } from '../indexer.js';
import type { PrivateRepository, RepositoryFile } from './git.js';

/** An extension found in a repository. Its files are not kept: only what describes them. */
export interface FoundExtension {
  /** Its folder in the repository, empty at the root. */
  folder: string;
  name: string;
  description: string | null;
  license: string | null;
  version: string | null;
  tools: string[];
  nativePlugin: boolean;
  /** What it contains, as `summarizePackage` says it. */
  summary: Omit<ReturnType<typeof summarizePackage>, 'name' | 'description'>;
  files: Array<{ path: string; size: number }>;
  findings: Finding[];
  blocked: boolean;
  /** Changes when one of its files does. */
  fingerprint: string;
}

/** A folder that looks like an extension and could not be read. */
export interface UnreadFolder {
  folder: string;
  reason: 'too-large' | 'unreadable';
}

export interface Findings {
  extensions: FoundExtension[];
  unread: UnreadFolder[];
  /** The repository holds more extensions than what is read. */
  truncated: boolean;
}

const MAX_EXTENSIONS = 200;
/** Files of one extension, as many as the installation accepts. */
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_BYTES = 50 * 1024 * 1024;
/** What is read of one repository, a file kept in two extensions counting twice. */
const MAX_READ_BYTES = 200 * 1024 * 1024;
/** Lock files say what comes from elsewhere. Beyond, what they list is shown rather than hidden. */
const MAX_LOCKS = 50;
const MAX_LOCK_BYTES = 1024 * 1024;
const MAX_UNREAD = 100;
/** Remarks of the security check kept for one extension, the most serious first. */
const MAX_FINDINGS = 100;
/** Room of what describes one extension, then all those of a repository. */
const MAX_DESCRIBED = 1024 * 1024;
const MAX_ALL_DESCRIBED = 10 * 1024 * 1024;
const SEVERITIES: Array<Finding['severity']> = ['critical', 'warning', 'info'];

/** Folders filled by a package manager: what is in them belongs to someone else. */
const INSTALLED = /(^|\/)(node_modules|apm_modules|vendor|\.git)\//;
const LOCK_FILES = /(^|\/)apm\.lock(\.yaml)?$/;

export interface Candidate {
  folder: string;
  kind: 'package' | 'skill';
  /** The file that shows there is an extension. */
  marker: string;
  files: RepositoryFile[];
}

const inFolder = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);
const folderOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const depth = (folder: string): number => (folder ? folder.split('/').length : 0);

/** Folders that may hold an extension, the outermost first and the packages before the lone skills. */
export function candidates(files: RepositoryFile[]): Candidate[] {
  const kept = files.filter((f) => !INSTALLED.test(f.path));
  const found = new Map<string, Candidate>();
  const add = (folder: string, kind: Candidate['kind'], marker: string): void => {
    if (!found.has(folder)) found.set(folder, { folder, kind, marker, files: [] });
  };
  const paths = new Set(kept.map((f) => f.path));
  const folders = new Set<string>();
  for (const p of paths) for (let f = folderOf(p); f && !folders.has(f); f = folderOf(f)) folders.add(f);
  for (const p of paths) {
    const folder = folderOf(p);
    if (p.endsWith('.claude-plugin/plugin.json')) add(folderOf(folder), 'package', p);
    // Without anything of its own, the manifest is the list of what a project uses.
    else if (
      path.posix.basename(p) === 'apm.yml' &&
      (folders.has(inFolder(folder, '.apm')) ||
        folders.has(inFolder(folder, 'hooks')) ||
        paths.has(inFolder(folder, 'SKILL.md')))
    )
      add(folder, 'package', p);
  }
  for (const p of paths) if (path.posix.basename(p) === 'SKILL.md') add(folderOf(p), 'skill', p);
  // Each file goes to every candidate above it, up to one more than what can be read.
  const above = new Map<string, Candidate[]>();
  const candidatesAbove = (folder: string): Candidate[] => {
    const before = above.get(folder);
    if (before) return before;
    const own = found.get(folder);
    const all = [...(folder ? candidatesAbove(folderOf(folder)) : []), ...(own ? [own] : [])];
    above.set(folder, all);
    return all;
  };
  for (const f of kept)
    for (const c of candidatesAbove(folderOf(f.path))) if (c.files.length <= MAX_FILES) c.files.push(f);
  return [...found.values()].sort(
    (a, b) =>
      Number(a.kind === 'skill') - Number(b.kind === 'skill') ||
      depth(a.folder) - depth(b.folder) ||
      // The original before the copies that tools keep in their own folders (.claude/skills…).
      Number(/(^|\/)\./.test(a.folder)) - Number(/(^|\/)\./.test(b.folder)) ||
      (a.folder < b.folder ? -1 : 1),
  );
}

/** The files of a candidate that are read, unless there is too much in it. `sizes`: by object id. */
export function readableFiles(c: Candidate, sizes: Map<string, number>): RepositoryFile[] | 'too-large' {
  if (c.files.length > MAX_FILES) return 'too-large';
  if (c.files.reduce((sum, f) => sum + sizes.get(f.oid)!, 0) > MAX_BYTES) return 'too-large';
  return c.files.filter((f) => sizes.get(f.oid)! <= MAX_FILE_BYTES);
}

/** Finds the extensions of a repository, and reads them like the public catalog does. Runs nothing. */
export async function findExtensions(
  repository: PrivateRepository,
  files: RepositoryFile[],
  repositoryName: string,
  workDir: string,
): Promise<Findings> {
  const locks = files.filter((f) => LOCK_FILES.test(f.path) && !INSTALLED.test(f.path)).slice(0, MAX_LOCKS);
  const all = candidates(files);
  const looked = all.filter((c) => c.files.length <= MAX_FILES).slice(0, 2 * MAX_EXTENSIONS);
  const sizes = await repository.sizes([...locks, ...looked.flatMap((c) => c.files)]);
  const small = locks.filter((f) => sizes.get(f.oid)! <= MAX_LOCK_BYTES);
  const installed = installedFiles(small, await repository.read(small));

  const out: Findings = { extensions: [], unread: [], truncated: false };
  const cannotRead = (folder: string, reason: UnreadFolder['reason']): void => {
    if (out.unread.length < MAX_UNREAD) out.unread.push({ folder, reason });
  };
  /** Files that belong to an extension already found. */
  const taken = new Set<string>();
  const seen = new Set<string>();
  let read = 0;
  let described = 0;
  for (const c of all) {
    if (taken.has(c.marker) || installed.has(c.marker) || installed.has(c.folder)) continue;
    if (c.files.length <= MAX_FILES && !c.files.every((f) => sizes.has(f.oid))) {
      out.truncated = true;
      break;
    }
    const wanted = readableFiles(c, sizes);
    if (wanted === 'too-large') {
      cannotRead(c.folder, 'too-large');
      continue;
    }
    read += wanted.reduce((sum, f) => sum + sizes.get(f.oid)!, 0);
    if (out.extensions.length >= MAX_EXTENSIONS || read > MAX_READ_BYTES) {
      out.truncated = true;
      break;
    }
    const contents = await repository.read(wanted);
    let extension: FoundExtension | undefined;
    try {
      extension = (await readCandidate(c, contents, repositoryName, workDir))?.extension;
    } catch {
      cannotRead(c.folder, 'unreadable');
      continue;
    }
    // Nothing in it: the skills below, if there are any, are looked at on their own.
    if (!extension) continue;
    for (const f of extension.files) taken.add(inFolder(c.folder, f.path));
    // The same skill kept for several tools (.claude/skills, .cursor/skills…) is shown once.
    if (seen.has(extension.fingerprint)) continue;
    seen.add(extension.fingerprint);
    const room = roomOf(extension);
    if (room > MAX_DESCRIBED) {
      cannotRead(c.folder, 'too-large');
      continue;
    }
    described += room;
    if (described > MAX_ALL_DESCRIBED) {
      out.truncated = true;
      break;
    }
    out.extensions.push(extension);
  }
  return out;
}

/** Characters that describe an extension, once kept. */
export const roomOf = (e: Pick<FoundExtension, 'summary' | 'files' | 'findings'>): number =>
  JSON.stringify([e.summary, e.files, e.findings]).length;

/** Files that `ahub` or `apm` wrote in this repository: copies of extensions that live elsewhere. */
function installedFiles(locks: RepositoryFile[], contents: Map<string, Buffer>): Set<string> {
  const out = new Set<string>();
  for (const f of locks) {
    try {
      const lock = parseLockfile(contents.get(f.oid)!.toString('utf8'), f.path);
      const folder = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
      for (const entry of lock.dependencies)
        for (const p of entry.deployed_files ?? []) out.add(inFolder(folder, p.replace(/\/+$/, '')));
    } catch {
      // Unreadable: what it lists is shown rather than hidden.
    }
  }
  return out;
}

const short = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** One file of an extension, with its content. */
export interface ExtensionFile {
  path: string;
  bytes: Buffer;
  executable: boolean;
}

/** Reads one folder: what describes its extension, and the files this was read from. */
export async function readCandidate(
  c: Candidate,
  /** Of the files to read, by object id: the others are left out. */
  contents: Map<string, Buffer>,
  repositoryName: string,
  workDir: string,
): Promise<{ extension: FoundExtension; files: ExtensionFile[] } | undefined> {
  const dir = await mkdtemp(path.join(workDir, 'extension-'));
  try {
    const own = c.files.map((f) => ({ ...f, path: c.folder ? f.path.slice(c.folder.length + 1) : f.path }));
    for (const f of own) {
      const bytes = contents.get(f.oid);
      if (!bytes) continue;
      const target = path.join(dir, ...f.path.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { mode: f.executable ? 0o700 : 0o600 });
    }
    const content = await readPackage(dir, c.folder ? path.posix.basename(c.folder) : repositoryName);
    const pieces = [
      content.skills,
      content.agents,
      content.prompts,
      content.instructions,
      content.hooks,
      content.mcp,
    ];
    if (pieces.every((p) => p.length === 0)) return undefined;
    const findings = scanFiles(content.sourceFiles.map((f) => ({ path: f.relPath, bytes: f.bytes })));
    const { name, description, ...summary } = {
      ...summarizePackage(content),
      deployableTargets: deployableTargets(content),
    };
    const files = content.sourceFiles
      .map((f) => ({ path: f.relPath, bytes: f.bytes, executable: f.executable }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    const extension: FoundExtension = {
      folder: c.folder,
      name: short(name, 200),
      description: description === undefined ? null : short(description, 2000),
      license: content.license === undefined ? null : short(content.license, 200),
      version: content.version === undefined ? null : short(content.version, 100),
      tools: toolsFromSummary(summary),
      nativePlugin: content.layout === 'plugin',
      summary,
      files: files.map((f) => ({ path: f.path, size: f.bytes.length })),
      findings: SEVERITIES.flatMap((s) => findings.filter((f) => f.severity === s)).slice(0, MAX_FINDINGS),
      blocked: hasBlocking(findings),
      fingerprint: contentFingerprint(content.sourceFiles),
    };
    return { extension, files };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
