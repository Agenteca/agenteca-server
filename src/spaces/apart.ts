import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SourceError, type SourceProblem } from './errors.js';
import type { Job, JobDone } from './job.js';

/** What the process of a job answers. */
export type JobAnswer = { done: JobDone } | { problem: SourceProblem; message: string };

/** Memory of the objects of a job, in MB. The files it reads, bounded by `find.ts`, come on top. */
const HEAP_MB = 320;
/** All that a job can take, whatever each of its steps takes. */
const MAX_MS = 8 * 60 * 1000;
/** Certificates of a company, when its server is installed inside it. Nothing else is given: no secret. */
const GIVEN = ['PATH', 'GIT_SSL_CAINFO', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

/**
 * Reads a repository in a process of its own. Its content is written by strangers: whatever it is made to
 * cost, the server goes on answering, and what goes wrong stops with that process.
 */
export function runApart(
  job: Job,
  { heapMb = HEAP_MB, maxMs = MAX_MS }: { heapMb?: number; maxMs?: number } = {},
): Promise<JobDone> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const name of GIVEN) if (process.env[name]) env[name] = process.env[name];
    const child = fork(fileURLToPath(new URL('./job-process.js', import.meta.url)), [], {
      env,
      execArgv: [`--max-old-space-size=${heapMb}`],
      // Buffers go through as they are.
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      // Its own group, with every git it starts: all of them stop together.
      detached: true,
    });
    let answer: JobAnswer | undefined;
    const stop = (): void => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // Already over.
      }
    };
    const timer = setTimeout(() => {
      answer ??= { problem: 'REPOSITORY_UNREADABLE', message: 'the repository took too long to be read' };
      stop();
    }, maxMs);
    child.on('message', (message) => {
      answer ??= message as JobAnswer;
      stop();
    });
    child.on('error', (e) => {
      // Not started, or a message that did not go: there may be no `exit`.
      answer ??= { problem: 'REPOSITORY_UNREADABLE', message: `the reading cannot be started: ${e.message}` };
      stop();
      if (child.pid === undefined) over();
    });
    child.on('exit', () => {
      // A git that it had started outlives it when it is the one that stopped.
      stop();
      over();
    });
    const over = (): void => {
      clearTimeout(timer);
      // Stopped by itself, or by the system: it needed more memory than what it had.
      answer ??= {
        problem: 'REPOSITORY_TOO_LARGE',
        message: 'the repository takes too much memory to be read',
      };
      if ('done' in answer) resolve(answer.done);
      else reject(new SourceError(answer.problem, answer.message));
    };
    // The key goes neither in the arguments nor in the variables, which other programs can list.
    if (child.pid !== undefined) child.send(job);
  });
}
