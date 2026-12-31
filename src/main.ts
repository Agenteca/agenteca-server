#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';
import { bootstrapAdmin } from './auth.js';
import { companyFromEnv, type CompanyOptions, openCompanySpace } from './company/index.js';
import { type Db, openDb } from './db.js';
import { loadExtensions } from './extensions.js';
import { GitHubStars } from './github.js';
import { removeUnfinishedCopies } from './indexer.js';
import { startRefreshLoop } from './refresh.js';
import {
  GitHubApp,
  type NetworkRules,
  type SpacesOptions,
  runApart,
  SecretBox,
  SpaceReader,
  startSpaceLoop,
} from './spaces/index.js';
import { perMinute } from './throttle.js';
import { workFromEnv } from './work/index.js';

/**
 * Configuration through environment variables:
 *   PORT (8080), HOST (0.0.0.0), AGENTECA_DATA_DIR (./data), AGENTECA_PUBLIC_URL, AGENTECA_WEB_URL,
 *   AGENTECA_ADMIN_EMAIL, AGENTECA_ADMIN_PASSWORD (first start only),
 *   AGENTECA_GITHUB_CLIENT_ID, AGENTECA_GITHUB_CLIENT_SECRET, AGENTECA_ADMIN_GITHUB (sign-in with GitHub),
 *   AGENTECA_GITHUB_TOKEN (optional token of the server, no scope: reads the stars of the repositories),
 *   AGENTECA_REFRESH_HOURS (6; 0 turns the automatic refresh off),
 *   AGENTECA_TRUST_PROXY (1 behind one reverse proxy: the caller address is the last X-Forwarded-For entry),
 *   AGENTECA_RATE_PER_MINUTE (1200; behind the proxy, requests one address can send per minute; 0: no limit),
 *   AGENTECA_OPENAI_APPS_CHALLENGE (domain-verification token of the OpenAI plugin directory),
 *   AGENTECA_VISIT_COUNTS (`on` to count the visits of the site, in anonymous totals per day; `off` by default),
 *   AGENTECA_SPACES (private spaces of companies: `off` by default, `admins` when only the administrators
 *   create them, `on` for everyone), AGENTECA_SPACE_KEY_FILE (secret that encrypts the reading keys;
 *   <data>/space.key by default, created at the first start and to be saved apart from the database),
 *   AGENTECA_GOOGLE_CLIENT_ID, AGENTECA_GOOGLE_CLIENT_SECRET, AGENTECA_MICROSOFT_CLIENT_ID,
 *   AGENTECA_MICROSOFT_CLIENT_SECRET (or their _SECRET_FILE: sign-in with the account that any company gives
 *   its people at Google or at Microsoft, for the private spaces; AGENTECA_WEB_URL and AGENTECA_PUBLIC_URL are
 *   then required, and AGENTECA_SIGN_IN_DAYS counts for these accounts too),
 *   AGENTECA_SPACES_PRIVATE_NETWORK (1 to read a git of the local network, for a server inside a company),
 *   AGENTECA_GITHUB_APP_CLIENT_ID, AGENTECA_GITHUB_APP_CLIENT_SECRET, AGENTECA_GITHUB_APP_KEY_FILE (GitHub App
 *   that reads the repositories linked to the spaces: all three, or none), AGENTECA_GITHUB_APP_WEB_URL and
 *   AGENTECA_GITHUB_APP_API_URL (GitHub Enterprise Server; github.com by default),
 *   AGENTECA_COMPANY (name of the company that installs this server for itself: its people alone enter,
 *   recognised by its directory with OpenID Connect; AGENTECA_WEB_URL and AGENTECA_PUBLIC_URL are then
 *   required, and AGENTECA_SPACES is not read), AGENTECA_OIDC_ISSUER, AGENTECA_OIDC_CLIENT_ID,
 *   AGENTECA_OIDC_CLIENT_SECRET (or AGENTECA_OIDC_CLIENT_SECRET_FILE), AGENTECA_OIDC_ADMIN_GROUP or
 *   AGENTECA_OIDC_ADMINS (who administers: a group, or addresses that the directory has checked),
 *   AGENTECA_OIDC_MEMBER_GROUP (only this group comes in, with the administrators; everyone whom the
 *   directory lets in by default),
 *   AGENTECA_OIDC_GROUPS_CLAIM (groups), AGENTECA_OIDC_SCOPES (openid profile email), AGENTECA_OIDC_DOMAINS
 *   (required with Google), AGENTECA_SIGN_IN_DAYS (7: days before the directory is asked again),
 *   AGENTECA_LEGAL_URL, AGENTECA_PRIVACY_URL (pages of the company, linked at the bottom of the site).
 */
async function main(): Promise<void> {
  const dataDir = path.resolve(process.env.AGENTECA_DATA_DIR ?? './data');
  mkdirSync(dataDir, { recursive: true });
  const db = openDb(path.join(dataDir, 'agenteca.sqlite'));

  if (!db.prepare("SELECT 1 FROM catalogs WHERE slug = 'default'").get()) {
    db.prepare(
      "INSERT INTO catalogs (slug, name, description, visibility, created_at) VALUES ('default', 'Catalog', 'Default catalog', 'public', ?)",
    ).run(new Date().toISOString());
  }
  const company = companyFromEnv(process.env);
  const work = workFromEnv(process.env);
  // The directory of a company says who administers: no password lies around unless one is asked for.
  const admin =
    company && !process.env.AGENTECA_ADMIN_EMAIL
      ? undefined
      : bootstrapAdmin(db, process.env.AGENTECA_ADMIN_EMAIL, process.env.AGENTECA_ADMIN_PASSWORD);
  if (admin?.generatedPassword) {
    // Shown only once: only the hash of the password is kept.
    process.stdout.write(
      `First start — administrator account created: ${admin.email}\nPassword (shown only once): ${admin.generatedPassword}\n`,
    );
  } else if (admin) {
    process.stdout.write(`First start — administrator account created: ${admin.email}\n`);
  }

  if (company) openCompanySpace(db, company.name);

  const extensions = await loadExtensions();
  // git gives up on a repository that sends almost nothing for a minute: two are read at a time.
  process.env.GIT_HTTP_LOW_SPEED_LIMIT ??= '1000';
  process.env.GIT_HTTP_LOW_SPEED_TIME ??= '60';
  const cacheDir = process.env.AHUB_CACHE_DIR ?? path.join(dataDir, 'cache');
  const indexer = { env: { ...process.env, AHUB_CACHE_DIR: cacheDir } };
  await removeUnfinishedCopies(cacheDir);
  const { AGENTECA_GITHUB_CLIENT_ID: clientId, AGENTECA_GITHUB_CLIENT_SECRET: clientSecret } = process.env;
  if (Boolean(clientId) !== Boolean(clientSecret))
    throw new Error('AGENTECA_GITHUB_CLIENT_ID and AGENTECA_GITHUB_CLIENT_SECRET go together');
  // Stars are public data: read with the token of the server, or the OAuth App, or without either (60/h).
  const stars = new GitHubStars({
    ...(process.env.AGENTECA_GITHUB_TOKEN ? { token: process.env.AGENTECA_GITHUB_TOKEN } : {}),
    ...(clientId && clientSecret ? { clientId, clientSecret } : {}),
  });
  const spaces = await privateSpaces(db, dataDir, company);
  const trustProxy = process.env.AGENTECA_TRUST_PROXY === '1';
  // The last address is the one the proxy saw; earlier ones are sent by the client and can be forged.
  const forwarded = (c: Context): string | undefined =>
    trustProxy ? c.req.header('x-forwarded-for')?.split(',').pop()?.trim() || undefined : undefined;
  const app = createApp({
    db,
    extensions,
    indexer,
    stars,
    ...(spaces ? { spaces } : {}),
    ...(company ? { company } : {}),
    ...(work ? { work } : {}),
    visitorAddress: forwarded,
    visitCounts: process.env.AGENTECA_VISIT_COUNTS === 'on',
    limits: { requestsPerMinute: perMinute(process.env.AGENTECA_RATE_PER_MINUTE) },
    // Used in memory only, so that one computer counts once a day in the install counts.
    callerAddress: (c) => {
      const address = forwarded(c);
      if (address) return address;
      try {
        return getConnInfo(c).remote.address;
      } catch {
        return undefined;
      }
    },
    ...(process.env.AGENTECA_PUBLIC_URL ? { publicUrl: process.env.AGENTECA_PUBLIC_URL } : {}),
    ...(process.env.AGENTECA_WEB_URL ? { webUrl: process.env.AGENTECA_WEB_URL } : {}),
    ...(process.env.AGENTECA_OPENAI_APPS_CHALLENGE?.trim()
      ? { openaiAppsChallenge: process.env.AGENTECA_OPENAI_APPS_CHALLENGE.trim() }
      : {}),
    ...(clientId && clientSecret
      ? {
          github: {
            clientId,
            clientSecret,
            adminLogins: (process.env.AGENTECA_ADMIN_GITHUB ?? '')
              .split(',')
              .map((l) => l.trim())
              .filter(Boolean),
          },
        }
      : {}),
  });
  const refreshHours = Number(process.env.AGENTECA_REFRESH_HOURS ?? 6);
  const stopRefresh =
    refreshHours > 0
      ? startRefreshLoop(db, indexer, refreshHours * 60 * 60 * 1000, undefined, stars)
      : () => undefined;
  const stopSpaces =
    spaces && refreshHours > 0
      ? startSpaceLoop(spaces.reader, refreshHours * 60 * 60 * 1000)
      : () => undefined;
  const port = Number(process.env.PORT ?? 8080);
  const hostname = process.env.HOST ?? '0.0.0.0';
  const server = serve({ fetch: app.fetch, port, hostname }, () => {
    process.stdout.write(
      `Agenteca Server (${extensions.edition} edition) listening on http://${hostname}:${port}` +
        ` — sign-in with ${company ? `the directory of ${company.name}` : `GitHub ${clientId ? 'on' : 'off'}`}` +
        `${work ? `, work accounts of ${Object.keys(work.directories).join(' and ')}` : ''}\n`,
    );
  });
  const stop = (): void => {
    stopRefresh();
    stopSpaces();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

/** Private spaces, when this server has them. */
async function privateSpaces(
  db: Db,
  dataDir: string,
  company: CompanyOptions | undefined,
): Promise<SpacesOptions | undefined> {
  const value = company ? 'company' : process.env.AGENTECA_SPACES || 'off';
  if (value === 'off') return undefined;
  if (value !== 'company' && value !== 'admins' && value !== 'on')
    throw new Error('AGENTECA_SPACES must be "off", "admins" or "on"');
  const secrets = SecretBox.fromFile(process.env.AGENTECA_SPACE_KEY_FILE || path.join(dataDir, 'space.key'));
  const rules = { allowPrivate: process.env.AGENTECA_SPACES_PRIVATE_NETWORK === '1' };
  const github = githubApp(rules);
  const reader = new SpaceReader({
    db,
    secrets,
    run: (job) => runApart(job),
    rules,
    ...(github ? { github } : {}),
    workDir: path.join(dataDir, 'spaces'),
    log: (line) => process.stdout.write(`${line}\n`),
  });
  await reader.clean();
  return {
    creation: value === 'company' ? 'nobody' : value === 'on' ? 'everyone' : 'admins',
    secrets,
    reader,
    rules,
    ...(github ? { github } : {}),
  };
}

/** The private key of the GitHub App. The backups leave it out: it is missing on a new machine. */
function appKey(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(
      `the private key of the GitHub App cannot be read (${(e as NodeJS.ErrnoException).code}): put it back in ` +
        `${file}, or empty the three AGENTECA_GITHUB_APP_CLIENT_ID, _CLIENT_SECRET and _KEY_FILE to start without it`,
    );
  }
}

/** The GitHub App of the spaces, when this server has one. */
function githubApp(rules: NetworkRules): GitHubApp | undefined {
  const {
    AGENTECA_GITHUB_APP_CLIENT_ID: clientId,
    AGENTECA_GITHUB_APP_CLIENT_SECRET: clientSecret,
    AGENTECA_GITHUB_APP_KEY_FILE: keyFile,
    AGENTECA_GITHUB_APP_WEB_URL: webUrl,
    AGENTECA_GITHUB_APP_API_URL: apiUrl,
  } = process.env;
  if (!clientId && !clientSecret && !keyFile) return undefined;
  if (!clientId || !clientSecret || !keyFile)
    throw new Error(
      'AGENTECA_GITHUB_APP_CLIENT_ID, AGENTECA_GITHUB_APP_CLIENT_SECRET and AGENTECA_GITHUB_APP_KEY_FILE go together',
    );
  return new GitHubApp({
    clientId,
    clientSecret,
    privateKey: appKey(keyFile),
    rules,
    ...(webUrl ? { webUrl } : {}),
    ...(apiUrl ? { apiUrl } : {}),
  });
}

main().catch((e: unknown) => {
  process.stderr.write(`Cannot start: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exit(1);
});
