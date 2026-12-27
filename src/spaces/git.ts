import { spawn } from 'node:child_process';
import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SourceError } from './errors.js';
import { type NetworkRules, resolveHost } from './network.js';

/** One regular file of a repository. */
export interface RepositoryFile {
  path: string;
  oid: string;
  executable: boolean;
}

export interface CopyLimits {
  /** Time given to one git command. */
  timeoutMs?: number;
  /** Room one repository can take on the disk while it is read. */
  maxBytes?: number;
  /** In a process made for this reading, which is stopped whole: git starts no group of its own. */
  apart?: boolean;
}

/** Files of one repository: the list alone takes 100 bytes for each. */
const MAX_LISTED = 300_000;
const MAX_LIST_BYTES = 64 * 1024 * 1024;
/** What git says of a repository without giving any of its files. */
const MAX_ANSWER_BYTES = 1024 * 1024;
/** Folders in folders: no extension is that far, and each level adds to what the others cost. */
const MAX_DEPTH = 40;

/**
 * Reads one private repository with the key of its source: the last commit of its default branch, the
 * list of its files, then only the files asked for. The copy lives in `dir`, which the caller erases.
 *
 * git runs apart from the rest of the server: none of its settings, saved passwords or variables. The
 * key is given through the environment of the command, so that it is neither in its arguments, which
 * the other programs of the machine can list, nor in the copy.
 */
export class PrivateRepository {
  private constructor(
    private readonly url: string,
    private readonly dir: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly limits: Required<CopyLimits>,
  ) {}

  static async open(
    cloneUrl: string,
    authorization: string,
    dir: string,
    rules: NetworkRules = {},
    limits: CopyLimits = {},
  ): Promise<PrivateRepository> {
    const url = new URL(cloneUrl);
    const address = await resolveHost(url.hostname, rules);
    const port = url.port || (url.protocol === 'http:' ? '80' : '443');
    const config: Array<[string, string]> = [
      [`http.${url.origin}/.extraHeader`, authorization],
      // A redirection could take the key elsewhere.
      ['http.followRedirects', 'false'],
      // The address that was checked, whatever the name answers now.
      ['http.curloptResolve', `${url.hostname}:${port}:${address.includes(':') ? `[${address}]` : address}`],
      ['credential.helper', ''],
      ['http.lowSpeedLimit', '1000'],
      ['http.lowSpeedTime', '30'],
      ['core.hooksPath', '/dev/null'],
      ['core.symlinks', 'false'],
      ['gc.auto', '0'],
      ['maintenance.auto', 'false'],
      // What comes stays packed, one processor works on it, and a large file is never held whole.
      ['fetch.unpackLimit', '1'],
      ['pack.threads', '1'],
      ['core.bigFileThreshold', '8m'],
    ];
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: 'false',
      GIT_ALLOW_PROTOCOL: rules.allowPrivate ? 'https:http' : 'https',
      GIT_CONFIG_COUNT: String(config.length),
    };
    // The certificate of a company, when its server is installed inside it.
    for (const name of ['GIT_SSL_CAINFO', 'SSL_CERT_FILE', 'SSL_CERT_DIR'])
      if (process.env[name]) env[name] = process.env[name];
    config.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    return new PrivateRepository(url.href, dir, env, {
      timeoutMs: limits.timeoutMs ?? 180_000,
      maxBytes: limits.maxBytes ?? 150 * 1024 * 1024,
      apart: limits.apart ?? false,
    });
  }

  /** Last commit of the default branch, without copying anything; undefined for an empty repository. */
  async head(): Promise<string | undefined> {
    const out = await this.git(['ls-remote', '--', this.url, 'HEAD'], { maxOutput: MAX_ANSWER_BYTES });
    return /^([0-9a-f]{40,64})\tHEAD$/m.exec(out.toString('utf8'))?.[1];
  }

  /** Copies the last commit, without its past nor its files, and lists these. */
  async list(): Promise<{ commit: string; files: RepositoryFile[] }> {
    await this.git(['init', '--quiet', '--bare', '--template=', this.dir]);
    await writeFile(
      path.join(this.dir, 'config'),
      `[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tpartialClone = origin\n` +
        `[remote "origin"]\n\turl = ${this.url}\n\tpromisor = true\n\tpartialclonefilter = blob:none\n`,
    );
    await this.fetch(['--depth', '1', '--filter=blob:none', 'origin', '+HEAD:refs/heads/read']);
    const commit = (await this.local(['rev-parse', 'refs/heads/read'])).toString('utf8').trim();
    const listed = await this.local(['ls-tree', '-r', '-z', '--full-tree', commit], {
      maxOutput: MAX_LIST_BYTES,
    });
    const out = listed.toString('utf8');
    const files: RepositoryFile[] = [];
    // Links (120000) and other repositories (160000) are left out: nothing of them is read.
    for (const m of out.matchAll(/(?:^|\0)100(\d{3}) blob ([0-9a-f]{40,64})\t([^\0]+)/g))
      if (isInside(m[3]!)) {
        if (files.length >= MAX_LISTED) throw tooLarge();
        files.push({ path: m[3]!, oid: m[2]!, executable: m[1] === '755' });
      }
    return { commit, files };
  }

  /** Copies the given files, and says how large each is, by object id. */
  async sizes(files: RepositoryFile[]): Promise<Map<string, number>> {
    const wanted = new Set(files.map((f) => f.oid));
    if (wanted.size === 0) return new Map();
    // Looks without fetching. A server that cannot sort files out has already sent them all.
    const missing = await this.local(['rev-list', '--objects', '--missing=print', 'refs/heads/read'], {
      maxOutput: MAX_LIST_BYTES,
    });
    const absent = [...missing.toString('utf8').matchAll(/^\?([0-9a-f]{40,64})$/gm)]
      .map((m) => m[1]!)
      .filter((oid) => wanted.has(oid));
    if (absent.length > 0)
      await this.fetch(['--no-write-fetch-head', '--filter=blob:none', '--stdin', 'origin'], absent);
    const out = await this.local(['cat-file', '--batch-check'], { input: `${[...wanted].join('\n')}\n` });
    const sizes = new Map<string, number>();
    for (const m of out.toString('utf8').matchAll(/^([0-9a-f]{40,64}) blob (\d+)$/gm))
      sizes.set(m[1]!, Number(m[2]));
    if (sizes.size !== wanted.size)
      throw new SourceError('REPOSITORY_UNREADABLE', 'the copy of the repository is incomplete');
    return sizes;
  }

  /** Content of the given files, by object id. `sizes` has copied them: nothing is fetched here. */
  async read(files: RepositoryFile[]): Promise<Map<string, Buffer>> {
    const oids = [...new Set(files.map((f) => f.oid))];
    if (oids.length === 0) return new Map();
    const out = await this.local(['cat-file', '--batch'], { input: `${oids.join('\n')}\n` });
    const contents = new Map<string, Buffer>();
    let at = 0;
    for (const oid of oids) {
      const end = out.indexOf(10, at);
      const size = Number(/^[0-9a-f]+ blob (\d+)$/.exec(out.subarray(at, end).toString('utf8'))?.[1]);
      if (end === -1 || !Number.isInteger(size))
        throw new SourceError('REPOSITORY_UNREADABLE', 'the copy of the repository is incomplete');
      contents.set(oid, out.subarray(end + 1, end + 1 + size));
      at = end + 1 + size + 1;
    }
    return contents;
  }

  private async fetch(args: string[], objects?: string[]): Promise<void> {
    await this.local(
      [
        ...(objects ? ['-c', 'fetch.negotiationAlgorithm=noop'] : []),
        ...['fetch', '--quiet', '--no-tags', '--recurse-submodules=no', ...args],
      ],
      objects && { input: `${objects.join('\n')}\n` },
    );
  }

  private local(args: string[], options?: GitOptions): Promise<Buffer> {
    return this.git(['--git-dir', this.dir, ...args], options);
  }

  private git(args: string[], { input, maxOutput = this.limits.maxBytes }: GitOptions = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const { apart, maxBytes, timeoutMs } = this.limits;
      // Its own group: git starts other programs, which have to stop with it.
      const child = spawn('git', args, { cwd: this.dir, env: this.env, detached: !apart });
      const out: Buffer[] = [];
      let size = 0;
      let err = '';
      let stopped: SourceError | undefined;
      const stop = (why: SourceError): void => {
        stopped ??= why;
        try {
          process.kill(apart ? child.pid! : -child.pid!, 'SIGKILL');
        } catch {
          // Already over.
        }
        // What git had started may still hold its output: it stops with this process.
        if (apart) {
          over();
          reject(stopped);
        }
      };
      const timer = setTimeout(
        () => stop(new SourceError('REPOSITORY_UNREADABLE', 'the repository took too long to be read')),
        timeoutMs,
      );
      const watch = setInterval(() => {
        void packedBytes(this.dir).then((bytes) => {
          if (bytes > maxBytes) stop(tooLarge());
        });
      }, 300);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxOutput) stop(tooLarge());
        else out.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (err.length < 10_000) err += chunk.toString('utf8');
      });
      // git can stop before it has read everything: its own error says why.
      child.stdin.on('error', () => undefined);
      child.stdin.end(input ?? '');
      const over = (): void => {
        clearTimeout(timer);
        clearInterval(watch);
      };
      child.on('error', (e) => {
        over();
        reject(new SourceError('REPOSITORY_UNREADABLE', `git cannot be started: ${e.message}`));
      });
      child.on('close', (code) => {
        over();
        if (stopped) reject(stopped);
        else if (code !== 0) reject(refusal(err));
        else resolve(Buffer.concat(out));
      });
    });
  }
}

interface GitOptions {
  input?: string;
  /** Bytes that this command can answer. */
  maxOutput?: number;
}

const tooLarge = (): SourceError => new SourceError('REPOSITORY_TOO_LARGE', 'the repository is too large');

/** What git says becomes one of our reasons; its own words, which can name addresses, go no further. */
function refusal(err: string): SourceError {
  if (/returned error: 401|Authentication failed|could not read (Username|Password)/i.test(err))
    return new SourceError('KEY_REFUSED', 'the host refuses the key for this repository');
  if (/returned error: 403|not allowed to (download|pull)|forbidden/i.test(err))
    return new SourceError('KEY_MISSING_RIGHT', 'the key does not allow copying this repository');
  if (/not found|returned error: 404/i.test(err))
    return new SourceError('SOURCE_NOT_FOUND', 'the repository is not there, or the key cannot see it');
  if (/Could not resolve|Failed to connect|timed out|Connection|SSL|certificate/i.test(err))
    return new SourceError('HOST_UNREACHABLE', 'the host does not answer');
  return new SourceError('REPOSITORY_UNREADABLE', 'git could not read this repository');
}

/** Bytes received so far: git writes them in this folder as they come. */
async function packedBytes(dir: string): Promise<number> {
  const packs = path.join(dir, 'objects', 'pack');
  const names = await readdir(packs).catch(() => []);
  const sizes = await Promise.all(
    names.map((n) =>
      stat(path.join(packs, n)).then(
        (s) => s.size,
        () => 0,
      ),
    ),
  );
  return sizes.reduce((sum, n) => sum + n, 0);
}

/** A path that stays inside the folder where it is written, and not too far in it. */
function isInside(p: string): boolean {
  if (p.length > 1024 || p.includes('\\')) return false;
  const parts = p.split('/');
  return parts.length <= MAX_DEPTH && !parts.some((x) => x === '' || x === '.' || x === '..');
}
