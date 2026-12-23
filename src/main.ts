#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';
import { bootstrapAdmin } from './auth.js';
import { openDb } from './db.js';
import { loadExtensions } from './extensions.js';
import { GitHubStars } from './github.js';
import { removeUnfinishedCopies } from './indexer.js';
import { startRefreshLoop } from './refresh.js';
import { perMinute } from './throttle.js';

/**
 * Configuration through environment variables:
 *   PORT (8080), HOST (0.0.0.0), AGENTECA_DATA_DIR (./data), AGENTECA_PUBLIC_URL, AGENTECA_WEB_URL,
 *   AGENTECA_ADMIN_EMAIL, AGENTECA_ADMIN_PASSWORD (first start only),
 *   AGENTECA_GITHUB_CLIENT_ID, AGENTECA_GITHUB_CLIENT_SECRET, AGENTECA_ADMIN_GITHUB (sign-in with GitHub),
 *   AGENTECA_GITHUB_TOKEN (optional token of the server, no scope: reads the stars of the repositories),
 *   AGENTECA_REFRESH_HOURS (6; 0 turns the automatic refresh off),
 *   AGENTECA_TRUST_PROXY (1 behind one reverse proxy: the caller address is the last X-Forwarded-For entry),
 *   AGENTECA_RATE_PER_MINUTE (1200; behind the proxy, requests one address can send per minute; 0: no limit),
 *   AGENTECA_OPENAI_APPS_CHALLENGE (domain-verification token of the OpenAI plugin directory).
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
  const admin = bootstrapAdmin(db, process.env.AGENTECA_ADMIN_EMAIL, process.env.AGENTECA_ADMIN_PASSWORD);
  if (admin?.generatedPassword) {
    // Shown only once: only the hash of the password is kept.
    process.stdout.write(
      `First start — administrator account created: ${admin.email}\nPassword (shown only once): ${admin.generatedPassword}\n`,
    );
  } else if (admin) {
    process.stdout.write(`First start — administrator account created: ${admin.email}\n`);
  }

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
  const trustProxy = process.env.AGENTECA_TRUST_PROXY === '1';
  // The last address is the one the proxy saw; earlier ones are sent by the client and can be forged.
  const forwarded = (c: Context): string | undefined =>
    trustProxy ? c.req.header('x-forwarded-for')?.split(',').pop()?.trim() || undefined : undefined;
  const app = createApp({
    db,
    extensions,
    indexer,
    stars,
    visitorAddress: forwarded,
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
  const port = Number(process.env.PORT ?? 8080);
  const hostname = process.env.HOST ?? '0.0.0.0';
  const server = serve({ fetch: app.fetch, port, hostname }, () => {
    process.stdout.write(
      `Agenteca Server (${extensions.edition} edition) listening on http://${hostname}:${port}` +
        ` — sign-in with GitHub ${clientId ? 'on' : 'off'}\n`,
    );
  });
  const stop = (): void => {
    stopRefresh();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e: unknown) => {
  process.stderr.write(`Cannot start: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exit(1);
});
