# Agenteca Server

REST API and index of the AI agent catalog. The server reads git repositories (tags, manifests, content), scans them and makes them searchable. It serves the `ahub` CLI, the `agenteca-web` site and the editor extensions.

> It runs [agenteca.org](https://agenteca.org). Neither the npm package nor the Docker image is published: it is built from source, as below. To install the whole site for a company, see [agenteca-ee](https://github.com/Agenteca/agenteca-ee).

The server **reads** repositories; it runs nothing they contain.

## Getting started

With Docker, from source, with the `agenteca-core`, `agenteca-server` and `agenteca-web` repositories side by side:

```bash
docker compose -f compose.yaml -f compose.dev.yaml up --build
```

In production, behind HTTPS on a server of your own: see [`deploy/README.md`](deploy/README.md).

Without Docker:

```bash
npm install
```

```bash
npm run build
```

```bash
AGENTECA_ADMIN_EMAIL=me@example.org npm start
```

On first start, the server creates an administrator account. Without `AGENTECA_ADMIN_PASSWORD`, it generates a password and prints it **only once** in its logs.

| Variable                                                                                             | Default                      | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`, `HOST`                                                                                       | `8080`, `0.0.0.0`            | Listening address                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `AGENTECA_DATA_DIR`                                                                                  | `./data`                     | SQLite database and git cache                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `AGENTECA_PUBLIC_URL`                                                                                | `http://localhost:8080`      | Public address, used in the OpenAPI document                                                                                                                                                                                                                                                                                                                                                                                                  |
| `AGENTECA_ADMIN_EMAIL`, `AGENTECA_ADMIN_PASSWORD`                                                    | `admin@localhost`, generated | First administrator                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AGENTECA_EE_MODULE`                                                                                 | `@agenteca/ee`               | Module of your own to load, if there is one                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AGENTECA_WEB_URL`                                                                                   | none                         | Address of the web site; package objects then carry a `webUrl` link                                                                                                                                                                                                                                                                                                                                                                           |
| `AGENTECA_GITHUB_CLIENT_ID`, `AGENTECA_GITHUB_CLIENT_SECRET`                                         | none                         | GitHub OAuth App for sign-in with GitHub (both or neither)                                                                                                                                                                                                                                                                                                                                                                                    |
| `AGENTECA_ADMIN_GITHUB`                                                                              | none                         | Comma-separated GitHub logins that get the administrator role                                                                                                                                                                                                                                                                                                                                                                                 |
| `AGENTECA_REFRESH_HOURS`                                                                             | `6`                          | How often every package is read again for new tags and GitHub stars; `0` turns it off                                                                                                                                                                                                                                                                                                                                                         |
| `AGENTECA_GITHUB_TOKEN`                                                                              | none                         | Token of the server, without any scope, used to read the stars of public repositories (5,000 requests per hour). Without it, the OAuth App credentials are used, or no credentials at all (60 requests per hour)                                                                                                                                                                                                                              |
| `AGENTECA_OPENAI_APPS_CHALLENGE`                                                                     | none                         | Domain-verification token of the OpenAI plugin directory, served as plain text at `/.well-known/openai-apps-challenge`                                                                                                                                                                                                                                                                                                                        |
| `AGENTECA_TRUST_PROXY`                                                                               | none                         | `1` behind one reverse proxy: the caller address (used in memory only, for the install counts and the limit below) is the last `X-Forwarded-For` entry                                                                                                                                                                                                                                                                                        |
| `AGENTECA_RATE_PER_MINUTE`                                                                           | `1200`                       | Behind the proxy (`AGENTECA_TRUST_PROXY`), requests one address can send per minute, a quarter of them at once; `0`: no limit. Ten times more on `/mcp`; editors and administrators are not limited                                                                                                                                                                                                                                           |
| `AGENTECA_VISIT_COUNTS`                                                                              | `off`                        | `on` counts the visits of the site in totals per day: visitors, pages, buttons, the sites they come from, the language of their browser and the searches that find nothing, without their words. It also takes the requests for extensions that people choose to send. No cookie, no address written down, nothing about one person; read by the administrators on `/moderation/visits` of the site. Never counted on the server of a company |
| `AGENTECA_SPACES`                                                                                    | `off`                        | Private spaces of companies: `off`, `admins` (only the administrators of the server create them) or `on` (anyone signed in does)                                                                                                                                                                                                                                                                                                              |
| `AGENTECA_SPACE_KEY_FILE`                                                                            | `<data>/space.key`           | Secret that encrypts the reading keys of the private spaces, written at the first start. **Save it apart from the database**: without it, every key has to be given again                                                                                                                                                                                                                                                                     |
| `AGENTECA_GITHUB_APP_CLIENT_ID`, `AGENTECA_GITHUB_APP_CLIENT_SECRET`, `AGENTECA_GITHUB_APP_KEY_FILE` | none                         | GitHub App that reads the GitHub repositories linked to the private spaces: client ID, client secret, and path of its private key (PEM). All three, or none: GitHub is then not offered. See [GitHub](#github)                                                                                                                                                                                                                                |
| `AGENTECA_GITHUB_APP_WEB_URL`, `AGENTECA_GITHUB_APP_API_URL`                                         | github.com                   | Addresses of a GitHub Enterprise Server (`https://<host>` and `https://<host>/api/v3`)                                                                                                                                                                                                                                                                                                                                                        |
| `AGENTECA_GOOGLE_CLIENT_ID`, `AGENTECA_GOOGLE_CLIENT_SECRET`                                         | none                         | Sign-in with the Google account that a company gives its people. `AGENTECA_GOOGLE_CLIENT_SECRET_FILE` reads the secret in a file. `AGENTECA_WEB_URL` and `AGENTECA_PUBLIC_URL` are then required. See [Work accounts](#work-accounts)                                                                                                                                                                                                         |
| `AGENTECA_MICROSOFT_CLIENT_ID`, `AGENTECA_MICROSOFT_CLIENT_SECRET`                                   | none                         | The same with Microsoft (Entra ID), and `AGENTECA_MICROSOFT_CLIENT_SECRET_FILE`                                                                                                                                                                                                                                                                                                                                                               |
| `AGENTECA_SPACES_PRIVATE_NETWORK`                                                                    | none                         | `1` lets the private spaces read a git server of the local network, for a server installed inside a company. Never on a public server: anyone who creates a space could reach your network                                                                                                                                                                                                                                                    |

### Server of a company

A company that installs the server for itself gives it its name and its directory. Its people alone enter; the server then has one space, its own, and no public catalog.

| Variable                                                 | Default                | Purpose                                                                                                                                                                      |
| -------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENTECA_COMPANY`                                       | none                   | Name of the company, shown on the site. `AGENTECA_WEB_URL` and `AGENTECA_PUBLIC_URL` are then required, `AGENTECA_SPACES` is not read, and sign-in with GitHub is refused    |
| `AGENTECA_OIDC_ISSUER`                                   | none                   | Address of the directory (OpenID Connect issuer), over HTTPS                                                                                                                 |
| `AGENTECA_OIDC_CLIENT_ID`, `AGENTECA_OIDC_CLIENT_SECRET` | none                   | Application registered in the directory, with the redirect address `<AGENTECA_WEB_URL>/auth/company/callback`. `AGENTECA_OIDC_CLIENT_SECRET_FILE` reads the secret in a file |
| `AGENTECA_OIDC_ADMIN_GROUP`, `AGENTECA_OIDC_ADMINS`      | none                   | Who administers: a group of the directory, or comma-separated addresses, taken only when the directory says it has checked them                                              |
| `AGENTECA_OIDC_MEMBER_GROUP`                             | none                   | Group of the directory whose people come in, with the administrators. Without it, everyone whom the directory lets into the application                                      |
| `AGENTECA_OIDC_GROUPS_CLAIM`                             | `groups`               | Claim that lists the groups of a person                                                                                                                                      |
| `AGENTECA_OIDC_SCOPES`                                   | `openid profile email` | Scopes asked for                                                                                                                                                             |
| `AGENTECA_OIDC_DOMAINS`                                  | none                   | Comma-separated domains accepted. Required with Google, where anyone has an account                                                                                          |
| `AGENTECA_SIGN_IN_DAYS`                                  | `7`                    | Days (1 to 90) before the directory is asked again who the person is: at the latest then, someone who has left no longer enters                                              |
| `AGENTECA_LEGAL_URL`, `AGENTECA_PRIVACY_URL`             | none                   | Pages of the company, linked at the bottom of the site                                                                                                                       |

No account with a password is created, unless `AGENTECA_ADMIN_EMAIL` is given. Certificates signed by the company: `NODE_EXTRA_CA_CERTS` for the directory and the API of its git, `GIT_SSL_CAINFO` (a file that also holds the public authorities) for git itself.

Put the server behind a TLS proxy: it does not handle HTTPS itself, and tokens travel in the `Authorization` header.

## Security

- Sign-in: ten attempts in fifteen minutes from one address, twenty for one account. Passwords are kept as scrypt hashes, tokens as SHA-256 hashes.
- Requests: 32 KB at most without an account, 256 KB with one; the number per minute is limited by `AGENTECA_RATE_PER_MINUTE`.
- Repositories: 500 MB at most for one added by its maintainer, 400 MB and 30,000 files for a version; two are read at the same time, none when less than 2 GB are left on the disk.
- Addresses that change hands: a package is hidden when its address on GitHub leads to another repository than the one added (`src/repository.ts`). Each round asks GitHub once per repository: beyond about thirty repositories, give the server `AGENTECA_GITHUB_TOKEN` or the OAuth App, or the rounds take turns within 60 requests per hour.
- Libraries: the image is built from the exact versions of `docker/package-lock.json`. `docker/update-lock.sh` writes it again, after a change of dependencies or to take their corrections.

## API

The contract is [`openapi.json`](openapi.json) (OpenAPI 3.1), also served at `/api/v1/openapi.json`. It is generated from the code (`npm run openapi`) and a test fails if the committed file drifts from it.

API messages are in English: they are read by programs and administrators. Interfaces that show them to people (the web site, the extensions) translate their own texts.

| Route                                                            | Purpose                                                     | Access                     |
| ---------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------- |
| `GET /api/v1/packages?q=&tool=&catalog=`                         | Search                                                      | Public for public catalogs |
| `GET /api/v1/packages/{id}`                                      | Details                                                     | same                       |
| `GET /api/v1/catalogs/{slug}/packages/{name}`                    | Details, from the name of the package in a catalog          | same                       |
| `GET /api/v1/packages/{id}/versions`                             | Indexed versions                                            | same                       |
| `GET /api/v1/packages/{id}/versions/{version}`                   | Primitives, files, scan findings                            | same                       |
| `GET /api/v1/packages/{id}/versions/{version}/file?path=`        | Text of a file                                              | same                       |
| `POST /api/v1/packages`                                          | Adds a repository to the catalog                            | Editor                     |
| `POST /api/v1/packages/{id}/refresh`                             | Reads the repository again                                  | Editor                     |
| `DELETE /api/v1/packages/{id}`                                   | Removes a package                                           | Administrator              |
| `GET /api/v1/catalogs/{slug}/export/{format}`                    | Native marketplace (`claude`, `codex`, `copilot`, `cursor`) | Same as reading            |
| `GET`/`POST /api/v1/catalogs`, `PUT`/`DELETE …/members/{userId}` | Catalogs and members                                        | Administrator to write     |
| `POST /api/v1/auth/login`, `/logout`, `GET /api/v1/me`           | Session                                                     | —                          |
| `GET`/`POST`/`DELETE /api/v1/tokens`                             | Personal API tokens                                         | Signed in                  |
| `GET`/`POST /api/v1/users`                                       | Accounts                                                    | Administrator              |

Example:

```bash
curl -X POST http://localhost:8080/api/v1/packages -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"source":"acme/code-review"}'
```

On the CLI side, a server is added as a registry:

```bash
ahub registry add https://catalog.example.org
```

## Remote MCP server

`/mcp` is a read-only MCP server (Streamable HTTP, stateless) over the catalog: `catalog_search`, `package_info`, `catalog_uses` and `catalog_packs`. Assistants connect to it by URL, for example `https://agenteca.org/mcp`, and search and read packages without running anything on the user's computer. Each result gives, for the user, the `ahub` command that installs the package (`ahub add <name>@agenteca`); installing stays on the user's computer, plan first. No description or answer tells the assistant to run it.

`/opencode/skills/` is an [OpenCode HTTP skill catalog](https://opencode.ai/docs/skills/) with the Agenteca `hub` skill: `"skills": ["https://agenteca.org/opencode/skills/"]` in `opencode.json` loads it.

## Sign-in with GitHub

With a GitHub OAuth App configured, anyone can sign in with GitHub. The app requests **no scope**: the server reads only the public profile, and stores no personal address (an account's address is its GitHub no-reply address). The GitHub token is kept in the server's memory for one hour after sign-in, to check repository access, and never written to the database.

Create the OAuth App under the GitHub account or organisation that runs the catalog, with the callback address of the web site (`https://<site>/auth/github/callback`). Logins listed in `AGENTECA_ADMIN_GITHUB` are administrators; removing a login from the list takes the role back at its next sign-in.

### Deleting an account

`DELETE /api/v1/me` deletes the signed-in account, from a session only (never with an API token). Its sessions, API tokens, reviews and catalog memberships go with it; its reports stay, without it. The packages it added stay in the catalog without a maintainer, or are deleted too with `?deletePackages=true`, except the ones taken down by a moderator. The only administrator cannot delete their account (`LAST_ADMIN`). Signing in with GitHub again later creates a new, empty account.

## Roles and catalogs

Three roles, free of charge: **reader**, **editor** (publishes any repository), **administrator** (moderates, manages accounts and catalogs).

Any account signed in with GitHub can also add, to a public catalog, the **public GitHub repositories it can write to** (checked with GitHub when the package is added). A package is published as soon as one of its versions passes the security scan; when none does, it stays `blocked` and only its maintainer sees it, with the findings. The maintainer edits the description, tags and tools, refreshes and deletes the package. Limits: 20 new packages per account per day, 30 repository reads per hour.

Anyone signed in can **report** a package. Administrators review reports (`GET /api/v1/reports`), take a package down (`POST /api/v1/packages/{id}/remove`, with a reason its maintainer sees) or put it back. A package taken down stays down across refreshes, and its maintainer cannot delete it to add it again.

### Stars, ratings, installs and collections

- **GitHub stars** are read when a package is added or refreshed, then every `AGENTECA_REFRESH_HOURS` hours (and 30 seconds after the server starts), with the credentials of the server, never those of a user. A daily point is kept for 90 days to compute the trend.
- **Ratings and reviews**: any signed-in account rates a package from 1 to 5 stars, with an optional text (`PUT /api/v1/packages/{id}/reviews/mine`); one review per account and package; the maintainer of a package cannot rate it. Reviews can be reported (`POST /api/v1/reviews/{id}/reports`) and hidden by an administrator (`PATCH /api/v1/reviews/{id}`).
- **Install counts**: after installing or updating packages, `ahub` reports the name, version and target tool of each one to the catalog that lists it (`POST /api/v1/installs`), unless the user turned it off. The server stores only a total per package, day and tool (`installs` in package objects). To keep one computer from inflating the counts, it counts a caller once a day per package and tool, and at most 100 installs a day; callers are known in memory only, by a keyed hash whose key changes every day, and their addresses are never written.
- **Failures and removals**: `ahub` also says when an installation fails, with a reason of a short list and never the message of the error, and when a package is removed (`POST /api/v1/outcomes`), under the same setting and the same limits. Only totals per day, package, tool and reason are stored, for two years; the administrators alone read them.
- **Requests for extensions**: after a search that finds nothing, a visitor of the site can send its words (`POST /api/v1/requests`, where the visits are counted). The server keeps the words, the day and the number of requests, for one year; not who wrote them. Words that hold an address, a link or a long number are refused.
- **Sorting**: `GET /api/v1/packages?sort=stars|rating|trending|installs`. The rating order pulls each mean towards 3.5 as if it had two more ratings, so that a single review does not come first. The trend adds the stars gained over the last week, three points per review of the last two weeks and the installs of the last week.
- **Collections** by profession or use, managed by administrators (`PUT /api/v1/collections/{slug}`, with titles in the languages of the site), listed by `GET /api/v1/collections`; `GET /api/v1/packages?collection=<slug>` lists their packages.

New version tags are picked up every `AGENTECA_REFRESH_HOURS` hours, or at once with `POST /api/v1/packages/{id}/refresh`. A new version that the scan blocks is not published: the previous one stays the latest, and its files stay readable only by the maintainers.

A catalog is **public** (readable without an account) or **private**. In a private catalog, only its members and the administrators have a role; for everyone else, it cannot be told apart from a missing catalog (404 answer).

## Private spaces of companies

A space shows the people of a company the extensions that its own GitHub, GitLab or Bitbucket repositories contain (`AGENTECA_SPACES`). It is apart from the catalogs: its own tables and its own routes (`/api/v1/spaces`), so that no public list, search, export or MCP answer can reach it, and the administrators of the server have no access to it either.

- An administrator of the space links a repository or a whole group with a **reading key** made on GitLab or Bitbucket. The key is tried first, and refused when the host says that it could write. It is kept encrypted (AES-256-GCM) and never given back, not even in part. On GitHub there is no key: see below.
- The repositories are read when they are linked, every `AGENTECA_REFRESH_HOURS` hours, and on demand. The copy is erased after each reading: the database keeps the names, the descriptions, the list of the files and what the security check found, never their text.
- What is found is seen by the administrators of the space only, until they show it: to everyone in the space, or to the **teams** they choose. A member sees what is for everyone and what is for one of their teams, and is not told that there is more. `GET …/extensions?as=<person>` gives an administrator exactly what someone else sees.
- What the security check blocks is never shown. If it had been, it is taken back, and shown again only by a new decision.
- Two roles: `admin` sees and manages everything in the space, `member` sees what is shown to them. The teams belong to one space, and the database itself refuses in them someone who is not in it.
- What was erased and comes back (another link reads it in turn, the app is put back, a folder is moved in a repository) is for the administrators until someone chooses who sees it, whatever the link says about the next extensions found.
- People join with an invitation link that works once, for seven days. Only its fingerprint is kept. It can be reserved for one GitHub account, or for the address of one work account, and has to be when it makes an administrator; it can also name the teams the person joins. The links that someone made stop working when that person is no longer an administrator of the space.
- An administrator signed in with a work account can also open the space to the people of **their own company** (`PUT …/door`): they find it in their list and join it as members, without a link. Someone who was removed does not come back that way, even with a new account; an invitation lets them in again.
- An extension is installed from the same place (`GET …/extensions/{id}/files`), by the same rule: whoever does not see it does not get it, checked before and after its repository is read. That repository is read again at that moment, with the same checks as a reading, so a right withdrawn on the host counts at once. A newer version goes through the security check first; what the check blocks is given to nobody. No copy is kept. 20 MB per extension, 300 installations per person and per hour.
- A space also says what its people can install from the **public catalog** (`…/catalog`): everything, only the packages it has accepted, or nothing, with another rule for a team if needed (the widest one counts). `ahub`, and what is built on it, follow the rule for the people signed in. It does not hold the administrators of the space, who choose it, nor someone who does not use Agenteca, and this public catalog stays open to everyone.
- Every change of who sees or manages what, of what can be installed, and every installation from a space is in the audit log.
- Reading from a session or an API token; managing a space from a session only.
- Limits: 3 spaces per account, 50 linked addresses, 300 repositories per address, 200 extensions per repository, 500 people, 100 teams.
- The server only calls public addresses over HTTPS, checked again at each connection, unless `AGENTECA_SPACES_PRIVATE_NETWORK` is set.

### Work accounts

People can sign in with the account that their company gives them at **Google** (Workspace) or **Microsoft** (Entra ID), without a GitHub account. It is for the private spaces: reviews and publications stay with GitHub, which tells who maintains a repository, and a work account never administers the server.

- A person is known by the number that the provider gives them, never by their address: the same address at Google, at Microsoft or on another account is someone else.
- Personal accounts are refused (`WORK_ACCOUNT_REQUIRED`): Google has to name the Workspace domain (`hd`), and Microsoft the organisation (`tid`), whose keys have to sign the answer.
- With Microsoft, the administrator of any organisation can write any address on an account. An address is only used to recognise someone, for an invitation, when Microsoft says that their organisation has proved its domain (`xms_edov`). Otherwise the administrators of the space see it as not checked.
- The company is asked again after `AGENTECA_SIGN_IN_DAYS` days (7): someone whose account was closed no longer enters after that, on the site and on their computers. When another company manages the account, what the door of the first one had opened is closed.
- Computers sign in with a code confirmed on the site (`providers.work` in `GET /api/v1/auth/providers`).

Google: in the Google Cloud console, an OAuth client of the type "Web application", with the redirect address `<AGENTECA_WEB_URL>/auth/google/callback`, and a consent screen for external users, in production. Only `openid`, `email` and `profile` are asked for.

Microsoft: in the Entra admin center, an app registration for accounts in any organisational directory, with the web redirect address `<AGENTECA_WEB_URL>/auth/microsoft/callback`, and a client secret (it expires: note when). In "Token configuration", add the optional claims `email` and `xms_edov` to the ID token.

### GitHub

GitHub repositories are read by a **GitHub App**, that the owner of the repositories installs on their account and that can only read. An installation alone opens nothing here:

- Only a person who **administers** a repository on GitHub links it, signed in here with the same GitHub account. GitHub is asked, never the browser: the `installation_id` in the address people come back with is ignored.
- A linked repository is read by the rights of that person, checked **at each reading**: they must still administer it on GitHub, and still be an administrator of the space. Otherwise it is no longer read, and someone who does both has to link it again (`PERSON_LOST`). To link all of an account means all the repositories that this person administers there.
- A repository no longer shared with the app, or an app taken off the account, erases what had been read (`NOT_SHARED`, `APP_REMOVED`). An app on hold, or GitHub not answering, erases nothing.
- Repositories are known by the number GitHub gives them: a new name is followed, and another repository that takes an old name does not get what had been decided for the first one.
- The server asks for tokens that only read, one repository at a time to copy it, and refuses those that could do more. They live an hour at most, in memory. So does the token of the person who links, which is never written down.

Settings of the app (GitHub > Settings > Developer settings > GitHub Apps):

| Setting                                                | Value                                                  |
| ------------------------------------------------------ | ------------------------------------------------------ |
| Redirect URI (callback)                                | `<AGENTECA_WEB_URL>/spaces/github`                     |
| Allow wildcard matching                                | **off** (GitHub ticks it by itself)                    |
| Expire user authorization tokens                       | on                                                     |
| Request user authorization (OAuth) during installation | **off**                                                |
| Setup URL, and "Redirect on update"                    | `<AGENTECA_WEB_URL>/spaces/github`, on                 |
| Webhook                                                | off                                                    |
| Repository permissions                                 | Contents: read-only, Metadata: read-only, nothing else |
| Organization and account permissions                   | none                                                   |
| Where can this GitHub App be installed?                | Any account                                            |

## Export to native marketplaces

`/api/v1/catalogs/{slug}/export/{format}` produces the `marketplace.json` expected by Claude Code, Codex, Copilot CLI or Cursor.

By default, only the packages that are **also native plugins** are exported: these tools can only install their own plugin layout, not an OpenAPM package. `?all=true` exports everything; non-native packages stay installable with `ahub` or `apm`.

Limits: the Cursor format only documents local sources, so a Cursor export of remote repositories is empty. The fields of the `url` source in the Codex format are not confirmed by its documentation.

## Security

- Passwords hashed with scrypt; **only the hash** of tokens is stored.
- 12-hour sessions; API tokens without expiry, revocable.
- Sign-in answers the same way whether or not the account exists.
- Every indexed version is scanned (hidden Unicode, suspicious patterns); findings are exposed by the API.
- Audit log: one JSON line per event on standard output.

Not covered yet: rate limiting of sign-in attempts (to be done at the proxy), token rotation, account deletion through the API. The per-account limits of additions and reports are kept in memory: they reset when the server restarts.

## A module of your own

The server exposes five extension points in [`src/extensions.ts`](src/extensions.ts): `AuthProvider` (another sign-in), `AccessPolicy` (other roles and rights), `AuditSink` (another audit log), `PublishGate` (validation before publication), `ProvisioningSource` (accounts created from elsewhere). There is no paid edition: all of Agenteca is in the public repositories.

At start-up, the server tries to load the module `AGENTECA_EE_MODULE`. If it is absent, the default implementations apply and nothing is missing. If it is present but broken, the server refuses to start rather than run without the expected controls.

## Data model

SQLite, migrations applied at start-up (`src/db.ts`): `users`, `tokens`, `catalogs`, `catalog_members`, `packages`, `package_versions`, `package_files`.

## Development

```bash
npm test
```

The tests create real temporary git repositories and an in-memory database; no network access. In CI, `agenteca-core` is cloned next to this repository: no package published on npm is needed.

## License

AGPL-3.0. Contributions require a contributor license agreement (CLA), described in the `.github` repository of the organisation.
