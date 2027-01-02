# Changelog

This project follows [Semantic Versioning](https://semver.org/) and the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. The API version is the one of `openapi.json`.

## [Unreleased]

### Added

- What people would like their assistant to help with, in one sentence, on a public page (`/api/v1/wishes`, migration 24), where the visits of the site are counted. The catalog team reads each one before it is shown, may take out what says who wrote it, and answers with packages of the catalog; others can say "me too". Only the sentence, its language, the day and the number of people are kept, one year at most, and what nobody reads leaves after a month.
- A repository that arranges its skills by theme, or one folder each at the root, can be published, and one that is only a marketplace of one folder is read as that folder. One that lists several extensions is refused, with their addresses (`@agenteca/core` 0.17.4). Before, such a package was listed with nothing to install.
- Each package of a list says for which applications its skills can be taken as files (`fileFor`), so that a pack can tell which ones go to the Claude app or to Gemini.
- A pack may be for oneself and not for a job (`family: "live"`, and the icon `home`): "Everyday life", "Find a job".
- The search also knows the words of home in the five languages: selling or buying something, children and stories, a card, condolences or a poem, plants, a bill, a family's history, a move. Who it is for ("my mother", "a friend") and "learn" count for less than the subject.
- The search knows the words of everyday life in the five languages: a CV, a job interview, meals, a trip, a gift, a speech, learning a language, a household budget. A word asked in the plural also finds its singular ("prompts"), and words that go with any subject ("easy", "ideas", "tonight") no longer leave a request without an answer.
- A skill as a file (`.skill` for Claude, `.zip` for Gemini), for the applications where a person adds it by hand: the Claude app and the Gemini app (`GET /api/v1/packages/{id}/versions/{version}/skills/{skill}.skill`). Only for the packages that hold nothing else than skills, that an editor has looked at (`PUT /api/v1/packages/{id}/chat-apps`), and whose version follows the written rules of the application; the version says it in `chatApps` (migration 23). Nothing is counted when a file is downloaded. In the file for Claude, which refuses them at the top of `SKILL.md`, `version`, `author`, `homepage` and `repository` go under `metadata`, and the file says so.
- The Creative Commons licenses BY 4.0 and BY-SA 4.0 are recognized from their text; those that forbid selling or changing are not taken for them.
- `GET /api/v1/withdrawn`: the packages that those who installed them are advised to remove, for `ahub audit` 0.19.0. An administrator chooses it when taking a package down (`warn`), and the reason stays between them and the maintainer; a package whose address on GitHub now leads to another repository is there by itself (migration 22). The list is the same for everybody.
- The tool `agent-skills`, for every other assistant that reads the shared folder `.agents/skills` (Windsurf, Kiro, Zed, Cline…), with `ahub` 0.18.0. The packages whose tools were found by the server, and that give something to an assistant that only reads skills, are marked with it (migration 21). Badges, and the quality of a package, still count the assistants that have a name.
- `GET /api/v1/packages` gives the first example of request of each package (`examples`), so that `ahub` can end an installation with something to ask, without another request.
- The address of the MCP server, opened in a browser, shows the page of the site that says how to connect it (`deploy/Caddyfile`). Nothing changes for the assistants.

### Security

- With core 0.15.0, the check blocks what sends passwords or access keys to the internet, and an order to hide something from the user right next to a dangerous one: such an extension can no longer be added to the catalog, nor shown to others in a private space. None of the 391 extensions of the catalog is concerned.
- With core 0.13.1, a hook written with `command` and `args` is judged whole: those that start a script of the package are no longer shown as installed (`mercadopago` and `stripe` in the catalog). The skill for OpenCode runs `ahub` 0.17.0.
- When a page cannot be served, the log of the front server (Caddy) no longer keeps the address of the visitor nor the words of the search.
- A search made up to be long no longer holds up the others: words are looked up in an index of the catalog instead of being compared with every text. The longest request takes a few milliseconds of processor instead of 150, and the answers are the same.
- Several calls to the MCP server in one request, and the largest files, count as several requests of their address.
- One subscriber has very many IPv6 addresses: they count as one in the installs, the failures, the visits and the requests for extensions, as they already did for the limit of requests.
- Deployment: `AGENTECA_IPV6=true` lets the server see the address of the visitors who come by IPv6. Docker showed them all as one, which shared the limit of a single visitor.

### Added

- `GET /api/v1/visits` tells, day by day, how many times the home page and the pages of extensions were seen, and how many times a button that installs was used. Nothing more is stored.
- `GET /api/v1/packages?collection=…&choices=all` gives the first example of request of each package, in the language asked for: the page of a profession shows it under each box.
- `GET /api/v1/catalogs/{slug}/packages/{name}`: the details of a package from its name, for the addresses of the site (`/packages/pdf`). Their visits stay counted with those of the numbered address.
- What an installation leaves out: `contents.hooks[].notInstalled` for the hooks that start a script of the package, which the totals no longer count, and `contents.workflows`. The packages already in the catalog get it at the first round after the server starts.
- Installations that fail and packages that are removed, in totals per day (`POST /api/v1/outcomes`): the package, the tool and a reason of a short list, never the message of the error. Another address than the one of the installs, so that a server that does not know it counts nothing. Requests for extensions (`POST /api/v1/requests`, where the visits are counted): the words of a search that found nothing, when the person chooses to send them, kept one year without knowing who wrote them. The totals of the visits gain the searches that find nothing, without their words, and the language of the browser, once a day and visitor. `GET /api/v1/visits` gives them all to the administrators. Migration 20.
- Visits of the site, in totals per day (`AGENTECA_VISIT_COUNTS`, off by default; migration 19): `POST /api/v1/visits` for the pages of the site, `GET /api/v1/visits` for the administrators. No cookie is used and no address is written down: a visitor is told apart for one day, in memory. Browsers that ask not to be tracked are left out by the site, programs by the server, and only the public pages count.
- Sign-in with the account that any company gives its people at Google or at Microsoft (`AGENTECA_GOOGLE_CLIENT_ID`, `AGENTECA_MICROSOFT_CLIENT_ID`), for the private spaces: `POST /api/v1/auth/work/{provider}/start`, then `POST /api/v1/auth/work/{provider}`. Personal accounts are refused, a person is never recognised by their address, and the company is asked again after seven days. An administrator can invite the address of a work account, and open the space to the people of their company (`PUT /api/v1/spaces/{slug}/door`, `POST /api/v1/spaces/{slug}/join`). Computers sign in with a code of the site. Migration 18.
- A company can install the server for itself (`AGENTECA_COMPANY`): its people alone enter, recognised by its directory with OpenID Connect (Microsoft Entra ID, Okta, Keycloak, Google Workspace and others). The directory says who comes in (all its people, or those of one group: `AGENTECA_OIDC_MEMBER_GROUP`), who administers, and who is in which group; a team of its space can be a group of the directory. What it said is asked again after seven days (`AGENTECA_SIGN_IN_DAYS`), and an administrator can close the access of someone at once. Nothing is answered to strangers. Computers sign in with a code shown by `ahub` (RFC 8628). See « Server of a company » in the README.

- Search corrects typing mistakes ("powerpint", "kubernets"): a word that no package has becomes the closest known one, and the answer says what was searched (`corrected`).

### Fixed

- The MCP server answers 405 to a client that asks for a stream of news, which it does not have, instead of an empty stream closed at once: Antigravity opened it five times, then dropped the connection.
- `deploy/backup.sh` erases the copies after the number of days asked: they stayed up to two days more.
- Deployment: a server that no longer answers, without having stopped, is started again after two to three minutes. Docker only called it unhealthy, and the site stayed down.
- Without the private key of its GitHub App, the server says in its logs which file is missing and what to do. The steps to bring the catalog back on a new machine are in `deploy/README.md`, tried from a real copy.
- A visit or an install that is counted no longer empties what the server keeps in memory: the next search took ten times longer.
- `openapi.json` is written once instead of at each request.
- Search puts first what does the job asked: a word that few packages have weighs more than one found everywhere ("web scraping"), a verb that goes with any subject weighs less than the subject ("write tests"), and a package made for one product comes after those made for everybody unless the product is named ("invoice" no longer starts with the cost of Azure). About fifty more needs are known in the five languages (forms, sign-in, lawsuits, parcels, outages…), and a Latin word is read among Chinese ones ("做一个PPT").
- Deployment: while the server or the site restarts for an update, Caddy keeps the requests waiting (30 seconds at most) instead of answering 502.
- The code that signs in a computer is worth nothing once its account is deleted, even when a new account has taken its number.
- The versions of a package are listed from the most recent to the oldest: those that had left the last ten came first.
- A request that is not JSON, or of another type than the one expected, is answered 400 or 415 (`VALIDATION`) instead of 500, and no longer fills the logs.
- A package in a GitLab subgroup, in Azure DevOps or on a Bitbucket server can be added: the address was cut after two names. Its source is kept in a form that says where the repository ends.

### Changed

- The list of the packages, which `ahub` and the app read whole at each start, is kept ready in memory for visitors without an account until the catalog changes: about five times as many can be served at once.
- The text of a file is kept once, compressed, whatever the number of versions and packages that hold it (migration 17): the database of agenteca.org held ten copies of nearly the same files, and becomes about five times smaller. The first start after the update rewrites the database, which takes some time and needs room for a second copy; an older version of the server can no longer read it.
- The automatic refresh writes only what has changed in a package, instead of writing all its files again every six hours.
- The automatic refresh first asks each repository, once for all its packages, whether its last commit or its tags have changed, and reads only the packages of those that have. Everything is still read once after a start, and once a week. For the 391 packages of agenteca.org, a round kept a processor busy for 26 minutes, four times a day.
- `deploy/backup.sh` compresses its copies (`.sqlite.gz`).
- A translated description stays when its author changes a few words of a long text (at most one word in ten, and none that turns the sentence around, like "not" or "deprecated"). One name added to the list of AWS services put the page back into English for everyone. The text a translation was made from is now kept (migration 12).
- The skill served to OpenCode (`/opencode/skills/`) runs `@agenteca/cli` 0.15.0: `update` and `remove` accept the names of the catalog. It also shows and installs the packs, and the extensions of the private space of a company. It signs in to the site that a company has for itself, and says what to do on a computer without Git.
- The list and the search of the packages answer about ten times as many requests: the words to search, the ratings, the installs and the translations are kept in memory until the database changes, instead of being read and prepared again for each request. The answers are the same.
- Behind the proxy, one address can send 1200 requests a minute (`AGENTECA_RATE_PER_MINUTE`, `0` for no limit), a quarter of them at once; beyond, the answer is 429 `TOO_MANY_REQUESTS` with `Retry-After`. Ten times more on `/mcp`, where an assistant asks for many people from one address. The web site next to the server, editors and administrators are not limited.
- The MCP server no longer gives the name of a branch ("main") as the version of a package without version tags: `version` is `null`, and `package_info` names the branch in `branch`.
- `@agenteca/core` 0.8.5: the files that a skill or a command names outside its folder are read, checked and listed with it, what the security check finds is said in plain words, the license that covers a skill is listed with its files, and an MCP server without an address is left out of the content of a package.
- Search by need: a request in plain words (« relire mon code », « répondre à un client », « résumer une réunion », 审查代码) finds the packages that do it. Accents and punctuation are ignored, small words and generic verbs dropped, set phrases (« réseaux sociaux », « compte rendu ») read as one, each word also stands for its synonyms in the five languages of the site, and Chinese is split into the words it knows. Whole words are compared, never a piece of one: « recruter » no longer finds « threat » through « hr ». The name, the clear names, the skills inside, the tags, the descriptions and the examples count in that order, the word itself more than a synonym. When some packages do all of what is asked, those that match one word only are left out; when none does, `partial` says so in the answer. A featured package wins a close match, then GitHub stars break ties.
- The tools a package is listed for leave out those for which installing it writes nothing (`deployableTargets` of `@agenteca/core`): an agent for a tool without agents, a package whose only hook runs one of its scripts. The automatic refresh corrects the packages already indexed.

### Security

- Private spaces: a repository is copied and read in a process of its own, with a limited memory, a limited time and none of the secrets of the server. A repository made for it could stop the whole server, or hold it up for hours. How much of a repository is read and kept is limited too: 300,000 files, 200 MB in the extensions, 200 extensions, 5,000 for a space.
- Private spaces: the repositories are read in turns, one at a time for each space, so that a large company does not keep the others waiting. The files of an extension are sent piece by piece, to a few people at once and two times at most for each: they no longer pile up in the memory of the server.
- The answers about an invitation to a private space are not kept by browsers and proxies, like the rest of the spaces.
- Deployment: `init: true` for the server, which clears away the git processes stopped halfway.
- zod 4: earlier versions can exhaust the memory while they check a large list. The rules of the API and of the MCP server are the same; the wording of the `VALIDATION` messages and of the MCP input errors changes a little.
- Sign-in: ten attempts in fifteen minutes from one address and twenty for one account, then 429. A password is checked without holding up the other requests, and an unknown account takes as long as a wrong password. Expired sessions are erased.
- A request larger than 32 KB without an account, or 256 KB with one, is refused (413 `BODY_TOO_LARGE`): checking a long list held up the whole server.
- Repositories larger than 500 MB, and versions whose content is larger than 400 MB or 30,000 files, are refused (`REPOSITORY_TOO_LARGE`); two repositories are read at the same time at most, none when less than 2 GB are left on the disk, and a repository that stops sending is given up after a minute. Any GitHub account could fill the disk or the memory of the server.
- The administrator role given by `AGENTECA_ADMIN_GITHUB` stays with the first GitHub account seen with that login: someone who takes the login after a change of name does not get it.
- An address on GitHub can change hands, once an author has renamed or deleted a repository. The server keeps the number GitHub gave to the repository that was added (migration 11) and compares it at every reading, claim and new publication. When it is another one, nothing is read, the package is hidden (`repositoryChanged`), and the moderators find a report about it. It comes back when the first repository does, when an editor accepts the other (`acceptRepository` on `POST /api/v1/packages/{id}/refresh`), or when the person who added it, and can write to the new one, publishes it again. While GitHub does not answer, the known packages wait for the next round.
- Deployment: containers without privileges, with a memory limit, and a read-only file system for the web site; Caddy refuses requests larger than 2 MB.

### Fixed

- `updatedAt` of a package is the date of the last commit that changed it, its folder only in a repository that holds others. It was the time of the last reading: every package looked updated a few hours ago, and the sort by date said nothing.
- Two people adding the same repository at the same moment: one of them got an error, both readings making the same copy on the disk. They now follow one another.

### Added

- Installation from a private space: `GET /api/v1/spaces/{slug}/extensions/{id}/files` gives the files of an extension to the people of the space who see it, and only to them. The server reads them from the git host of the company at that moment, and keeps no copy. The journal says who read or installed what.
- A space chooses what its people can install from the public catalog: everything, only what it has accepted, or nothing, with another rule for some teams (`GET` and `PATCH /api/v1/spaces/{slug}/catalog`, migration 15). `ahub`, the app and the extensions follow it for the people signed in to the space; the public catalog itself stays open to everyone.
- Private spaces for companies (`AGENTECA_SPACES`, off by default): the people of a space see the extensions that the GitHub, GitLab or Bitbucket repositories of their company contain. The administrators of the space link the repositories with a key that can only read, or on GitHub with an app that can only read (`AGENTECA_GITHUB_APP_CLIENT_ID`, `AGENTECA_GITHUB_APP_CLIENT_SECRET`, `AGENTECA_GITHUB_APP_KEY_FILE`): only those they administer there, and for as long as they do. They choose who sees each extension (themselves, some teams or everyone), and invite people with a link that works once, reserved for one GitHub account if they want, and always when it makes an administrator. Routes under `/api/v1/spaces` and `/api/v1/space-invitations` (migration 14); `GET /api/v1/auth/providers` says in `spaces` whether the server has them. `GET /api/v1/auth/providers` says with `spacesOpen` when anyone signed in can create one.
- Collections (packs) hold a choice for each package: a task or a software to connect to (`kind`), a label in five languages, the name of the software, whether it is ticked by default (`selected`) and whether its online services are connected (`connections`). `PUT /api/v1/collections/{slug}` takes `choices` and `family`; the lists give `choiceCount`, `appCount` and `family`. `GET /api/v1/packages?collection=…` still gives the ticked ones only, and all of them with `choices=all`. Ten more icons. Migration 13.
- `webUrl` on the collections, when the server knows the address of the site.
- MCP server: `catalog_packs` shows the packs by profession, then the extensions of one, with the command that installs them all. In the assistants that show MCP Apps (Claude, ChatGPT), it opens a page in the conversation (`app/packs.html`), in the language and the theme of the assistant: the user ticks extensions, then installs them with Agenteca. The others get the same as text. The page asks for no network access. The three other tools are unchanged.
- Clear names: `title` on every package (« Create and edit Word documents » for docx), in the language asked for with `lang`, English otherwise. `GET` and `PUT /api/v1/packages/{id}/titles` (maintainer or editor), searched in every language, given by the MCP tools `catalog_search` and `package_info`. Migration 10 adds the table.
- Examples of requests a package answers (« What you can ask it »), up to five per language (en, fr, es, zh, hi): `GET` and `PUT /api/v1/packages/{id}/examples` (maintainer or editor), `examples` in the details of a package in the language asked for (English otherwise), searched in every language, and listed by the MCP tool `package_info`. Migration 9 adds the table.
- `author` on `GET /api/v1/packages`: the packages whose GitHub repository belongs to an account or an organisation, letter case ignored.
- `GET /api/v1/packages/{id}/badge.svg`: a badge for the README of a package, « Agenteca | 16 tools · ★ 4.5 » (the tools it installs into, its rating when it has one), kept an hour by browsers and image proxies.
- `GET /api/v1/packages/{id}/quality`, and `quality` on each item of `/api/v1/me/packages`: a checklist for the maintainer (scan without alerts, versions from tags, a description of 40 characters or more, a license, a README, every tool), each check `ok`, `partial` or `missing`. Not a ranking between packages.
- Ten new tools in the API and the MCP server: Antigravity (`antigravity`), CodeBuddy (`codebuddy`), DeepSeek Harness (`deepseek`), Gemini CLI (`gemini`), Kimi Code (`kimi`), Mistral Vibe (`mistral`), Qoder (`qoder`), Qwen Code (`qwen`), TRAE (`trae`) and ZCode (`zcode`). Migration 6 extends the inferred tools of the packages already indexed to them (tools stated by a publisher are kept).
- The marketplace export has its own `MarketplaceFormat` parameter (Claude Code, Codex, Copilot CLI, Cursor): a tool with no native marketplace format is refused instead of failing.
- Sign-in of the command line (`ahub login`): `POST /api/v1/auth/github/token` takes a GitHub token from the device flow of the server's GitHub app (checked with its client secret; a token of another app is refused) and returns an API token named `ahub`; `PUT` on the same path confirms the GitHub access of that token for an hour, for the same GitHub account only. `/api/v1/auth/providers` gives the device-flow addresses.
- The OpenCode skill served at `/opencode/skills/` runs `@agenteca/cli` 0.2.5 (same text as agenteca-opencode 0.3.1).
- Deployment: the site receives `AGENTECA_GOOGLE_SITE_VERIFICATION`, the token of the Google Search Console meta tag.
- `GET /api/v1/packages/{id}/versions/{version}/files`: every file of a version with its text, in one request (same rule as one file: a version blocked by the scan only for its maintainers). ahub reads it to show a package of the catalog without cloning its repository.
- `/.well-known/openai-apps-challenge` serves the domain-verification token of the OpenAI plugin directory, set with `AGENTECA_OPENAI_APPS_CHALLENGE`.
- Remote MCP server: the install command is `ahub add <name>@agenteca` (the client decides how to run `ahub`), apply with `--expect-plan <planHash>`, and every tool declares `destructiveHint: false` as the OpenAI plugin directory requires.
- Remote MCP server at `/mcp` (Streamable HTTP, stateless, read only): `catalog_search`, `package_info`, `catalog_uses`, with the `ahub` command that installs a package and the plan-first steps. Assistants search and read the catalog without running anything on the user's computer.
- OpenCode HTTP skill catalog at `/opencode/skills/` (`index.json`, `hub/SKILL.md`): one line in `opencode.json` brings the Agenteca skill.
- Search also matches the source of a package, which names its publisher (`anthropic`, `openai`).
- Production deployment: the logs of each container are capped (5 files of 10 MB, the oldest erased first).
- A package that does not declare its license gets the one of its folder's license file, failing that the repository's (`detectLicense()`: Apache-2.0, MIT, BSD, ISC, MPL-2.0, GPL, LGPL, AGPL, Unlicense, CC0). A folder whose own license is not recognized does not take the repository's.
- Production deployment (`deploy/`): GitHub sign-in, web address and proxy settings of 0.2, `www` redirect, images built on the server from source until they are published (`compose.build.yaml`), backups kept 14 days, and a step-by-step guide.
- OpenCode among the tools (`opencode`): packages that do not state their tools are listed for it too, and install counts accept it.
- Sign-in with GitHub (`GET /api/v1/auth/providers`, `POST /api/v1/auth/github`), without any GitHub scope and without storing a personal address. `AGENTECA_ADMIN_GITHUB` names the administrators.
- Maintainers add the public GitHub repositories they can write to (`POST /api/v1/packages`, checked with GitHub), with a preview that writes nothing (`dryRun`). Limits per account.
- `GET /api/v1/me/packages`, `GET /api/v1/me/github/repositories`, `PATCH /api/v1/packages/{id}` (description, tags, tools; `featured` for administrators), `GET /api/v1/tags`.
- Moderation: reports (`POST /api/v1/packages/{id}/reports`, `GET /api/v1/reports`, `POST /api/v1/reports/{id}/dismiss`), take-down and restore of a package.
- Automatic refresh of every package (`AGENTECA_REFRESH_HOURS`, 6 hours by default).
- Package objects carry `owner`, `scan`, `contents` (counts), `featured`, `statusReason`, `createdAt`, and `webUrl` when `AGENTECA_WEB_URL` is set. Versions carry their `readme`. Search accepts `tag`, `featured` and `sort`.
- Database migration 3 (GitHub accounts, package owners and moderation, reports).
- GitHub stars of each package (`stars`), read with the credentials of the server (`AGENTECA_GITHUB_TOKEN`, optional) and kept as a daily history for the trend.
- Ratings and reviews (`GET /api/v1/packages/{id}/reviews`, `PUT` and `DELETE /api/v1/packages/{id}/reviews/mine`); package objects carry `rating`. Reviews can be reported and hidden by an administrator.
- Search sorts by `stars`, `rating` and `trending`, and filters by `collection`.
- Collections of packages by profession or use (`GET /api/v1/collections`, `GET`, `PUT` and `DELETE /api/v1/collections/{slug}`), with translated titles; new access action `collection.manage`.
- Database migration 4 (stars and their history, reviews, collections).
- Account deletion (`DELETE /api/v1/me`, from a session only): sessions, tokens, reviews and memberships are deleted, reports stay without the account, packages stay without a maintainer unless `deletePackages=true`. The only administrator cannot delete their account.
- Anonymous install counts reported by `ahub` (`POST /api/v1/installs`): only a total per package, day and tool is stored; package objects carry `installs`, search sorts by `installs`, and the trend counts the installs of the last week. `AGENTECA_TRUST_PROXY` reads the caller address behind a reverse proxy (database migration 5).

- `POST /api/v1/packages` accepts `tools`: the compatible tools of a package that does not declare them (for example a native plugin of a single tool). They are kept when the package is refreshed (database migration 2).

### Changed

- When a package name is already used by another source in a catalog, the error suggests the `name` field.
- A package whose every version is blocked by the security scan is `blocked` instead of published; a new blocked version no longer replaces the latest clean one. The files of a blocked version are shown only to its maintainers.
- The account that added a package can delete it; deleting a package taken down by a moderator stays reserved to administrators.
- A refused publication (premium validation) no longer writes anything.
- API version 0.2.0.

## [0.1.0] - 2026-11-10

### Added

- Indexing of a git repository: SemVer tags, manifest, content and scan of each version.
- Search, details, versions and file reading of a package.
- Local accounts, sessions, API tokens; administrator, editor and reader roles.
- Public and private catalogs, with members.
- Export to native marketplaces (Claude Code, Codex, Copilot CLI, Cursor).
- OpenAPI 3.1 contract generated from the code.
- Extension points for the premium edition.
- Docker images and `compose.yaml`.
