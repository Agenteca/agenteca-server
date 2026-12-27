import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
import { SourceError } from './errors.js';
import { cut, type HostRepository, isPath, type Listing, MAX_REPOSITORIES } from './hosts.js';
import { callJson, type JsonAnswer, type NetworkRules } from './network.js';

/**
 * Links GitHub repositories to a space, without any key to copy: a company installs the GitHub App of this
 * server on its account and chooses the repositories it shares.
 *
 * The installation alone gives no right to a space, since one company can be in several of them and its
 * account has many people. A repository is linked by someone who administers it on GitHub, and it is read
 * only for as long as they do: this is asked to GitHub again at every reading.
 */
export interface GitHubAppOptions {
  clientId: string;
  clientSecret: string;
  /** Private key of the app, as GitHub gives it (PEM). */
  privateKey: string;
  /** `https://github.com` and `https://api.github.com` by default. */
  webUrl?: string;
  apiUrl?: string;
  rules?: NetworkRules;
}

export interface GitHubPerson {
  /** Stays the same when the login changes, and is never given to someone else. */
  id: number;
  login: string;
}

/** What a space keeps, sealed, in place of a reading key. */
export interface GitHubLink {
  installation: number;
  /** By whose rights the repositories are read. */
  person: GitHubPerson;
  /** The only repository to read. Otherwise, all those of the account that this person administers. */
  repository?: number;
}

export interface GitHubAccount {
  installation: number;
  login: string;
  /** Someone of this account has put the app on hold. */
  suspended: boolean;
  /** Those that the account shares with the app and that this person administers. */
  repositories: Array<{ id: number; path: string }>;
  truncated: boolean;
}

export interface GitHubListing extends Listing {
  /** Shared with the app, but the person no longer administers them. */
  refused: string[];
  person: GitHubPerson;
}

type Json = Record<string, unknown>;
const PAGE = 100;
/** Pages read in one list: beyond, it is said to be cut. */
const MAX_PAGES = 20;
const MAX_ACCOUNTS = 50;
/** Questions asked to GitHub at the same time. */
const TOGETHER = 8;

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isJson) : []);

export const writeLink = (link: GitHubLink): string => JSON.stringify(link);
export function readLink(text: string): GitHubLink | undefined {
  try {
    const link = JSON.parse(text) as GitHubLink;
    const valid =
      isId(link.installation) &&
      isId(link.person.id) &&
      typeof link.person.login === 'string' &&
      (link.repository === undefined || isId(link.repository));
    return valid ? link : undefined;
  } catch {
    return undefined;
  }
}

export class GitHubApp {
  readonly site: string;
  readonly clientId: string;
  private readonly api: string;
  private readonly key: KeyObject;
  private page: string | undefined;

  constructor(private readonly o: GitHubAppOptions) {
    this.site = (o.webUrl ?? 'https://github.com').replace(/\/+$/, '');
    this.api = (o.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.clientId = o.clientId;
    this.key = createPrivateKey(o.privateKey);
  }

  get authorizeUrl(): string {
    return `${this.site}/login/oauth/authorize`;
  }

  /** Where someone installs the app on an account, or changes the repositories that it shares. */
  async installUrl(): Promise<string> {
    if (!this.page) {
      const { status, body } = await this.call('GET', '/app', this.asApp());
      const page = status === 200 ? (body as Json).html_url : undefined;
      // Shown as a link: only an address of GitHub.
      if (typeof page !== 'string' || !page.startsWith(`${this.site}/`))
        throw this.unusable(`the app is not known there (${status})`);
      this.page = page;
    }
    return `${this.page}/installations/new`;
  }

  /** Turns the code that GitHub gave to someone's browser into a token that acts for them. */
  async signIn(
    code: string,
    verifier: string,
    redirectUri: string,
  ): Promise<{ token: string; person: GitHubPerson }> {
    const { body } = await callJson(
      new URL(`${this.site}/login/oauth/access_token`),
      {
        method: 'POST',
        body: {
          client_id: this.clientId,
          client_secret: this.o.clientSecret,
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
        },
      },
      this.o.rules,
    );
    const token = isJson(body) ? body.access_token : undefined;
    if (typeof token !== 'string' || token === '')
      throw new SourceError('GITHUB_REFUSED', 'GitHub did not confirm who this is');
    const user = await this.call('GET', '/user', `Bearer ${token}`);
    const person = personIn(user.body);
    if (user.status !== 200 || !person)
      throw new SourceError('GITHUB_REFUSED', `GitHub does not say who this is (${user.status})`);
    return { token, person };
  }

  /** The accounts where the app is, with the repositories that the person of this token administers. */
  async accounts(token: string): Promise<GitHubAccount[]> {
    const { items } = await this.all('/user/installations', 'installations', `Bearer ${token}`);
    const accounts: GitHubAccount[] = [];
    for (const i of items.slice(0, MAX_ACCOUNTS)) {
      const login = isJson(i.account) ? i.account.login : undefined;
      if (!isId(i.id) || typeof login !== 'string' || !isPath(login)) continue;
      const account = { installation: i.id, login, repositories: [], truncated: false };
      if (i.suspended_at) {
        accounts.push({ ...account, suspended: true });
        continue;
      }
      const found = await this.all(
        `/user/installations/${i.id}/repositories`,
        'repositories',
        `Bearer ${token}`,
      );
      // Read access is enough for GitHub to list them here, not to open them to a whole space.
      const repositories = found.items
        .filter((r) => isJson(r.permissions) && r.permissions.admin === true && r.archived !== true)
        .flatMap((r) => (isId(r.id) && isRepository(r.full_name) ? [{ id: r.id, path: r.full_name }] : []))
        .sort((a, b) => a.path.localeCompare(b.path, 'en'));
      accounts.push({ ...account, suspended: false, repositories, truncated: found.truncated });
    }
    return accounts.sort((a, b) => a.login.localeCompare(b.login, 'en'));
  }

  /**
   * The repositories of a link that its person still administers. `path`: one of them by its name, instead
   * of all.
   */
  async list(link: GitHubLink, path?: string, max = MAX_REPOSITORIES): Promise<GitHubListing> {
    const only =
      link.repository !== undefined
        ? { repository_ids: [link.repository] }
        : path !== undefined
          ? { repositories: [path.split('/')[1]!] }
          : {};
    const authorization = `Bearer ${await this.token(link.installation, only, { metadata: 'read' })}`;
    const found = await this.all('/installation/repositories', 'repositories', authorization);
    const shared = found.items.flatMap((r): HostRepository[] => {
      if (!isId(r.id) || !isRepository(r.full_name) || r.archived === true) return [];
      // An installation is on one account: what is asked for by name can only be in it.
      if (path !== undefined && r.full_name !== path) return [];
      const url = `${this.site}/${r.full_name.split('/').map(encodeURIComponent).join('/')}`;
      return [{ id: r.id, path: r.full_name, webUrl: url, cloneUrl: `${url}.git` }];
    });
    const { kept, refused, person } = await this.administered(link.person, shared, authorization, max);
    const { repositories, truncated } = cut(kept, max);
    return {
      repositories,
      refused,
      truncated: truncated || found.truncated,
      // The tokens made here only read, whatever the app may do.
      key: { canWrite: false, expiresAt: null },
      person,
    };
  }

  /** What git needs to read one repository, and only this one, for an hour. */
  async authorization(link: GitHubLink, repository: HostRepository): Promise<string> {
    const only = { repository_ids: [repository.id!] };
    const token = await this.token(link.installation, only, { contents: 'read', metadata: 'read' });
    return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }

  /**
   * Sorts out the repositories that someone administers, asked in the name of the app. It stops once there
   * are more than `max`: those left are in neither list.
   */
  private async administered(
    { id, login }: GitHubPerson,
    repositories: HostRepository[],
    authorization: string,
    max: number,
  ): Promise<{ kept: HostRepository[]; refused: string[]; person: GitHubPerson }> {
    /** Undefined when the login is no longer theirs, or is unknown there. */
    const ask = async (path: string, name: string): Promise<boolean | undefined> => {
      const at = path.split('/').map(encodeURIComponent).join('/');
      const { status, body } = await this.call(
        'GET',
        `/repos/${at}/collaborators/${encodeURIComponent(name)}/permission`,
        authorization,
      );
      if (status === 404) return undefined;
      // Not an answer about this person: nothing is decided on it.
      if (status !== 200 || !isJson(body)) throw this.unusable(`no answer about the rights (${status})`);
      return personIn(body.user)?.id === id ? body.permission === 'admin' : undefined;
    };
    let person = { id, login };
    const kept: HostRepository[] = [];
    const refused: string[] = [];
    for (let at = 0; at < repositories.length && kept.length <= max; at += TOGETHER) {
      const some = repositories.slice(at, at + TOGETHER);
      let rights = await Promise.all(some.map((r) => ask(r.path, person.login)));
      if (at === 0 && rights.includes(undefined)) {
        // Perhaps only another name since.
        const { status, body } = await this.call('GET', `/user/${id}`, authorization);
        const now = status === 200 ? personIn(body) : undefined;
        if (now && now.id === id && now.login !== login) {
          person = now;
          rights = await Promise.all(some.map((r) => ask(r.path, now.login)));
        }
      }
      some.forEach((r, i) => (rights[i] ? kept.push(r) : refused.push(r.path)));
    }
    return { kept, refused, person };
  }

  /** A token of the app on one account, limited to what is asked for. */
  private async token(
    installation: number,
    only: Json,
    permissions: Record<string, 'read'>,
  ): Promise<string> {
    const { status, body } = await this.call(
      'POST',
      `/app/installations/${installation}/access_tokens`,
      this.asApp(),
      { ...only, permissions },
    );
    if (status === 404) throw new SourceError('APP_REMOVED', 'the app is no longer on this GitHub account');
    if (status === 403) throw new SourceError('APP_SUSPENDED', 'the app is on hold on this GitHub account');
    if (status === 422 && Object.keys(only).length > 0)
      throw new SourceError('NOT_SHARED', 'this repository is no longer shared with the app');
    const token = status === 201 && isJson(body) ? body.token : undefined;
    if (typeof token !== 'string') throw this.unusable(`no token (${status})`);
    const given = isJson((body as Json).permissions) ? ((body as Json).permissions as Json) : {};
    if (Object.values(given).some((right) => right !== 'read'))
      throw this.unusable('it gave more rights than those asked for');
    return token;
  }

  /** Every page of a list, up to a point. */
  private async all(
    path: string,
    field: string,
    authorization: string,
  ): Promise<{ items: Json[]; truncated: boolean }> {
    const items: Json[] = [];
    for (let page = 1; ; page++) {
      const { status, body } = await this.call('GET', `${path}?per_page=${PAGE}&page=${page}`, authorization);
      if (status === 401) throw new SourceError('GITHUB_REFUSED', 'GitHub no longer accepts this sign-in');
      if (status !== 200 || !isJson(body)) throw this.unusable(`${path}: ${status}`);
      const found = list(body[field]);
      items.push(...found);
      const more = found.length > 0 && page * PAGE < Number(body.total_count);
      if (!more) return { items, truncated: false };
      if (page === MAX_PAGES) return { items, truncated: true };
    }
  }

  /** The app itself: a proof signed with its private key, good for a few minutes. */
  private asApp(): string {
    const now = Math.floor(Date.now() / 1000);
    const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    // A minute behind, for the clocks that do not agree.
    const said = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 300, iss: this.clientId })}`;
    return `Bearer ${said}.${sign('RSA-SHA256', Buffer.from(said), this.key).toString('base64url')}`;
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    authorization: string,
    body?: Json,
  ): Promise<JsonAnswer> {
    const answer = await callJson(
      new URL(`${this.api}${path}`),
      {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization,
          'x-github-api-version': '2022-11-28',
        },
        ...(body ? { body } : {}),
      },
      this.o.rules,
    );
    const { status, headers } = answer;
    // Too many questions: GitHub says it with a 403 too, which would otherwise look like a refusal.
    const slowDown = status === 429 || headers['retry-after'] || headers['x-ratelimit-remaining'] === '0';
    if (status >= 500 || (status >= 300 && status < 400) || (status >= 400 && slowDown))
      throw this.unusable(`answered ${status}`);
    return answer;
  }

  private unusable(why: string): SourceError {
    return new SourceError('HOST_ERROR', `${new URL(this.site).host}: ${why}`);
  }
}

function personIn(value: unknown): GitHubPerson | undefined {
  return isJson(value) && isId(value.id) && typeof value.login === 'string'
    ? { id: value.id, login: value.login }
    : undefined;
}
const isRepository = (value: unknown): value is string =>
  typeof value === 'string' && value.split('/').length === 2 && isPath(value);
