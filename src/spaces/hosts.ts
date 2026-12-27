import { SourceError } from './errors.js';
import { getJson, type JsonAnswer, type NetworkRules } from './network.js';

/**
 * Hosts read with a key that a person makes there. `bitbucket`: bitbucket.org. `bitbucket-server`:
 * Bitbucket Data Center, installed by the company.
 */
export const KEY_HOSTS = ['gitlab', 'bitbucket', 'bitbucket-server'] as const;
export type KeyHost = (typeof KEY_HOSTS)[number];
/** `github` is read through an app that the company installs there (see `GitHubApp`). */
export const HOST_KINDS = ['github', ...KEY_HOSTS] as const;
export type HostKind = (typeof HOST_KINDS)[number];

/** What a space reads: one repository, or a group of them. */
export interface SourceAddress<Kind extends HostKind = HostKind> {
  kind: Kind;
  /** Address of the host, without a final slash (`https://gitlab.com`). */
  base: string;
  /** Group or repository on that host (`acme/platform`; `PROJECT` or `PROJECT/repository` on a server). */
  path: string;
}

export interface KeyInfo {
  /** Null when the host does not say what the key allows. */
  canWrite: boolean | null;
  /** Null when it never expires, or the host does not say. */
  expiresAt: string | null;
}

export interface HostRepository {
  /** Its number, on GitHub. */
  id?: number;
  /** Path on the host, which stays the same from one reading to the next. */
  path: string;
  webUrl: string;
  cloneUrl: string;
}

export interface Listing {
  repositories: HostRepository[];
  /** There are more than what is read. */
  truncated: boolean;
  key: KeyInfo;
}

const BITBUCKET = { site: 'https://bitbucket.org', api: 'https://api.bitbucket.org/2.0' };

/** Repositories read in one source. */
export const MAX_REPOSITORIES = 300;

const invalid = (why: string): SourceError => new SourceError('ADDRESS_INVALID', why);

/** Understands the address as copied from a browser, on the page of a group or of a repository. */
export function parseAddress<Kind extends KeyHost>(
  kind: Kind,
  text: string,
  rules: NetworkRules = {},
): SourceAddress<Kind> {
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`);
  } catch {
    throw invalid('not an address');
  }
  if (url.protocol !== 'https:' && !(rules.allowPrivate && url.protocol === 'http:'))
    throw invalid('the address must start with https://');
  if (url.username || url.password) throw invalid('the key goes in its own field, not in the address');
  if (url.port && Number(url.port) < 1024) throw invalid('unusual port');
  let parts: string[];
  try {
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    throw invalid('not an address');
  }
  // What a browser adds after a group or a repository.
  if (kind === 'gitlab') {
    if (parts.includes('-')) parts = parts.slice(0, parts.indexOf('-'));
    if (parts[0] === 'groups') parts.shift();
  }
  if (parts.length > 0) parts.push(parts.pop()!.replace(/\.git$/, ''));
  if (parts.some((p) => !isName(p))) throw invalid('unexpected character in the address');

  if (kind === 'bitbucket') {
    if (url.origin !== (rules.bitbucket ?? BITBUCKET).site)
      throw invalid('the address must be on bitbucket.org');
    const [workspace, second, third, project] = parts;
    if (!workspace) throw invalid('name the workspace or the repository');
    const base = url.origin;
    if (second === 'workspace') {
      if (third === 'projects' && project) return { kind, base, path: `${workspace}/projects/${project}` };
      return { kind, base, path: workspace };
    }
    return { kind, base, path: second ? `${workspace}/${second}` : workspace };
  }
  if (kind === 'bitbucket-server') {
    // The server can live in a folder of its host: https://git.example.com/bitbucket/projects/KEY
    const at = parts.indexOf('projects');
    const project = at === -1 ? undefined : parts[at + 1];
    if (!project) throw invalid('the address must contain /projects/ and the key of the project');
    const folder = parts.slice(0, at).map((p) => `/${encodeURIComponent(p)}`);
    const repository = parts[at + 2] === 'repos' ? parts[at + 3] : undefined;
    return {
      kind,
      base: url.origin + folder.join(''),
      path: repository ? `${project}/${repository}` : project,
    };
  }
  if (parts.length === 0) throw invalid('name the group or the repository');
  return { kind, base: url.origin, path: parts.join('/') };
}

/** A name that means only itself in an address or a path. */
function isName(part: string): boolean {
  return /^[\p{L}\p{N}_.~+ -]+$/u.test(part) && part !== '.' && part !== '..';
}
const encoded = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** Page of a source on its host. */
export function sourceUrl({ kind, base, path }: SourceAddress): string {
  const [first, second, third] = path.split('/');
  if (kind === 'bitbucket' && second === 'projects' && third)
    return `${base}/${encodeURIComponent(first!)}/workspace/projects/${encodeURIComponent(third)}`;
  if (kind === 'bitbucket-server')
    return `${base}/projects/${encodeURIComponent(first!)}${second ? `/repos/${encodeURIComponent(second)}` : ''}`;
  return `${base}/${encoded(path)}`;
}

/** HTTP header that gives a key to git: never in the address, which ends up in messages and logs. */
export function gitAuthorization(kind: KeyHost, key: string): string {
  if (kind === 'bitbucket-server') return `Authorization: Bearer ${key}`;
  // GitLab takes any name; Bitbucket wants this one, whatever the kind of token.
  const user = kind === 'bitbucket' ? 'x-token-auth' : 'agenteca';
  return `Authorization: Basic ${Buffer.from(`${user}:${key}`).toString('base64')}`;
}

/** Turns the refusals common to the three hosts into errors; a 404 is left to the caller. */
function checked(answer: JsonAnswer, host: string): JsonAnswer {
  const { status } = answer;
  if (status === 401) throw new SourceError('KEY_REFUSED', `${host} refuses the key`);
  if (status === 403)
    throw new SourceError('KEY_MISSING_RIGHT', `${host}: the key does not allow listing the repositories`);
  if (status >= 300 && status !== 404) throw new SourceError('HOST_ERROR', `${host} answered ${status}`);
  if (status !== 404 && (typeof answer.body !== 'object' || answer.body === null))
    throw new SourceError('HOST_ERROR', `${host} did not answer in JSON`);
  return answer;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;
const list = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null)
    : [];
export const isPath = (path: string | undefined): path is string =>
  path !== undefined && path.split('/').every(isName);
const notFound = (a: SourceAddress): SourceError =>
  new SourceError('SOURCE_NOT_FOUND', `nothing this key can see at ${sourceUrl(a)}`);

/** Lists the repositories of a source, and what its key allows. Reads only. */
export async function listRepositories(
  address: SourceAddress<KeyHost>,
  key: string,
  rules: NetworkRules = {},
  max = MAX_REPOSITORIES,
): Promise<Listing> {
  if (address.kind === 'gitlab') return listGitLab(address, key, rules, max);
  if (address.kind === 'bitbucket') return listBitbucket(address, key, rules, max);
  return listBitbucketServer(address, key, rules, max);
}

async function listGitLab(a: SourceAddress, key: string, rules: NetworkRules, max: number): Promise<Listing> {
  const host = new URL(a.base).host;
  const headers = { 'private-token': key };
  const get = (path: string) => getJson(new URL(`${a.base}/api/v4/${path}`), headers, rules);

  const info: KeyInfo = { canWrite: null, expiresAt: null };
  const self = await get('personal_access_tokens/self');
  if (self.status === 401) throw new SourceError('KEY_REFUSED', `${host} refuses the key`);
  const token = self.status === 200 ? (self.body as Record<string, unknown> | undefined) : undefined;
  if (Array.isArray(token?.scopes)) {
    const scopes = token.scopes.map(String);
    info.canWrite = scopes.some((s) => !s.startsWith('read_'));
    info.expiresAt = text(token.expires_at) ?? null;
    if (!info.canWrite && !(scopes.includes('read_api') && scopes.includes('read_repository')))
      throw new SourceError('KEY_MISSING_RIGHT', `${host}: the key needs read_api and read_repository`);
  }

  const repository = (p: Record<string, unknown>): HostRepository[] => {
    const path = text(p.path_with_namespace);
    // An empty repository has no branch.
    if (!isPath(path) || p.archived === true || !text(p.default_branch)) return [];
    const url = `${a.base}/${encoded(path)}`;
    return [{ path, webUrl: url, cloneUrl: `${url}.git` }];
  };
  const id = encodeURIComponent(a.path);
  const one = a.path.includes('/') ? checked(await get(`projects/${id}`), host) : undefined;
  if (one && one.status !== 404)
    return {
      repositories: repository(one.body as Record<string, unknown>),
      truncated: false,
      key: info,
    };
  const repositories: HostRepository[] = [];
  for (let page = '1'; ;) {
    const query = new URLSearchParams({
      simple: 'true',
      include_subgroups: 'true',
      archived: 'false',
      // Projects lent by other groups: not named by the person who gave the address.
      with_shared: 'false',
      include_shared: 'false',
      order_by: 'id',
      sort: 'asc',
      per_page: '100',
      page,
    });
    const answer = checked(await get(`groups/${id}/projects?${query}`), host);
    if (answer.status === 404) throw notFound(a);
    repositories.push(...list(answer.body).flatMap(repository));
    const next = answer.headers['x-next-page'];
    if (typeof next !== 'string' || !/^\d+$/.test(next) || Number(next) <= Number(page))
      return { ...cut(repositories, max), key: info };
    if (repositories.length > max) return { ...cut(repositories, max), key: info };
    page = next;
  }
}

/** Rights of a Bitbucket key that change nothing. Two ways of naming them, by kind of key. */
const BITBUCKET_READS =
  /^(?:(?:repository|project|pullrequest|account|email|team|issue|wiki|snippet|pipeline|runner|test)|read:[\w-]+:bitbucket)$/;

async function listBitbucket(
  a: SourceAddress,
  key: string,
  rules: NetworkRules,
  max: number,
): Promise<Listing> {
  const { api } = rules.bitbucket ?? BITBUCKET;
  const host = new URL(a.base).host;
  const headers = { authorization: `Bearer ${key}` };
  const info: KeyInfo = { canWrite: null, expiresAt: null };
  const get = async (url: URL) => {
    const answer = await getJson(url, headers, rules);
    const scopes = String(answer.headers['x-oauth-scopes'] ?? '')
      .split(/[\s,]+/)
      .filter(Boolean);
    if (scopes.length > 0) info.canWrite = scopes.some((s) => !BITBUCKET_READS.test(s));
    return checked(answer, host);
  };
  const repository = (r: Record<string, unknown>): HostRepository[] => {
    const path = text(r.full_name);
    if (!isPath(path) || typeof r.mainbranch !== 'object' || r.mainbranch === null) return [];
    const url = `${a.base}/${encoded(path)}`;
    return [{ path, webUrl: url, cloneUrl: `${url}.git` }];
  };
  const [workspace, second, project] = a.path.split('/') as [string, string?, string?];
  if (second && !project) {
    const one = await get(new URL(`${api}/repositories/${encoded(a.path)}`));
    if (one.status === 404) throw notFound(a);
    return { repositories: repository(one.body as Record<string, unknown>), truncated: false, key: info };
  }
  const first = new URL(`${api}/repositories/${encodeURIComponent(workspace)}`);
  first.searchParams.set('pagelen', '100');
  first.searchParams.set('fields', 'next,values.full_name,values.mainbranch.name');
  if (project) first.searchParams.set('q', `project.key="${project.replace(/[^\w-]/g, '')}"`);
  const repositories: HostRepository[] = [];
  for (let url = first; ;) {
    const answer = await get(url);
    if (answer.status === 404) throw notFound(a);
    const body = answer.body as Record<string, unknown>;
    repositories.push(...list(body.values).flatMap(repository));
    const next = text(body.next);
    if (!next || repositories.length > max) return { ...cut(repositories, max), key: info };
    url = new URL(next);
    // The key only goes where it was meant to.
    if (url.origin !== first.origin || url.pathname !== first.pathname)
      throw new SourceError('HOST_ERROR', `${host}: unexpected next page`);
  }
}

async function listBitbucketServer(
  a: SourceAddress,
  key: string,
  rules: NetworkRules,
  max: number,
): Promise<Listing> {
  const host = new URL(a.base).host;
  const [project, slug] = a.path.split('/') as [string, string?];
  const api = `${a.base}/rest/api/1.0/projects/${encodeURIComponent(project)}/repos`;
  const get = async (url: string) =>
    checked(await getJson(new URL(url), { authorization: `Bearer ${key}` }, rules), host);
  // This server does not say what a key allows, nor until when.
  const info: KeyInfo = { canWrite: null, expiresAt: null };
  const repository = (r: Record<string, unknown>): HostRepository[] => {
    const name = text(r.slug);
    if (!name || !isName(name) || r.archived === true) return [];
    const path = `${project}/${name}`;
    return [
      {
        path,
        webUrl: sourceUrl({ ...a, path }),
        cloneUrl: `${a.base}/scm/${encoded(path.toLowerCase())}.git`,
      },
    ];
  };
  if (slug) {
    const one = await get(`${api}/${encodeURIComponent(slug)}`);
    if (one.status === 404) throw notFound(a);
    return { repositories: repository(one.body as Record<string, unknown>), truncated: false, key: info };
  }
  const repositories: HostRepository[] = [];
  for (let start = 0; ;) {
    const answer = await get(`${api}?limit=100&start=${start}`);
    if (answer.status === 404) throw notFound(a);
    const body = answer.body as Record<string, unknown>;
    repositories.push(...list(body.values).flatMap(repository));
    const next = Number(body.nextPageStart);
    if (body.isLastPage !== false || !(next > start) || repositories.length > max)
      return { ...cut(repositories, max), key: info };
    start = next;
  }
}

export function cut(
  repositories: HostRepository[],
  max: number,
): Pick<Listing, 'repositories' | 'truncated'> {
  return { repositories: repositories.slice(0, max), truncated: repositories.length > max };
}
