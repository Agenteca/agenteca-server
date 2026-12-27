import path from 'node:path';
import {
  candidates,
  type ExtensionFile,
  type Findings,
  findExtensions,
  readableFiles,
  readCandidate,
} from './find.js';
import { type CopyLimits, PrivateRepository } from './git.js';
import type { NetworkRules } from './network.js';

/** Room that the files of one extension can take, to be sent whole. */
const MAX_DELIVERY_BYTES = 20 * 1024 * 1024;

/** One repository to copy and read. */
export interface Job {
  cloneUrl: string;
  /** What git sends to the host: this repository, for a short time. */
  authorization: string;
  /** Name of the repository, for an extension that has none. */
  name: string;
  /** Folder of this reading alone, erased by who asks; the copy goes in `git`. */
  work: string;
  /** Commit whose extensions are known: they are looked for again when the repository has another one. */
  known: string | null;
  /** Folder of the extension whose files are wanted. */
  folder?: string;
  rules?: NetworkRules;
  limits?: CopyLimits;
}

/** The files of an extension, and what the security check says of them. */
export interface ReadExtension {
  fingerprint: string;
  blocked: boolean;
  files: ExtensionFile[];
}

export interface JobDone {
  commit: string;
  found?: Findings;
  extension?: ReadExtension | 'gone' | 'too-large';
}

/** Runs a job: here, or in another process (`runApart`). */
export type JobRunner = (job: Job) => Promise<JobDone>;

/** The heavy part of a reading, all in this process: `runApart` keeps the server out of it. */
export async function runJob(job: Job): Promise<JobDone> {
  const { cloneUrl, authorization, rules, limits, name, work } = job;
  const git = await PrivateRepository.open(cloneUrl, authorization, path.join(work, 'git'), rules, limits);
  const { commit, files } = await git.list();
  const done: JobDone = { commit };
  // Something has changed there since the last reading: it goes through the security check first.
  if (commit !== job.known) done.found = await findExtensions(git, files, name, work);
  if (job.folder !== undefined) {
    const candidate = candidates(files).find((c) => c.folder === job.folder);
    done.extension = candidate ? await filesOf(candidate, git, name, work) : 'gone';
  }
  return done;
}

async function filesOf(
  candidate: ReturnType<typeof candidates>[number],
  git: PrivateRepository,
  name: string,
  work: string,
): Promise<JobDone['extension']> {
  const wanted = readableFiles(candidate, await git.sizes(candidate.files));
  if (typeof wanted === 'string') return 'too-large';
  const read = await readCandidate(candidate, await git.read(wanted), name, work);
  if (!read) return 'gone';
  if (read.files.reduce((sum, f) => sum + f.bytes.length, 0) > MAX_DELIVERY_BYTES) return 'too-large';
  const { fingerprint, blocked } = read.extension;
  return { fingerprint, blocked, files: read.files };
}
