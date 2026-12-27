import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { FakeGitHub } from './github-host.js';

/** What a key of the stand-in host allows. */
export interface FakeKey {
  scopes: string[];
  expiresAt?: string;
}

export interface FakeHost {
  url: string;
  /** Path on the host (`acme/tools`) → folder of the repository. */
  repositories: Map<string, string>;
  keys: Map<string, FakeKey>;
  /** The same repositories, on GitHub. */
  github: FakeGitHub;
  /** Every request received: method, address, and the key it came with. */
  seen: Array<{ url: string; key: string | undefined }>;
  /** Makes a request wait, to look at what happens meanwhile. */
  hold?: ((url: string) => Promise<void> | undefined) | undefined;
  close(): Promise<void>;
}

/**
 * Stands in for GitHub, GitLab, bitbucket.org and Bitbucket Data Center: the parts of their API that the spaces
 * use, and their repositories, served by the real `git http-backend` behind the same passwords.
 */
export async function fakeHost(port = 0): Promise<FakeHost> {
  const repositories = new Map<string, string>();
  const keys = new Map<string, FakeKey>();
  const seen: FakeHost['seen'] = [];
  const github = new FakeGitHub();
  const server = http.createServer((req, res) => {
    void Promise.resolve(host.hold?.(req.url!)).then(async () => {
      const url = new URL(req.url!, 'http://host');
      // The parts of GitHub are asked in JSON, and git in its own way.
      const json = /^\/(login\/oauth\/access_token$|api\/v3\/)/.test(url.pathname);
      let sent = '';
      if (json) for await (const chunk of req) sent += String(chunk);
      const said = json ? github.answer(req, url, sent ? JSON.parse(sent) : {}) : undefined;
      if (!said) return answer(req, res, url);
      seen.push({ url: req.url!, key: req.headers.authorization?.replace(/^\w+ /, '') });
      const headers = github.slowDown ? { 'x-ratelimit-remaining': '0' } : {};
      res.writeHead(said.status, { 'content-type': 'application/json', ...headers });
      return void res.end(JSON.stringify(said.body));
    });
  });
  const answer = (req: http.IncomingMessage, res: http.ServerResponse, url: URL): void => {
    const auth = req.headers.authorization ?? '';
    const basic = /^Basic (.+)$/.exec(auth)?.[1];
    const key =
      (req.headers['private-token'] as string | undefined) ??
      /^Bearer (.+)$/.exec(auth)?.[1] ??
      (basic && Buffer.from(basic, 'base64').toString().split(':').slice(1).join(':'));
    seen.push({ url: req.url!, key: key || undefined });
    const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    };
    const repository = /^\/([^/]+\/[^/]+)\.git\//.exec(url.pathname)?.[1];
    const known =
      key && repository && github.canClone(key, repository)
        ? { scopes: ['read_repository'], expiresAt: undefined }
        : key
          ? keys.get(key)
          : undefined;
    if (!known) {
      res.setHeader('www-authenticate', 'Basic realm="git"');
      return send(401, { message: '401 Unauthorized' });
    }
    const paths = [...repositories.keys()].sort();
    const p = decodeURIComponent(url.pathname);

    // GitLab
    if (p === '/api/v4/personal_access_tokens/self')
      return send(200, { scopes: known.scopes, expires_at: known.expiresAt ?? null, active: true });
    const project = (r: string) => ({
      path_with_namespace: r,
      default_branch: 'main',
      http_url_to_repo: 'http://elsewhere.invalid/x.git',
    });
    const one = /^\/api\/v4\/projects\/(.+)$/.exec(p)?.[1];
    if (one) return repositories.has(one) ? send(200, project(one)) : send(404, { message: '404 Not Found' });
    const group = /^\/api\/v4\/groups\/(.+)\/projects$/.exec(p)?.[1];
    if (group) {
      const all = paths.filter((r) => r.startsWith(`${group}/`));
      if (all.length === 0) return send(404, { message: '404 Group Not Found' });
      // Two by two, to go through the pages.
      const page = Number(url.searchParams.get('page'));
      const next = all.length > page * 2 ? String(page + 1) : '';
      return send(200, all.slice((page - 1) * 2, page * 2).map(project), { 'x-next-page': next });
    }

    // bitbucket.org
    const cloud = /^\/2\.0\/repositories\/([^/]+)(?:\/([^/]+))?$/.exec(p);
    if (cloud) {
      const headers = { 'x-oauth-scopes': known.scopes.join(', ') };
      const repository = (r: string) => ({ full_name: r, mainbranch: { name: 'main' } });
      if (cloud[2]) {
        const name = `${cloud[1]}/${cloud[2]}`;
        return repositories.has(name) ? send(200, repository(name), headers) : send(404, {}, headers);
      }
      const all = paths.filter((r) => r.startsWith(`${cloud[1]}/`));
      if (all.length === 0) return send(404, {}, headers);
      const page = Number(url.searchParams.get('page') ?? 1);
      url.searchParams.set('page', String(page + 1));
      const next =
        all.length > page ? { next: `http://${req.headers.host}${url.pathname}${url.search}` } : {};
      return send(200, { values: all.slice(page - 1, page).map(repository), ...next }, headers);
    }

    // Bitbucket Data Center
    const dataCenter = /^\/rest\/api\/1\.0\/projects\/([^/]+)\/repos(?:\/([^/]+))?$/.exec(p);
    if (dataCenter) {
      const slugs = paths
        .filter((r) => r.startsWith(`${dataCenter[1]!.toLowerCase()}/`))
        .map((r) => ({ slug: r.split('/')[1] }));
      if (dataCenter[2]) {
        const found = slugs.find((s) => s.slug === dataCenter[2]);
        return found ? send(200, found) : send(404, { errors: [] });
      }
      const start = Number(url.searchParams.get('start'));
      const last = start + 1 >= slugs.length;
      return slugs.length === 0
        ? send(404, { errors: [] })
        : send(200, {
            values: slugs.slice(start, start + 1),
            isLastPage: last,
            nextPageStart: last ? null : start + 1,
          });
    }

    // git
    const git = /^\/(?:scm\/)?(.+?)\.git(\/.*)$/.exec(p);
    const dir = git && repositories.get(git[1]!);
    if (!git || !dir) return send(404, { message: 'not found' });
    if (!known.scopes.some((s) => /repository/.test(s))) return send(403, { message: 'insufficient scope' });
    const child = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: path.join(dir, '.git'),
        GIT_HTTP_EXPORT_ALL: '1',
        // Like the hosts: files one by one, and copies without them.
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'uploadpack.allowFilter',
        GIT_CONFIG_VALUE_0: 'true',
        GIT_CONFIG_KEY_1: 'uploadpack.allowAnySHA1InWant',
        GIT_CONFIG_VALUE_1: 'true',
        PATH_INFO: git[2]!,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        GIT_PROTOCOL: (req.headers['git-protocol'] as string | undefined) ?? '',
      },
    });
    req.pipe(child.stdin);
    child.stdin.on('error', () => undefined);
    const out: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.on('close', () => {
      const all = Buffer.concat(out);
      const end = all.indexOf('\r\n\r\n');
      const headers = new Map(
        all
          .subarray(0, end)
          .toString()
          .split('\r\n')
          .map(
            (l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()] as const,
          ),
      );
      const status = Number(headers.get('status')?.split(' ')[0] ?? 200);
      headers.delete('status');
      res.writeHead(status, Object.fromEntries(headers)).end(all.subarray(end + 4));
    });
    return undefined;
  };
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  const host: FakeHost = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    repositories,
    keys,
    github,
    seen,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
  return host;
}
