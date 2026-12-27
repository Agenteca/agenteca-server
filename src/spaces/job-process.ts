/** Program started by `runApart`: does one job, says how it went, and waits to be stopped. */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import type { JobAnswer } from './apart.js';
import { SourceError } from './errors.js';
import { type Job, runJob } from './job.js';

try {
  // The server comes first for the processor, and last when the system has to take memory back.
  os.setPriority(10);
  writeFileSync('/proc/self/oom_score_adj', '1000');
} catch {
  // Not on this system.
}
// The server has stopped: nobody waits for this any more.
process.on('disconnect', () => process.kill(-process.pid, 'SIGKILL'));
process.once('message', (job: Job) => {
  void runJob({ ...job, limits: { ...job.limits, apart: true } })
    .then(
      (done): JobAnswer => ({ done }),
      (e: unknown): JobAnswer => ({
        problem: e instanceof SourceError ? e.code : 'REPOSITORY_UNREADABLE',
        message: e instanceof Error ? e.message : String(e),
      }),
    )
    .then((answer) => process.send!(answer));
});
