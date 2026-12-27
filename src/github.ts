/**
 * Sign-in with GitHub (OAuth App, no scope requested: only public data is read) and the checks
 * that rely on it. The GitHub token of a user is kept in memory only, tied to their session, for
 * at most one hour; it is never written to the database.
 */

export interface GitHubOptions {
  clientId: string;
  clientSecret: string;
  /** GitHub logins that get the administrator role (compared without case). */
  adminLogins?: string[];
  /** Injected in tests. */
  fetch?: typeof fetch;
  /** `https://github.com` and `https://api.github.com` by default (GitHub Enterprise Server otherwise). */
  webUrl?: string;
  apiUrl?: string;
}

export interface GitHubProfile {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface GitHubRepo {
  fullName: string;
  description: string | null;
  private: boolean;
  fork: boolean;
  pushedAt: string | null;
  canPush: boolean;
  isAdmin: boolean;
  /** Stars of the repository (undefined when GitHub does not give them). */
  stars?: number;
  /** Size of its history, in kilobytes. */
  sizeKb?: number;
  /** Its number on GitHub, kept when it is renamed and never used again. */
  id?: number;
}

export class GitHubError extends Error {
  constructor(
    readonly code: 'GITHUB_OAUTH_FAILED' | 'GITHUB_UNAVAILABLE' | 'REPOSITORY_NOT_FOUND',
    message: string,
  ) {
    super(message);
  }
}

export const GITHUB_TOKEN_TTL_MS = 60 * 60 * 1000;

export class GitHubClient {
  private readonly fetch: typeof fetch;
  private readonly webUrl: string;
  private readonly apiUrl: string;

  constructor(readonly options: GitHubOptions) {
    this.fetch = options.fetch ?? fetch;
    this.webUrl = (options.webUrl ?? 'https://github.com').replace(/\/+$/, '');
    this.apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  }

  /** Address of the GitHub authorization page, for the site. */
  get authorizeUrl(): string {
    return `${this.webUrl}/login/oauth/authorize`;
  }

  /** Device flow, for the command line (`ahub login`): where to ask for a code, then for the token. */
  get deviceCodeUrl(): string {
    return `${this.webUrl}/login/device/code`;
  }
  get accessTokenUrl(): string {
    return `${this.webUrl}/login/oauth/access_token`;
  }

  /**
   * The profile of the user of a token that GitHub issued to this OAuth App (checked with its client
   * secret, GitHub "check a token" API). A token of another application, or a personal token, is
   * refused: the command line signs in through the device flow of this app.
   */
  async appTokenProfile(token: string): Promise<GitHubProfile> {
    let res: Response;
    try {
      const basic = Buffer.from(`${this.options.clientId}:${this.options.clientSecret}`).toString('base64');
      res = await this.fetch(
        `${this.apiUrl}/applications/${encodeURIComponent(this.options.clientId)}/token`,
        {
          method: 'POST',
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Basic ${basic}`,
            'content-type': 'application/json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'agenteca-server',
          },
          body: JSON.stringify({ access_token: token }),
        },
      );
    } catch (e) {
      throw new GitHubError('GITHUB_UNAVAILABLE', `GitHub unreachable: ${(e as Error).message}`);
    }
    if (res.status >= 500) throw new GitHubError('GITHUB_UNAVAILABLE', `GitHub answered ${res.status}`);
    if (res.status !== 200)
      throw new GitHubError('GITHUB_OAUTH_FAILED', 'GitHub did not issue this token to Agenteca');
    return this.profile(token);
  }

  isAdmin(login: string): boolean {
    return (this.options.adminLogins ?? []).some((a) => a.toLowerCase() === login.toLowerCase());
  }

  /** Exchanges the code received on the callback page for an access token. */
  async exchangeCode(code: string, redirectUri: string): Promise<string> {
    let res: Response;
    try {
      res = await this.fetch(`${this.webUrl}/login/oauth/access_token`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: this.options.clientId,
          client_secret: this.options.clientSecret,
          code,
          redirect_uri: redirectUri,
        }),
      });
    } catch (e) {
      throw new GitHubError('GITHUB_UNAVAILABLE', `GitHub unreachable: ${(e as Error).message}`);
    }
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
    if (!res.ok || !body.access_token)
      throw new GitHubError(
        'GITHUB_OAUTH_FAILED',
        `GitHub refused the sign-in (${body.error ?? res.status})`,
      );
    return body.access_token;
  }

  private async api<T>(token: string, path: string): Promise<{ status: number; body: T }> {
    let res: Response;
    try {
      res = await this.fetch(`${this.apiUrl}${path}`, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
          'user-agent': 'agenteca-server',
        },
      });
    } catch (e) {
      throw new GitHubError('GITHUB_UNAVAILABLE', `GitHub unreachable: ${(e as Error).message}`);
    }
    if (res.status >= 500) throw new GitHubError('GITHUB_UNAVAILABLE', `GitHub answered ${res.status}`);
    return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
  }

  async profile(token: string): Promise<GitHubProfile> {
    const { status, body } = await this.api<{
      id?: number;
      login?: string;
      name?: string | null;
      avatar_url?: string | null;
    }>(token, '/user');
    if (status !== 200 || typeof body.id !== 'number' || typeof body.login !== 'string')
      throw new GitHubError('GITHUB_OAUTH_FAILED', `cannot read the GitHub profile (${status})`);
    return { id: body.id, login: body.login, name: body.name ?? null, avatarUrl: body.avatar_url ?? null };
  }

  private static repo(r: RawRepo): GitHubRepo {
    return {
      fullName: r.full_name,
      description: r.description ?? null,
      private: r.private === true,
      fork: r.fork === true,
      pushedAt: r.pushed_at ?? null,
      canPush:
        r.permissions?.push === true || r.permissions?.maintain === true || r.permissions?.admin === true,
      isAdmin: r.permissions?.admin === true,
      ...(typeof r.stargazers_count === 'number' ? { stars: r.stargazers_count } : {}),
      ...(typeof r.size === 'number' ? { sizeKb: r.size } : {}),
      ...(typeof r.id === 'number' ? { id: r.id } : {}),
    };
  }

  /** A repository as the user sees it, with their permissions on it. */
  async repository(token: string, owner: string, repo: string): Promise<GitHubRepo> {
    const { status, body } = await this.api<RawRepo>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    );
    if (status === 404 || status === 403 || status === 401)
      throw new GitHubError('REPOSITORY_NOT_FOUND', `repository ${owner}/${repo} not found on GitHub`);
    return GitHubClient.repo(body);
  }

  /**
   * Whether another GitHub account can write to the repository. GitHub answers only callers who
   * can write to it themselves; an unknown account cannot write.
   */
  async canPushAs(token: string, owner: string, repo: string, login: string): Promise<boolean> {
    const { status, body } = await this.api<{ permission?: string; role_name?: string }>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}/permission`,
    );
    if (status === 404) return false;
    if (status !== 200)
      throw new GitHubError('GITHUB_UNAVAILABLE', `cannot read the permissions of ${login} (${status})`);
    const level = body.role_name ?? body.permission ?? 'none';
    return level === 'admin' || level === 'maintain' || level === 'write';
  }

  /** Public repositories the user can write to, most recently pushed first. */
  async writableRepositories(token: string): Promise<GitHubRepo[]> {
    const { status, body } = await this.api<RawRepo[]>(
      token,
      '/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member',
    );
    if (status !== 200 || !Array.isArray(body))
      throw new GitHubError('GITHUB_UNAVAILABLE', `cannot list the repositories (${status})`);
    return body.map(GitHubClient.repo).filter((r) => !r.private && r.canPush);
  }
}

interface RawRepo {
  id?: number;
  full_name: string;
  description?: string | null;
  private?: boolean;
  fork?: boolean;
  pushed_at?: string | null;
  stargazers_count?: number;
  size?: number;
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean };
}

/** What GitHub says of a public repository. */
export type GitHubRepository = Pick<GitHubRepo, 'id' | 'stars'>;

export interface GitHubStarsOptions {
  /** Token of the server (no scope needed): 5,000 requests per hour. */
  token?: string;
  /** Without a token, the OAuth App credentials raise the limit too; without either, 60 requests per hour. */
  clientId?: string;
  clientSecret?: string;
  apiUrl?: string;
  fetch?: typeof fetch;
}

/**
 * Reads the number and the stars of public repositories, with the credentials of the server (never
 * those of a user). A rate limit stops the round: the next one resumes where it stopped.
 */
export class GitHubStars {
  private readonly fetch: typeof fetch;
  private readonly apiUrl: string;

  constructor(private readonly options: GitHubStarsOptions = {}) {
    this.fetch = options.fetch ?? fetch;
    this.apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  }

  /** Host of the repositories this reader knows (`github.com` for the public API). */
  get host(): string {
    const api = new URL(this.apiUrl);
    return api.host === 'api.github.com' ? 'github.com' : api.host;
  }

  /** Number and stars of `owner/repo`; undefined when the repository does not exist or is private. */
  async read(owner: string, repo: string): Promise<GitHubRepository | undefined> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'agenteca-server',
    };
    const { token, clientId, clientSecret } = this.options;
    if (token) headers.authorization = `Bearer ${token}`;
    else if (clientId && clientSecret)
      headers.authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
    let res: Response;
    try {
      res = await this.fetch(
        `${this.apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
        { headers },
      );
    } catch (e) {
      throw new GitHubError('GITHUB_UNAVAILABLE', `GitHub unreachable: ${(e as Error).message}`);
    }
    if (res.status === 404 || res.status === 451) return undefined;
    if (res.status === 403 || res.status === 429 || res.status >= 500)
      throw new GitHubError('GITHUB_UNAVAILABLE', `GitHub answered ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as Partial<RawRepo>;
    if (body.private === true) return undefined;
    return {
      ...(typeof body.id === 'number' ? { id: body.id } : {}),
      ...(typeof body.stargazers_count === 'number' ? { stars: body.stargazers_count } : {}),
    };
  }
}

/** What GitHub gave for each open session, in memory only and for an hour. */
export class SessionMemory<T> {
  private readonly tokens = new Map<string, { value: T; expiresAt: number }>();

  set(sessionHash: string, value: T, now = Date.now()): void {
    this.prune(now);
    this.tokens.set(sessionHash, { value, expiresAt: now + GITHUB_TOKEN_TTL_MS });
  }

  get(sessionHash: string | undefined, now = Date.now()): T | undefined {
    if (!sessionHash) return undefined;
    const entry = this.tokens.get(sessionHash);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.tokens.delete(sessionHash);
      return undefined;
    }
    return entry.value;
  }

  delete(sessionHash: string): void {
    this.tokens.delete(sessionHash);
  }

  private prune(now: number): void {
    for (const [k, v] of this.tokens) if (v.expiresAt <= now) this.tokens.delete(k);
  }
}

/** GitHub tokens of the open sessions. */
export class GitHubTokenStore extends SessionMemory<string> {}

/** Counts actions per key over a sliding window (in memory: it only slows down abuse). */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Records an attempt; false when the limit is reached (the attempt is then not counted). */
  take(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    // Keys can come from anyone (an address typed at sign-in): the old ones are not kept.
    if (this.hits.size > 10_000)
      for (const [k, times] of this.hits)
        if (times.every((t) => t <= now - this.windowMs)) this.hits.delete(k);
    return true;
  }

  /** Gives back the attempts of a key. */
  forget(key: string): void {
    this.hits.delete(key);
  }
}
