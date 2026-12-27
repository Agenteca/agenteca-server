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
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  for (const p of paths) {
    const folder = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    if (p.endsWith('.claude-plugin/plugin.json')) add(folder.split('/').slice(0, -1).join('/'), 'package', p);
    // Without anything of its own, the manifest is the list of what a project uses.
    else if (
      path.posix.basename(p) === 'apm.yml' &&
      (folders.has(inFolder(folder, '.apm')) ||
        folders.has(inFolder(folder, 'hooks')) ||
        paths.has(inFolder(folder, 'SKILL.md')))
    )
      add(folder, 'package', p);
  }
  for (const p of paths)
    if (path.posix.basename(p) === 'SKILL.md')
      add(p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '', 'skill', p);
  // Each file goes to every candidate above it.
  for (const f of kept) {
    const parts = f.path.split('/');
    for (let i = 0; i < parts.length; i++) found.get(parts.slice(0, i).join('/'))?.files.push(f);
  }
  return [...found.values()].sort(
    (a, b) =>
      Number(a.kind === 'skill') - Number(b.kind === 'skill') ||
      depth(a.folder) - depth(b.folder) ||
      // The original before the copies that tools keep in their own folders (.claude/skills…).
      Number(/(^|\/)\./.test(a.folder)) - Number(/(^|\/)\./.test(b.folder)) ||
      (a.folder < b.folder ? -1 : 1),
  );
}

/** Finds the extensions of a repository, and reads them like the public catalog does. Runs nothing. */
export async function findExtensions(
  repository: PrivateRepository,
  files: RepositoryFile[],
  repositoryName: string,
  workDir: string,
): Promise<Findings> {
  const locks = files.filter((f) => LOCK_FILES.test(f.path) && !INSTALLED.test(f.path));
  const all = candidates(files);
  const readable = all.filter((c) => c.files.length <= MAX_FILES).slice(0, 2 * MAX_EXTENSIONS);
  const contents = await repository.read([...locks, ...readable.flatMap((c) => c.files)]);
  const installed = installedFiles(locks, contents);

  const out: Findings = { extensions: [], unread: [], truncated: false };
  /** Files that belong to an extension already found. */
  const taken = new Set<string>();
  const seen = new Set<string>();
  for (const c of all) {
    if (taken.has(c.marker) || installed.has(c.marker) || installed.has(c.folder)) continue;
    if (c.files.length > MAX_FILES) {
      out.unread.push({ folder: c.folder, reason: 'too-large' });
      continue;
    }
    if (out.extensions.length >= MAX_EXTENSIONS || !c.files.every((f) => contents.has(f.oid))) {
      out.truncated = true;
      break;
    }
    if (c.files.reduce((sum, f) => sum + contents.get(f.oid)!.length, 0) > MAX_BYTES) {
      out.unread.push({ folder: c.folder, reason: 'too-large' });
      continue;
    }
    let extension: FoundExtension | undefined;
    try {
      extension = (await readCandidate(c, contents, repositoryName, workDir))?.extension;
    } catch {
      out.unread.push({ folder: c.folder, reason: 'unreadable' });
      continue;
    }
    // Nothing in it: the skills below, if there are any, are looked at on their own.
    if (!extension) continue;
    for (const f of extension.files) taken.add(inFolder(c.folder, f.path));
    // The same skill kept for several tools (.claude/skills, .cursor/skills…) is shown once.
    if (seen.has(extension.fingerprint)) continue;
    seen.add(extension.fingerprint);
    out.extensions.push(extension);
  }
  return out;
}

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

/** One file of an extension, with its content. */
export interface ExtensionFile {
  path: string;
  bytes: Buffer;
  executable: boolean;
}

/** Reads one folder: what describes its extension, and the files this was read from. */
export async function readCandidate(
  c: Candidate,
  contents: Map<string, Buffer>,
  repositoryName: string,
  workDir: string,
): Promise<{ extension: FoundExtension; files: ExtensionFile[] } | undefined> {
  const dir = await mkdtemp(path.join(workDir, 'extension-'));
  try {
    const own = c.files.map((f) => ({ ...f, path: c.folder ? f.path.slice(c.folder.length + 1) : f.path }));
    for (const f of own) {
      const bytes = contents.get(f.oid)!;
      if (bytes.length > MAX_FILE_BYTES) continue;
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
      name,
      description: description ?? null,
      license: content.license ?? null,
      version: content.version ?? null,
      tools: toolsFromSummary(summary),
      nativePlugin: content.layout === 'plugin',
      summary,
      files: files.map((f) => ({ path: f.path, size: f.bytes.length })),
      findings,
      blocked: hasBlocking(findings),
      fingerprint: contentFingerprint(content.sourceFiles),
    };
    return { extension, files };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
