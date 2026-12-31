import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';

const CHECK = fileURLToPath(new URL('../docker/health.mjs', import.meta.url));
const running: ChildProcess[] = [];

/** A program that listens after `delay` ms, and the health check that watches it. */
async function watched(delay = 0) {
  const dir = await tmpDir('agenteca-health-');
  const script = path.join(dir, 'program.mjs');
  await writeFile(
    script,
    `import { createServer } from 'node:http';
     const server = createServer((_, res) => res.end('ok'));
     process.stdout.write('started\\n');
     setTimeout(() => server.listen(0, '127.0.0.1', () => process.stdout.write('port ' + server.address().port + '\\n')), ${delay});`,
  );
  const program = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  running.push(program);
  let port = '1';
  for await (const line of program.stdout.setEncoding('utf8').iterator({ destroyOnReturn: false })) {
    port = /port (\d+)/.exec(line)?.[1] ?? port;
    if (port !== '1' || delay) break;
  }
  const check = async (): Promise<number> => {
    const run = spawn(process.execPath, [CHECK, `http://127.0.0.1:${port}/`, script], {
      env: {
        ...process.env,
        AGENTECA_HEALTH_FILE: path.join(dir, 'health.json'),
        AGENTECA_HEALTH_WAIT_MS: '1000',
      },
      stdio: 'ignore',
    });
    return (await once(run, 'exit'))[0] as number;
  };
  const checks = async (n: number): Promise<number[]> => {
    const codes = [];
    for (let i = 0; i < n; i++) codes.push(await check());
    return codes;
  };
  return { program, checks };
}

afterEach(() => {
  for (const program of running.splice(0)) program.kill('SIGKILL');
});

// The check reads /proc, as in the container.
describe.skipIf(process.platform !== 'linux')('health check of the container', () => {
  it('stops a program that no longer answers, so that Docker starts it again', async () => {
    const { program, checks } = await watched();
    expect(await checks(1)).toEqual([0]);
    program.kill('SIGSTOP');
    expect(await checks(3)).toEqual([1, 1, 1]);
    expect(program.signalCode).toBeNull();
    const end = once(program, 'exit');
    expect(await checks(1)).toEqual([1]);
    expect((await end)[1]).toBe('SIGKILL');
  });

  it('forgets the checks missed before an answer', async () => {
    const { program, checks } = await watched();
    await checks(1);
    program.kill('SIGSTOP');
    await checks(3);
    program.kill('SIGCONT');
    expect(await checks(1)).toEqual([0]);
    program.kill('SIGSTOP');
    expect(await checks(3)).toEqual([1, 1, 1]);
    expect(program.signalCode).toBeNull();
  });

  it('leaves alone a program that has not answered yet, however long it takes to start', async () => {
    const { program, checks } = await watched(60_000);
    expect(await checks(6)).toEqual([1, 1, 1, 1, 1, 1]);
    expect([program.exitCode, program.signalCode]).toEqual([null, null]);
  });
});
