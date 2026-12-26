# AgentHotel - Agent Instructions

## Architecture

Three-container system managed by docker-compose:
- **backend** (Node.js/Express): Manages AI agent containers via Docker API (dockerode), stores state in SQLite
- **frontend** (React/Vite): Served by nginx, talks to backend via `/api/*`
- **caddy**: Reverse proxy, routes panel traffic and dynamically manages agent subdomain routes

Backend requires `/var/run/docker.sock` to create/manage agent containers.

The backend also runs with `pid: host` + `privileged: true` so the Server Console page can `nsenter` into the host's namespaces (PID 1) and run commands on the VPS host (privileged is required because AppArmor/seccomp otherwise block the namespace switch); the docker.sock mount already grants host-root equivalence, so this adds no real privilege.

## Resource Guardrails

The panel is self-protecting (no Docker Swarm — deliberately, plain Docker only):
- Panel containers (backend/frontend/caddy) run with `cpu_shares: 2048` and `oom_score_adj: -500`
- Agent containers are created with `cpu_shares: 256`, `OomScoreAdj: 500`, `PidsLimit` from `PIDS_LIMIT` (default 512, `DEFAULT_AGENT_PIDS` host-wide; `backend/lib/pidsLimit.js`), plus CPU/RAM caps (defaults 1 core / 1024 MB, overridable per agent via `CPU_LIMIT` / `MEMORY_LIMIT_MB` in the agent config, host-wide via `DEFAULT_AGENT_CPU` / `DEFAULT_AGENT_MEM_MB`)
- Shares only matter under CPU saturation, so agents use all idle capacity but can never starve the panel
- Agent containers run under Docker's default runtime (runc) unless `CONTAINER_RUNTIME` in the agent config, the `default_container_runtime` setting or `DEFAULT_AGENT_RUNTIME` names another registered one, such as gVisor's `runsc` (`backend/lib/containerRuntime.js`). It is checked against `docker info` before a guest is torn down, and never passed to the guest as env

## Critical Build Details

**Dockerfiles use `npm install`, not `npm ci`.** `backend/package-lock.json` and `frontend/package-lock.json` are committed — CI installs from them with `npm ci` — but the images deliberately do not, so a fresh VPS install never fails on a lock file that drifted from `package.json`. Do not switch the Dockerfiles to `npm ci` without weighing that.

Backend Dockerfile: `npm install --omit=dev`
Frontend Dockerfile: `npm install` then `npm run build`

## Caddy Configuration

Caddy uses JSON config (`docker/caddy.json`), loaded via `caddy run --config /etc/caddy/caddy.json`. Uses `caddy:2` (full image, not alpine) because the alpine variant lacks the `letsencrypt` TLS module required for automatic HTTPS.

Backend dynamically adds/removes agent routes via Caddy's admin API, which listens **only on a Unix socket** (`unix//run/caddy-admin/admin.sock`) in the `caddy-admin` volume that Caddy and the backend mount, and nothing else. **Never put it back on TCP** (`0.0.0.0:2019` or any port): guests share Caddy's Docker network, and an unauthenticated admin API there let any guest rewrite every route, including the panel's own (security sweep, 2026-09-30). Every call goes through `caddyFetch` in `backend/lib/caddyAdmin.js`:
- Add: `POST /config/apps/http/servers/srv0/routes` with `@id: "agent-${domain}"`
- Remove: `DELETE /id/agent-${domain}`

**Plain http is sent on to https** (`backend/lib/httpsRedirect.js`, 2026-12-11). `srv0` listens on :80 and :443 with one route list, and a Caddy server that listens on the http port gets no automatic redirects, so every hostname pointed straight at the server answered in clear as well. The route `https-redirect` sits first in the list and answers a plain-http request for a named host with a 308. It leaves alone: peers on private addresses (cloudflared, NetBird's proxy, guests), a request whose proxy says `X-Forwarded-Proto: https`, ACME challenges, and a host that is an address or `localhost`. It exists only while the panel has a domain, and the setting `https_redirect` = `off` removes it. Agent routes are inserted at index 0, so `ensureHttpsRedirect()` moves it back to the front after each one and once a minute.

**Every guest gets the visitor's address as `X-Real-IP`.** Agent routes set it from Caddy's `{http.vars.client_ip}`, and `srv0` reads `X-Forwarded-For` strictly (`client_ip_headers`, `trusted_proxies_strict: 1` — in `docker/caddy.json`, and set at start by `realClientIp()` so an upgrade needs no Caddy restart): the right-most address that is not a trusted proxy. Behind the tunnel that is the visitor, not cloudflared; behind NetBird, not the mesh proxy; reached directly, the connection's own address, whatever the visitor sends. A guest that logs or throttles by address should read `X-Real-IP` (AgentReports: `TRUSTED_PROXY_HEADER=X-Real-IP`). A guest on the shared Docker network is itself a trusted hop and can claim any address — the network is shared, so a hostile guest could reach the other guest's port directly anyway.

**A guest can have more than one interface on its domain** (`backend/lib/guestRoute.js`, `plugin.routeLayout`). A runtime returning a layout gets one route whose handler is a subroute, so each hostname still has one `@id`. Hermes uses it for the Webapp (the Desktop workspace in a browser, 2026-11-09): with `HERMES_WEBAPP=true` the root goes to 9120 and `/admin` to the dashboard on 9119, prefix stripped and named in `X-Forwarded-Prefix`. `/assets/*` with a `Referer` under `/admin` also goes to 9119: the dashboard's bundle preloads `/assets/…` without the prefix, and a failed CSS preload left its Chat page blank. `buildConfig` sets the switch, so it is on for new guests and absent, meaning unchanged, for older ones; set it in the Environment tab and redeploy to turn it on. Both interfaces share one login, so `/admin` is not a permission boundary, and cookies are per path, so each asks for sign-in once. Health checks stay on the agent's own port (9119). A layout can also list exact `paths` sent to another port unchanged. Hermes uses that for A2A from outside the hotel (2026-11-10): with `HERMES_A2A_PUBLIC=true`, `A2A_PORT` and `A2A_PEER_TOKENS` (or `A2A_BEARER_TOKEN`) set, `/a2a` goes to the A2A port with the prefix stripped, because Hermes answers JSON-RPC at its root, and `/.well-known/agent-card.json` and `agent.json` go there unchanged. `buildEnv` then adds `A2A_PUBLIC_URL=https://<domain>/a2a`, `A2A_HOST=0.0.0.0` and `A2A_RATE_LIMIT=20` unless they are set. Without a token Hermes binds loopback only, so the switch does nothing then. Guests inside the hotel reach each other on `http://<container>:9900` and need none of this.

**A wildcard guest gets its certificates one name at a time** (`backend/lib/onDemandTls.js`, 2026-11-11). `*.example.com` in a guest's `DOMAIN_ALIASES` is a route like any other, but Caddy gets certificates over HTTP-01, and a wildcard certificate needs DNS-01, so HTTPS on every subdomain failed (a 525 behind Cloudflare). A wildcard route now comes with an on-demand TLS policy for it (`@id` `ondemand-<wildcard>`, inserted at the front of the policies, because Caddy takes the first match and a subject-less policy matches every name). The first visit to `cafe.example.com` makes Caddy ask `GET /tls-ask?domain=…`. The answer is yes only when the name is exactly one label under a guest's wildcard and that guest answers `GET /` for it with 2xx or 3xx. Lobby returns 404 for a site it does not have, so random subdomains cannot spend Let's Encrypt's rate limit (about 50 names per registered domain per week). Caddy asks through a second server on its own loopback, `127.0.0.1:2020`, which forwards only that path to the backend socket. `/tls-ask` is outside `/api`, and the panel's public route forwards only `/api/*` and `/mcp`, so nothing else reaches it. The ask server, `on_demand.permission` and the policy are set whenever a wildcard route is, which also restores them after a Caddy restart. The policy is replaced in place (PATCH by id) and removed only after its route. A wildcard route without its policy makes Caddy try to get the wildcard certificate itself, and that was seen in a scratch Caddy between a delete and a re-add. `removeUnownedRoutes` also drops policies no guest owns. The Lobby template asks for Extra domains at deploy and explains both ways: one name per site, or one wildcard.

The panel route carries security headers (`X-Frame-Options`, `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy`) and is re-created each minute if Caddy lost it.

## Runtime Plugins

Backend supports seven runtimes in `backend/plugins/`:
- `hermes`: NousResearch Hermes agent
- `openclaw`: OpenClaw persistent agent
- `odysseus`: Self-hosted AI workspace
- `docker-app`: Generic Docker image deployment
- `git-app`: Builds a repository's Dockerfile (how Take — AgentTake, formerly reel-studio — and Lobby deploy)
- `git-compose`: Runs a repository's compose file, for stacks that mount their own files (SkillHub)
- `compose`: A compose file given as text

Templates in `templates/<id>/meta.yaml` with a `deploy:` block are recipes on top of these runtimes (`runtime: docker-app | compose | git-app | git-compose`), with `secrets:` generated per deploy.

Providers come in two kinds, decided by name (`backend/lib/builtinProviders.js`): a **built-in** (OpenAI, OpenRouter, Anthropic, …) hands a guest only its key, `<SLUG>_API_KEY`; an **own endpoint** also hands over `<SLUG>_BASE_URL` and `<SLUG>_MODELS`. Agents name models as `provider/model` — a bare name lets Hermes guess the vendor from it.

**A gateway among the guests gives each agent its own key** (`backend/lib/gatewayKeys.js`, 2026-12-26). A provider row whose `gateway_agent` names a guest running Sluss-lite is one. Its `apiKey` is the panel's own key, for listing and testing models, and must never reach an agent: `injectProviderEnv` takes the agent as its fourth argument and asks `envFor` for that agent's key instead. A caller that leaves the agent out hands over no key at all. Keys are in `gateway_keys`, revoked by `release` on every delete path and hourly by `releaseGone` when the gateway was down. The admin key is read from the gateway guest's config when needed and is never copied. A key the panel made is not checked at redeploy, so one revoked in the gateway stays revoked.

Each runtime has a template in `templates/<runtime>/Dockerfile` (except docker-app which pulls images directly).

**A rebuild removes the image it replaces** (`backend/lib/replacedImages.js`). `ensureAgentImage` notes the image id the tag pointed to before the build; once the agent's new container has settled healthy (six good health checks in a row, 15 min at most), that image is removed — never forced, and only when no container, running or stopped, still uses it. A Git App rebuilds `agenthotel-<id>:latest` on every redeploy, and six reel-studio redeploys (~2.5 GB each) filled a 38 GB disk before this (2026-10-09). A template image `<runtime>-agenthotel:latest` is shared, so the old one is kept while any other agent of that runtime still runs it, and removed by the deploy that moves the last one off. A failed removal is logged and never fails the deploy; a deploy that never settles keeps the old image. The list is in memory, so a panel restart forgets it and the manual prune reclaims the rest. compose and git-compose run `up -d` without `--build`, so they never retag and are not covered.

**Overlapping or back-to-back rebuilds of one agent never lose an image** (2026-10-09: reel-studio redeployed from the button and over MCP a minute apart, same commit; the MCP path ran outside the deploy queue, both builds read the same "previous" image, and the first build's 2.5 GB image was never retired). Every deploy path — REST create/redeploy/`PUT /api/agents/:id`, and the MCP `create_agent`/`set_agent_env`/`redeploy_agent` tools — goes through `enqueueDeploy`, and MCP `redeploy_agent` *is* `redeployAgent`. `replacedImages.rebuilt()` retires both what the tag pointed at before the build and the last image the panel built under that tag, and each deploy releases only what was retired up to its own build (`mark()`), so an earlier deploy settling never frees a later build's rollback image. An image its tag points at again is never removed. A redeploy asked for while an identical one (same agent, same config, same rebuild flag) is queued joins it; one asked for while it is running joins it only when the running build's commit is what `GIT_REF` names now (git-app `remoteRevision`, `git ls-remote`) or the agent reads no repository (`backend/lib/redeployGate.js`).

**An upgrade never cuts a deploy off silently** (`backend/lib/deploysInFlight.js`). Every deploy runs inside the backend, so recreating it kills a build part-way (2026-10-09: an OpenClaw build died at step 7/18, no image, the guest left "missing: container not found"). `POST /api/system/upgrade` answers 409 naming the agents mid-deploy (rows in `creating`/`redeploying`, plus the `buildProgress` step) unless the body has `force: true`; `GET /api/system/deploys` is what the Upgrade confirm dialog reads to offer *Upgrade anyway* or wait. At start, rows a restart left mid-deploy are not resumed: a guest whose old container still runs goes back to `running`, any other is `failed` with health `interrupted: interrupted by a panel restart — redeploy to finish`, which the health sweep keeps until a container exists. Builds run with `forcerm`, and stopped non-agent containers (an interrupted build's intermediate) are pruned at that start.

**The health sweep never judges a deploy whose build is running** (`sweepInFlight` in `backend/lib/deploysInFlight.js`). A `creating`/`redeploying` row with a live `buildProgress` entry keeps its status and gets health `building: step 10/18` (2026-10-09: a 28-minute OpenClaw build showed FAILED from minute 15). The 15-minute escape hatch counts from the status write or the end of the build, whichever is later, so a deploy that died with no build running is still judged; a failed build is judged at once, and with no container its health is `missing: build failed: <error>`. Deploys wait their turn in `enqueueDeploy`, and `deployQueue` holds each agent's place: a deploy waiting behind another's long build gets health `queued: waiting for 1 deploy ahead`, is never judged, and its 15 minutes start when its turn comes.

**Deploys that build nothing run side by side; builds run alone** (`backend/lib/deployScheduler.js`, 2026-12-12: redeploying the Hermes fleet to v1.0.2 went one guest at a time although only the first rebuilt the shared image). `deployIsLight` calls a deploy light only when its runtime builds from the shared template, the image `<runtime>-agenthotel:latest` is already here and no rebuild was asked for; a compose stack, a Git App (it rebuilds every deploy), a docker-app (it pulls), a missing template image and every MCP deploy count as heavy. Up to `DEPLOY_CONCURRENCY` light deploys run at once (backend env, default 3; 1 is the old single file). A heavy deploy waits for everything ahead and nothing starts beside it or overtakes it, and two deploys of one agent never overlap. Because guests are now routed concurrently, `addCaddyRoute` holds `caddyRouteLock`: each insert re-reads the route list to move the https redirect, and two interleaved could leave it in twice, which Caddy rejects as a duplicate id for the whole config.

**Every deploy is recorded with its full log** (`backend/lib/deployLog.js`). `enqueueDeploy(work, agentId, { kind, trigger, config })` writes a `deployments` row (queued → running → succeeded / failed; a restart marks one cut off `interrupted`) and a log file per deploy under `/data/deploy-logs/<id>.log`. The deploy's work runs in an AsyncLocalStorage context and console output made inside it is copied into its log, so deploy code narrates itself with plain `console.log`; docker build output is attributed by agent id (`noteBuildEvent`), and runtime plugins that run compose call `deployLog.note()`. Secret-looking config values are masked before a line is written, and the viewer is `data-secret`. Logs cap at 5 MB, 30 deploys are kept per agent. The agent page's **Deployments** tab lists them and follows a running one by polling `GET /api/agents/:id/deployments/:deployId/log?offset=`; Redeploy switches to it. Agents read the same over MCP with `get_deploy_log`. A new deploy path must go through `enqueueDeploy` with an agent id, or it is neither queued nor logged.

**The panel's MCP is an operator's desk, and an agent sits at it** (`backend/mcp.js`, `backend/lib/domainCheck.js`, 2026-11-14). An agent was given the endpoint to publish a game for the hotel's guests. It took five deploys and four agent ids to get a guest running, under a name nobody could reach: the name had no DNS record and nothing said so, `PORT` in `config` was ignored while the guest listened on 8080 and the route went to 8000, a failed create left a row that held the domain (the next create answered `UNIQUE constraint failed: agents.domain`), the only way to change a domain or port was delete and create, a build outlived the client's timeout, and none of it was in the event log. What follows from that:
- **A tool answers in sentences an agent can act on.** `argumentProblem` checks every call against the tool's schema before the tool runs: a missing or misspelt argument names itself and lists what the tool takes, instead of surfacing as an internal error three calls down. A new tool gets this from its `inputSchema`; keep `required` honest.
- **`tools/list` is an array** of `{ name, description, inputSchema }`, as the protocol has it. It was an object keyed by name until this change, which no MCP client accepts, so every agent before it had hand-written JSON-RPC. `ping` and any `notifications/*` are answered too.
- **`create_agent` follows `POST /api/agents`**: a template id as `runtime` goes through `getTemplate` and `materializeDeploy`, a compose guest gets its route with `attachComposeRoute`. The port is `port`, else the template's, else `config.PORT`, else the runtime's default, and the answer says which default was used. A guest whose first deploy fails **stays, as `failed`**, with its deploy log; the answer names `update_agent`, `set_agent_env` and `delete_agent`. Deleting it behind the caller's back would take the log with it.
- **`update_agent` changes domain and port in place** (`withDomainChanged`, then `redeployAgent`, so it is queued and logged like any redeploy). A build that fails leaves the guest running and puts the old values back; a failure after the build keeps the new values, since that is what the next redeploy should try. Compose-managed guests are refused: their routes come from the compose file.
- **Names are checked against public DNS, not the server's resolver** (`createDomainCheck`, 1.1.1.1 and 8.8.8.8). The resolver remembers that a name did not exist: a record added a minute earlier resolved everywhere except on the hotel for a quarter of an hour. `check_domain` reports `no-record`, `here`, `proxied`, `elsewhere`, `resolves` or `unknown`; behind Cloudflare the origin is not visible in DNS, so `proxied` is "probably" until the guest is up and `answers` has a status. `hasWildcard` resolves a random label under the parent zone. `create_agent` and `update_agent` only warn on `no-record`; DNS not answering never blocks a deploy.
- **`wait_seconds`** (`settleWithin`, default 60, at most 600) bounds how long a deploying call holds the request. The deploy is never cancelled by it; the answer is `done: false` and the caller reads `get_agent` and `get_deploy_log`. Cloudflare cuts a request at about 100 seconds.
- **What an operator agent did is in the event log**: `agent.create`, `agent.update`, `agent.delete` and `agent.error` say "over MCP".
- **Not built yet**: a key per operator agent with a scope (the endpoint still takes the panel's own token, which is root-equivalent), reading `EXPOSE` from a Git App's Dockerfile, `update_agent` for compose guests, and the uptime probe still asks the server's resolver.

**A Git App can be rolled back to a commit it ran before** (`backend/lib/rollback.js`, `POST /api/agents/:id/rollback {deploymentId}`, the *Roll back* button on a past deploy in the Deployments tab). A Git App deploy records the full sha it was built from (`prepareBuild` returns `commitFull`; deploys before 2026-10-28 kept seven characters and are refused with a reason, since `git fetch` takes a full sha). A rollback is `redeployAgent(id, { ref: sha, kind: 'rollback' })`: one deploy built from that commit, through the same queue and log, while the saved config keeps its `GIT_REF`, so the next redeploy follows the branch again and the Fleet's update marker shows the guest is behind until then.

**Every guest's memory is backed up every night** (`backend/lib/backups.js`, System → Backups, 2026-10-28). At the configured hour (UTC, `backup_hour`, checked every ten minutes, once a day) each guest gets `/data/backups/<name>/<stamp>/`: `agent.json` (the export's manifest, environment and keys included, mode 600) and one `<volume>.tar.gz` per volume, written by a helper container straight into the panel's data volume while every running container that mounts those volumes is paused (`containersUsing`, found by volume, so compose stacks pause too) and unpaused in a `finally`. The newest `backup_keep_local` stay on the host. With an S3 bucket (`backup_s3_*`: any S3 API, path-style; Hetzner Object Storage, R2, Backblaze, MinIO) each backup is put on an **upload queue** (`backup_uploads`, 2026-11-24) instead of being uploaded inside the run: `drainUploads()` uploads one backup at a time alongside the next guest's copy, skips files the bucket already has at the same size (so an upload a restart cut off carries on), tries a failed one again up to four times, records each outcome in `backup_uploaded`, and logs one `backup.upload` event per night once nothing of it is left waiting. The bucket keeps `backup_keep_remote`; a backup still waiting is never pruned from the host. The queue does not block an upgrade; only the local copies do. The secret (`backup_s3_secret_key`) is never returned by `/api/settings` or `/api/backups`; the card sees its last four. A guest mid-deploy is skipped that night; an upgrade asked for while a backup runs answers 409 (it would recreate the process that unpauses guests), and at start `thawPausedGuests()` unpauses any container mounting an `agenthotel-` volume that a cut-off backup left paused; a failed guest or upload is in the event log and the notification. **Restore** (`POST /api/agents/:id/restore {stamp}`) backs the guest up as it is first, stops it, replaces each volume's contents from the backup, and starts it (`startAgentRuntime`); a backup of an earlier guest with the same name is refused (import it instead). Backups of deleted guests stay on the host and are listed.

**Every copy of a volume is checked against its source** (`backend/lib/volumeCensus.js`, 2026-10-29). Moving "magnus" reported "3 volume(s) restored" while its 1.1 GB `/opt/data` arrived as one cache file (the TTY bug in `lib/volumeTar.js`), because nothing compared what left with what arrived. A census is a volume's file count, byte total (hard links once) and symlink count (sockets, fifos and directories are not counted: tar skips sockets, which a live Hermes home has), taken in a helper container with busybox `find`/`stat`/`awk`, and of an archive from its own `tar tv` listing. An **export** tars every volume and checks each archive against its volume *before* the zip starts streaming (so a mismatch is an error response, not a truncated download) and ships `volumes/census.json`; an **import** checks each unpacked volume against it and rolls the whole import back on a mismatch (an export from an older hotel has no census and is unpacked unchecked, said in the log). A **backup** takes the census while the guest is still paused, checks the `.tar.gz`, and records `census` and `verifiedAt` in `agent.json` (the Backups card shows *verified*); a **restore** checks each volume after unpacking and does not start the guest on a mismatch. A copy that does not match is never reported as done.

**An agent can move to another hotel** (`backend/lib/transfers.js`), which is AgentHotel's answer to lock-in: its memory is the harness's own files, and they go with it. Hotel A issues a one-time transfer URL (`POST /api/agents/:id/transfer`, or Export → *Move to another hotel*, or MCP `create_transfer`): valid one hour, spent by its first pull, only a hash stored. Hotel B fetches it server to server (`POST /api/agents/import-from`, Import Agent → *From another hotel*, or MCP `import_from_hotel` + `get_import_status`), in the background, so an agent's gigabytes never pass through a browser or Cloudflare's 100 MB upload limit. `GET /api/transfer/:token` is the only unauthenticated agent route — the ticket is the credential, throttled per address. With data, the pull stops the agent on A at that moment (`stopOnPull`, default), so it never runs in two hotels; it stays on A, stopped, until deleted. Export and the pull share `writeAgentExport`; upload and pull share `importAgentZip`, which arrives stopped and rolls back fully on failure.

**A Git App build never reads its checkout's `.git`** (`backend/lib/buildContext.js`). The panel packs the build context itself (tar-fs), so a repository's `.dockerignore` only applies after every file was already read. After a fetch, git may start `gc --auto` detached and prune loose objects while the context is being packed: agent-take's deployment 54 failed with `ENOENT … lstat '.git/objects/be/…'` and an identical retry a minute later succeeded (2026-10-27). `prepareBuild` now returns `exclude: [<checkout>/.git]` (the commit reaches the image as the `GIT_SHA` build arg), and every git command in a checkout, Git App's and `lib/gitCheckout.js`'s, runs with `NO_DETACHED_GC` (`-c gc.autoDetach=false -c maintenance.autoDetach=false`), so the cleanup still runs, but inside the git call and before the build starts.

**Build cache lives in untagged images.** With Docker's containerd image store (Docker 29), the classic builder the panel uses (`docker.buildImage`, "Step n/m") caches each step as an untagged intermediate image, and `--cache-from` fails on that store. The daily cleanup therefore prunes only untagged images older than a week (`pruneImages({ filters: { until: ['168h'] } })`); replaced agent images are still removed at once by `replacedImages`. Do not run `docker image prune` by hand after a deploy, or the next rebuild starts from scratch.

**Template images are only built once** — deploy reuses `<runtime>-agenthotel:latest` if it exists. After changing a template Dockerfile (e.g. the openclaw entrypoint that generates `openclaw.json` from `<SLUG>_API_KEY` / `<SLUG>_BASE_URL` / `<SLUG>_MODELS` env triplets), remove the image (`docker rmi <runtime>-agenthotel:latest`) and redeploy the agent to rebuild.

**The Fleet and the sidebar mark agents that could be updated** (`backend/lib/agentUpdates.js`, `GET /api/agents/updates`, `frontend/src/components/UpdateDot.jsx`): a quiet dot beside the name, the details in its tooltip. A Git App compares the commit of its last succeeded deploy with what its ref names now (`remoteRevision`, `git ls-remote`); a template runtime (Hermes, OpenClaw) is behind when the panel holds a newer image of it (redeploy) or upstream published a newer base (rebuild — needs the base image pulled locally to tell). docker-app and compose show nothing: no reliable "latest" to compare. Cached 15 minutes on the server, invalidated whenever a deploy finishes; the browser looks again every five, and at once when a card's deploy settles. Each Fleet card has a Redeploy button (blue when its agent is marked, a rebuild when the marker says so), so an update is one click instead of a visit to the agent's page; the request lasts as long as the deploy, so the card shows the build and a toast reports the end.

**An uptime alert is an outage, not a blip** (`backend/lib/uptimeAlerts.js`, 2026-10-28). Every running guest's domain is probed once a minute; a guest is *down* after three failed probes in a row and *back up* on the first good one, a guest waiting in `deployQueue` does not count its failures, and when three or more guests change state in the same sweep the notification is one message naming them (the host or its network, not the guests). Before this, the first failed probe sent "down" and the next minute "back up": a redeploy's seconds of 502 reached the operator's phone, and the full disk of 2026-10-20 sent one message per guest. Every change still goes into the event log per guest.

## Template Library

`GET /api/templates` and `/api/templates/:id` (plus the `list_templates` / `get_template` MCP tools) are served by `backend/lib/templates.js`.

The **runtime plugins drive the list** — a runtime without a `meta.yaml` still appears, using the plugin's own name and description. `templates/<id>/meta.yaml` only adds presentation: `name`, `category`, `icon`, `color`, `description`, `instructions`, `benefits`, `features`, `links`, `changeLog`, `tags`. The `icon` is a name resolved to a Lucide component in `frontend/src/lib/templateIcons.js`, so adding a template needs no frontend change.

**`plugin.configFields` is the single source of truth for configuration.** meta.yaml files used to carry a parallel `schema:` block that had already diverged from the real field names (`hermesModel` vs `HERMES_MODEL`); those blocks are gone. If the schema-driven deploy form on the backlog gets built, generate it from `configFields` — they are already typed (`text`/`password`/`number`/`textarea`, with `required`, `default`, `placeholder`). Never reintroduce a second config definition.

**The library takes agents and the tools agents use, nothing else** (Magnus, 2026-10-27: "a hotel for agents — their luggage of tools is welcome too, but only if an agent can use them"). A template with a `deploy:` block that is not an agent itself carries `agentUse:` — how an agent reaches it (MCP address, where its key comes from) — shown as *How agents use it* on the template page; `templates.test.js` fails on one without it. CONTRIBUTING.md (*What belongs in the library*) and the template-request issue form say the same to contributors.

A docker-app template has the same tools as a git-app one: `envFile` with `${DOMAIN}` and generated `secrets:`, a `healthcheck`, and `volumes:` — named volumes only (`n8n:/home/node/.n8n` becomes `agenthotel-<id>-n8n`); a host path is dropped, since a template is installed by people who never read it.

Parsed meta.yaml is cached per file and invalidated on mtime, so editing a template on the host shows up without restarting the backend. A malformed meta.yaml logs `[Templates] Failed to parse …` and falls back to plugin metadata — one broken file never takes the library down.

## Hermes idle CPU: the template slows two polls

`templates/hermes/Dockerfile` edits two lines of Nous's code at build time: the gateway's change watcher (`tui_gateway/change_watcher.py`, the loop's `time.sleep(0.5)`) and the Bot Desktop lease watcher (`tui_gateway/methods_display_watch.py`, `_LEASE_POLL_S = 0.5`) poll every `HERMES_IDLE_POLL_S` (build arg, default 2.0) instead of every 0.5 s. Both run for the gateway's whole life once a client has connected (Hermes's own dashboard always is), and on Hermes v1.0.2 they were 35–60 % of an idle guest's 7–11 % of a core (2026-12-13); on magnuso the change took idle from 6.5 % to 4.9 %. The cost is that a change shows up to 2 s later in an open Webapp. Each edit is made only when its line is found exactly once, so after an upstream rename the build log says "left as shipped" and Hermes runs unmodified: check that line after a Hermes upgrade.

## The Hermes screen (Bot Desktop)

`HERMES_SCREEN` (`on`, `off`) in `plugins/hermes.js`, 2026-12-10, for Hermes 1.0. Since 2026-12-19 `buildConfig` gives every new Hermes guest `on`, as it gives `HERMES_WEBAPP` `true`, and the field's default is `on`; `screenOn` still reads a missing value as off, so a guest created before that changes only when someone sets it. The desktop packages are deliberately not in `templates/hermes/Dockerfile`: a guest with the screen off then has none, so off really is off, and no other guest's image changes. With it on, `deployAgent` runs `plugin.screenInstallCommand()` as root through `docker exec` before the config patch. The command installs the apt packages when `dpkg -s` finds any of them missing, which happens at every recreate and after a package is added to `SCREEN_PACKAGES`, and installs `cua-driver` as the hermes user when `hermes computer-use status` says it is missing; it lands on the volume. It runs with a 10-minute timeout. A failure logs `agent.warning` and the deploy goes on. `generateDesktopBlock` writes `bot_desktop: {auto_start: true, idle_stop_minutes: 15}` for on, `{auto_start: false}` for an explicit off, and nothing when unset (`buildPatchScript`'s sixth argument replaces the `bot_desktop:` section). The in-app Install button cannot work here: the hermes user has no sudo. The list adds three packages Hermes's own hint lacks: `breeze-icon-theme` with `librsvg2-common`, its SVG loader (blank dock icons made computer_use open the Terminal instead of the Browser) and `fonts-noto-color-emoji`. Hermes's launcher picks the icon theme only when it first writes `xsettings.xml` under `/opt/data/bot-desktop`, so a desktop that started before Breeze was there keeps `Adwaita` until that line is changed to `breeze-dark` (or the file is removed) while the desktop is stopped.

## The Reception

`backend/lib/reception.js` (2026-11-12). A guest used to learn about the hotel's other guests one hand-edit at a time: an address, a token and an MCP entry per place, per agent. Wiring one agent to Lobby took an evening, because a guest cannot reach a hotel hostname on the server's own address, the tool list is read once at gateway start, and the token ended up in a file the agent reads. The reception is one MCP server every guest is given at check-in. It knows which guests are places and holds their tokens.

- **A listener of its own, and the only one on the guest network.** `listenReception()` in `server.js` opens `0.0.0.0:RECEPTION_PORT` (8090) with a plain `http.createServer(reception.handle)`. It is not the Express app: `POST /reception` and `GET /healthz` exist, every other path is a 404, and `/api` and `/mcp` are not behind it. A guest reaches it at `http://agenthotel-backend:8090/reception` (`RECEPTION_URL` overrides the address written into guests). The backend publishes no ports and Caddy forwards only `/api/*` and `/mcp`, so it is not reachable from outside the host. This is new surface on a root-equivalent process, so keep it this small: it reads the agents table and calls places, and has no way to deploy, change or read a guest.
- **A room key per guest.** Table `reception_keys`, created the first time a guest is deployed with the reception on, deleted with the guest. The key says who is asking. It opens the reception and nothing else: it is not a panel token and not any place's token. It is stored as it is, because the panel has to write it into the guest's config again at every redeploy.
- **Three tools that never change**: `hotel_guide`, `place_tools(place, tool?)`, `use_place(place, tool, arguments)`. Hermes reads a server's tool list once per gateway start, so a list that grew when a place checked in would be stale in every running guest. With fixed tools a new place is there at the next `hotel_guide`. Do not turn places into tools of their own.
- **A template declares that it is a place** with `place:` in its `meta.yaml`: `mcp` (a path, default `/mcp`), `auth` (`bearer`, `header` or `none`), `tokenEnv` (the *name* of the config key holding the token) and `header` (with `auth: header`). `normalizePlace` in `lib/templates.js` refuses a URL: the reception calls a place where the panel routes that guest (`plugin.routeTarget` for compose guests, otherwise `agenthotel-<id>` and its port) and nowhere else, so a template cannot aim the hotel's token at another address. A running guest whose template has `place:` and whose token is set is a place; its id is the guest's name.
- **What a guest sees and what it never sees.** The guide gives the place's name, kind, the template's description and its public address for people. `place_tools` gives the place's own `initialize` instructions and tool list, read live. The token, the internal address and other guests that are not places are never in a reply (`reception.test.js` checks every reply of a whole session). A failed call comes back with the tool's schema so the next attempt can be right.
- **The place is told who is calling** in `X-Hotel-Guest`. It is a name for the place's own logs, not authentication: every guest uses the place with the same token, so today every guest can do there whatever the token allows.
- **Activity**: one `reception.use` event per guest and place per minute (count, tools, failures, average time). Arguments are never logged; they are the guest's content.
- **Hermes gets it as the MCP server `hotel`.** `receptionEntryFor` in `server.js` builds one entry with `plugin.generateMcpEntry`, and `lib/hermesConfigPatch.js` puts it into whatever `mcp_servers:` block the guest has, replacing only the entry of that name. The panel's own MCP block is still replaced whole, but only when the panel has `MCP_SERVERS` for the guest; servers an operator added inside Hermes stay. The name `hotel` is reserved: with the reception on, an entry of that name is the reception's. With it off (Settings → Reception, `reception_enabled`), the next redeploy takes the entry out, and only if it points at the reception.
- **House rules** (2026-12-06): the setting `house_rules` (Settings → Reception, at most `HOUSE_RULES_MAX` = 8000 characters, checked by `houseRulesProblem`) is handed to every guest at the top of `hotel_guide` as `house_rules: { updated, rules, note }`. The text is read through `deps.houseRules()` at each call and never cached. `house_rules_updated` is stamped by `PUT /api/settings` when the trimmed text changes, and a value a client sends for it is dropped; each change is logged as a `settings.house_rules` event. The tool list does not change: the rules are part of a tool's answer, so a Hermes gateway that read its tools before they existed still gets them. Hermes ignores `initialize` instructions, so `deployAgent` appends `SOUL_POINTER` to the operator's `HERMES_SOUL` (`soulWithHouseRules`) when the guest gets the reception entry and rules exist. The pointer goes inside the same agenthotel markers in SOUL.md. Why: replacing Pages with Shipholm (2026-12-03) meant rewriting the old rule by hand in each guest's SOUL, USER.md, memory and about a dozen skills.
- **Not built yet**: a per-guest choice of places; places that keep one key per agent (Pages, Reports, SkillHub), which need the reception to hold a key per guest and place; Take, whose calls outlast one request; and runtimes other than Hermes. A runtime joins by implementing `generateMcpEntry` or its own equivalent and being added to `deployAgent`. An existing guest gets `hotel` at its next redeploy, never behind its back.

## Chat (ACP)

The Chat page (top bar → Chat, `frontend/src/components/Chat.jsx`) talks to
agents over the Agent Client Protocol (https://agentclientprotocol.com) — one,
two or four panes, and "Send to all" asks every open agent the same thing.
A runtime opts in with `acp: { command, cwd }` in its plugin (hermes:
`hermes acp`, openclaw: `openclaw acp`, run as `terminalUser`); `/api/runtimes`
reports it, and agents without it are not offered.

Each pane is a WebSocket to `/api/agents/:id/acp`, which starts the ACP command
in the agent's container with `docker exec` (no TTY) and moves JSON-RPC lines
both ways (`backend/lib/acpBridge.js`). Messages that arrive before the process
is up are queued — the browser sends `initialize` the moment the socket opens.
The protocol itself lives in the browser (`frontend/src/lib/acpClient.js`):
initialize, session/new (authenticating with the agent's configured method if
it asks), session/prompt, session/cancel, permission requests as buttons. The
client offers no filesystem or terminal of its own; the agent works with its
own tools in its own container. Every pane is a process (`hermes acp` is a full
Hermes, 200-300 MB), so sessions are capped at 4 per agent and 8 in total, and
none starts while the host has under 400 MB available.

A chat survives a reload, a visit to another page or a network blip. A closed
socket *detaches* the session: the process keeps running for 2 minutes (longer
while a turn is in progress, 15 at most), and a pane that reconnects with the
session's key (`?resume=`, from the bridge's `{"panel":{"type":"session"}}`
message) gets the same process back; a reply that finished meanwhile is
reported with `turn_done`. Past that the pane restores the conversation in a
new process with ACP `session/load` — each pane remembers `{agentId,
sessionId, bridgeKey}` in localStorage `chat.sessions`. Cloudflare closes a WebSocket idle for 100 s, so the
backend pings every 25 s and the browser sends `{"panel":"ping"}` every 30 s
(dropped, not counted as activity); a pane whose socket drops anyway
reconnects by itself, up to three times. An attached session
idle for 30 minutes with no turn running is ended (`idle`), and the pane picks
up where it left off when you next write. New chat and closing the pane send
`{"panel":"end"}`, which ends the process at once: stdin closes, then SIGTERM by
host pid after 3 s.

## Persistent Web Terminal

The Console tab's shell runs inside a tmux session (`tmux new -A -s agenthotel`),
so it lives in the container rather than on the WebSocket. Closing the tab,
navigating away, reloading or a network blip no longer kills the shell or
whatever is running in it — reconnecting reattaches to the same prompt with its
scrollback intact. A redeploy still ends it, since the container is replaced.

tmux is configured to be invisible rather than to expose itself:

- `status off` — no tmux chrome; it reads as a plain shell
- `prefix None` — **do not change this.** The default prefix is Ctrl-B, which is
  readline's cursor-left; stealing it breaks line editing in every shell session
- `mouse on` — tmux's alternate screen disables xterm.js scrollback, so the
  wheel has to scroll tmux's own history instead
- `history-limit 10000` — bounded, so a long-lived session cannot grow without
  limit in container memory

The config is written to `/tmp/.agenthotel-tmux.conf` at connect time rather
than baked into the images, so it also applies to any docker-app image that
happens to ship tmux. When tmux is absent — the normal case for arbitrary
docker-app bases — the handler falls back to the previous `bash -i` / `sh -i`
behaviour, so nothing regresses. `tmux` is installed in the hermes, openclaw and
odysseus templates.

Consequence worth knowing: a forgotten session keeps running. That is the point,
but a runaway command will keep consuming the agent's CPU allowance with nobody
attached; the resource caps bound it and the health check surfaces the fallout.

## NetBird

The hotel can join a NetBird mesh (`backend/lib/netbird.js`, System → NetBird): the European alternative to the Cloudflare Tunnel, and a private network. The panel runs `netbirdio/netbird` as `agenthotel-netbird`, like `cloudflared`, but with `NetworkMode: host` (NET_ADMIN, SYS_ADMIN, SYS_RESOURCE, `/dev/net/tun`), so the hotel's mesh address is the host and NetBird reverse-proxy services point at this peer, port 80 — one origin, Caddy routes on Host. Identity lives in the `agenthotel-netbird` volume (`/var/lib/netbird`); a new key or management URL starts a fresh peer. NetBird Cloud is the default (`https://api.netbird.io:443`, no `NB_MANAGEMENT_URL`); self-hosted sets it. Settings: `netbird_setup_key` (secret, shown as its last four), `netbird_management_url`, `netbird_hostname`. The mesh range `100.64.0.0/10` is in Caddy's `trusted_proxies` (`docker/caddy.json`, and patched in at start), and while NetBird is configured `rateLimit.setMeshTrusted(true)` makes the throttle take the hop before a mesh-range proxy in `X-Forwarded-For`. A NetBird reverse-proxy service needs **Pass Host Header** on (Advanced Settings), or Caddy gets the peer's address as Host and 308s to `https://100.x…`; the panel answers on extra names through `panel_domain_aliases` (Domains → *Also answers on*), which `panelHostnames()` adds to the panel route's host match. Verified on panel.example.com 2026-10-14: NetBird's proxy sends `X-Forwarded-For: <visitor>` and `X-Forwarded-Proto: https`.

**Guests are published automatically** (`backend/lib/netbirdPublish.js`, the *Publish every guest* part of the NetBird card) — only while NetBird is configured, publishing is on (`netbird_publish`) and a NetBird API token is stored (`netbird_api_token`, tried before it is saved). For each guest domain the panel keeps one reverse-proxy service: this peer (found by `GET /api/peers?ip=`), port 80, `pass_host_header: true`. A guest under a custom domain validated in NetBird keeps its own name; any other gets `<domain-with-dashes>.<free domain>` (`reel-example-com.eu1.netbird.services`), which `agentAliases()` adds to its Caddy route. Wildcards are not published. The ids of the services the panel created are in `netbird_published`; **only those are ever updated or deleted** — a hand-made service (the panel's own) is never touched, even when it claims a guest's name, and that guest is reported instead. `plan()` is pure and tested. The minute loop calls NetBird only when the set of guest domains changed or ten minutes passed. Switching off, or *Leave and forget*, deletes the panel's services. `GET /api/settings` no longer returns the tunnel token or the NetBird credentials.

## Install Script

`install.sh` installs Docker via the official apt repository (not `curl | sh`). It performs pre-flight checks (root, ports 80/443 free, not in container). **No parameters required** - just run as root.

## Authentication & Setup Flow

The panel uses a web-based setup flow:

1. **First visit via IP** - User accesses `http://server-ip/?setup=<code>`, the link `install.sh` prints
2. **Setup page** - Creates admin account (email + password, min 8 chars) **and requires the one-time setup code** generated at first boot (`agenthotel setup-code` shows it). Without it, the first stranger to reach a fresh panel on port 80 became admin — root on the host. The code is deleted once the admin exists
3. **Login** - Subsequent visits require authentication
4. **Token-based auth** - JWT-like tokens stored in localStorage, sent via `Authorization: Bearer <token>` header or `?token=` query param for WebSocket

Backend stores in SQLite `settings` table:
- `admin_email`, `admin_password_hash`, `admin_password_salt`, `auth_token`

Endpoints:
- `GET /api/setup` - Returns `{configured, codeRequired}`
- `POST /api/setup` - Creates admin account given `setupCode`, returns token; throttled
- `POST /api/login` - Validates credentials, returns token
- All `/api/agents/*` routes require auth via `requireAuth` middleware

## Local Development

There is a test suite (`backend/test/*.test.js`, `node:test`) and GitHub Actions runs it on every push (`.github/workflows/test.yml`). Run it before committing — no host Node needed:
```bash
docker run --rm -v $PWD:/src:ro node:22-alpine sh -c "apk add -q python3 make g++ >/dev/null; cp -r /src /w && cd /w/backend && npm ci --silent && npm test"
```
To test changes in the running panel:
```bash
# Rebuild and restart containers. GIT_COMMIT is a build arg baked into the
# backend image (ARG -> ENV in backend/Dockerfile) and is what
# /api/system/version and /api/system/check-update report — always pass it, or
# the panel reports its version as "unknown".
docker compose build --build-arg GIT_COMMIT=$(git rev-parse --short HEAD)
docker compose up -d

# Check logs
docker compose logs -f backend
docker compose logs -f caddy
```

The backend does not listen on the Docker network. In compose (`BACKEND_SOCKET` set) it answers on a Unix socket, `/run/agenthotel/backend.sock`, in the `agenthotel-run` volume that only Caddy and the backend mount, and on `127.0.0.1:8080` inside its own container for the upgrade's readiness check. Guests share the network with Caddy and must never reach the API except through Caddy — do not put the API on a network listener, and do not add an `/api` proxy to the frontend's nginx. The one listener that is on the network is the reception's (below), which is not the Express app and serves two paths. Without `BACKEND_SOCKET` (development) it listens on `0.0.0.0:8080` as before.

## Panel layout

The chrome follows OpenRouter's split (`frontend/src/App.jsx`). The **sidebar**
runs the full height with the brand on top, level with the bar; the **top bar**
starts where it ends, and
holds what you work with — Chat, Templates, Connect (wiring your own AI
agents to the hotel over MCP), Docs — and, on the right, *New
agent* (Agent / From a template / Compose), the light/dark/system switch and
the account menu. The **sidebar**
holds what you look after: *Dashboard* (`/`, the numbers: `Home.jsx`) and *Agents & apps* (`/agents`, every guest, grouped as agents, tools and apps: `Agents.jsx`; each guest named by its template — *Take*, *Reports*, *Hermes Agent* — from the `template` column, `lib/agentTemplate.js`), then *Needs attention*: only the guests that need something, worst first, each with why, ten at most (`backend/lib/attention.js`, `frontend/src/lib/attention.js`; threads near the cap and cron jobs that keep failing come from `collectGuestStrain` in `server.js`, `lib/pidsUsage.js` and `lib/cronHealth.js`, read every five minutes, threads on the host via nsenter since the panel has its own cgroup namespace; 2026-11-24 — the full list of guests had grown past what a sidebar can show with the broken one findable in it), then Infrastructure (Providers,
Domains, Certificates, Console, System, Settings), and in its footer the host
IP (one click copies it, for a DNS A record) above the version. A new page goes
in one of those two places, not both.

The account menu is only **you**: Profile (e-mail, password, and on it how
long your sign-in lasts) and Log out (2026-10-27; Settings and the host IP
used to be there too). **Settings**, in the sidebar, is the hotel's own: the
API rate limit and where its alerts go. A setting about one part of the
installation lives on that part's page as a `SettingCard`
(`frontend/src/components/SettingCard.jsx`, saving only its own keys): the
panel domain on Domains, the certificate e-mail on Certificates, the Docker
network and backup/migration (`InstanceBackup.jsx`) on System, the sign-in
timeout on Profile. The theme is
`frontend/src/lib/theme.js`, applied in `main.jsx` before the first render so
the login page follows it too; `system` tracks `prefers-color-scheme` live.

## Secrets on screen

Any element that can show a secret — a key, token, password, a credentials
value, MCP server headers, a compose .env, logs, the terminal — carries a
`data-secret` attribute. It does nothing in the panel; it is what a screen
recording blurs: Take's (AgentTake, formerly reel-studio) `start_session(mask=["[data-secret]",
"input[type=password]"])` keeps every marked element unreadable from the first
frame. A new component that renders a secret must add it, or a demo video of
that page shows the secret.
