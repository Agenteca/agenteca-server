// Health check of the container:   node health.mjs <address> <script of the program>
//
// Docker starts again a program that stops, but not one that no longer answers: it only calls it "unhealthy",
// and the site stays down. When the program has left four checks in a row without an answer (two to three
// minutes), this one stops it, and Docker starts it again (`restart: unless-stopped`).
// A program that has not answered yet since it started is left alone: a change of the database can be long.
// The same file is in agenteca-server and in agenteca-web.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const [address, script] = process.argv.slice(2);
const STATE = process.env.AGENTECA_HEALTH_FILE || '/tmp/agenteca-health.json';
const WAIT_MS = Number(process.env.AGENTECA_HEALTH_WAIT_MS || 10_000);
const MISSED = 4;

/** The program to watch, told apart from an earlier one that had the same number by when it started. */
function program() {
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[1] !== script) continue;
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return { pid: Number(pid), id: `${pid}:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}` };
    } catch {
      // Ended in the meantime, or belongs to someone else.
    }
  }
  return undefined;
}

/** Checks missed in a row by this program; undefined when it has never answered. */
function missedBy(id) {
  try {
    const state = JSON.parse(readFileSync(STATE, 'utf8'));
    return state.id === id ? state.missed : undefined;
  } catch {
    return undefined;
  }
}

const answers = await fetch(address, { signal: AbortSignal.timeout(WAIT_MS) }).then(
  (r) => r.ok,
  () => false,
);
const found = program();
if (found) {
  const before = missedBy(found.id);
  const missed = answers ? 0 : before === undefined ? undefined : before + 1;
  try {
    if (missed !== undefined) writeFileSync(STATE, JSON.stringify({ id: found.id, missed }));
  } catch {
    // Without a place to count, the check only says whether the program answers.
  }
  if (missed >= MISSED) {
    process.stdout.write(
      `no answer to ${missed} checks in a row: ${script} is stopped, to be started again\n`,
    );
    process.kill(found.pid, 'SIGKILL');
  }
}
process.exit(answers ? 0 : 1);
