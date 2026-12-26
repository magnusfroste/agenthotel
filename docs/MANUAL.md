# AgentHotel Manual

Hands-on documentation for running AgentHotel day to day. For architecture and build conventions, see [AGENTS.md](../AGENTS.md).

## Providers & Models

Providers are configured once in the panel (**Providers** page) and shared by all agents. There are two kinds:

- **Built-in** — OpenAI, OpenRouter, Anthropic, Gemini, DeepSeek, Groq, xAI, Mistral, Z.ai. Pick one and paste the key; the address is fixed and the model list is fetched from the provider when you save (**Refresh models** asks again later). The name is the prefix agents write: `openai/gpt-5.6-luna`.
- **Your own endpoint** — a vLLM, Ollama, llama.cpp or any OpenAI-compatible server. Give it a name of your choosing (`dgxspark`), its base URL and a key; the panel probes what it serves, flags models too small for a runtime, and shows the exact `dgxspark/model` an agent writes.

Use **Test** on either to verify a model actually responds.

### A gateway in the hotel: a key per agent

With an ordinary provider every agent holds the same key. If [Sluss-lite](https://github.com/magnusfroste/sluss-eu/blob/main/docs/07-operations/sluss-lite.md) runs as a guest (`SLUSS_EDITION=lite`), the Providers page offers it as a provider: press **Use as provider**, and nothing has to be typed in. From then on:

- each agent gets a key of its own at its next redeploy, made out to its name, so the gateway's Usage page shows who used what;
- the real provider keys stay in the gateway, and one agent can be turned off on its Keys page without touching the others. A redeploy does not undo that. To give the agent a new key, remove `<GATEWAY>_API_KEY` from its Environment tab, save, and redeploy it;
- deleting an agent revokes its key.

Only agents get a key. A generic app does when it opts in with `INJECT_PROVIDER_ENV=true`. If the gateway does not answer, the deploy goes on without a key and the event log says so; redeploy the agent when the gateway is back.

Put the real providers' keys on the gateway guest's own Environment tab. A key under Providers is copied to every agent.

### How providers reach agents

On agent creation — and again on every redeploy — AgentHotel injects provider credentials as environment variables. Injection only fills *missing* keys, so manual edits on an agent's Environment tab are never overwritten.

Two tiers of env vars are injected per provider:

1. **Slug vars** — every provider gets its own variables derived from its name:
   a provider named `Hetzner` becomes `HETZNER_API_KEY`, `HETZNER_BASE_URL` and `HETZNER_MODELS` (comma-separated). Rename a provider and the variable names change accordingly on the next redeploy.
2. **Canonical slots** — well-known providers (OpenAI, OpenRouter, Anthropic, Gemini, DeepSeek, Groq, xAI, Mistral) additionally fill their conventional variables (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, …), which many agent frameworks read natively. A custom OpenAI-compatible provider only claims the `OPENAI_*` slots if no real OpenAI provider exists.

If no model is configured, agents default to `openai/gpt-5.3` (OpenClaw) / `openai/gpt-5.6-luna` (Hermes) when an OpenAI key is present, falling back to the OpenRouter equivalents.

### Per-runtime provider support

| Runtime | What you get |
| --- | --- |
| **OpenClaw** | Every configured provider becomes a **selectable provider in the model picker**, with its model list from the panel. Set the primary model via `OPENCLAW_MODEL_PRIMARY` (`provider/model`, e.g. `hertzner/Kimi-K2.7-Code`) and optional `OPENCLAW_MODEL_FALLBACKS`. |
| **Hermes** | All canonical provider keys are injected, and Hermes reads them at runtime — switch between them with `/model` in the console. A private endpoint is written into `custom_providers` in config.yaml and appears there under its own name too, alongside the hosted ones, so it does not displace them. See [Private models](#private-models). |
| **Odysseus** | One provider at a time (an Odysseus limitation): `OPENAI_API_KEY` + `LLM_HOST`. |
| **Docker App / Git App / Compose** | Provider credentials are **not** injected by default: these runtimes host arbitrary images, and a tool checked in from a repository has no business holding your whole provider wallet. Set `INJECT_PROVIDER_ENV=true` on the guest to opt in — then most OpenAI-compatible apps read `OPENAI_API_KEY` / `OPENAI_BASE_URL`, which you can point at any provider. |

### Using a custom provider (example: Hetzner)

1. Add the provider in the panel: base URL `https://inference.hetzner.com/api/v1`, your API key, fetch the model list.
2. Redeploy the agent (or create a new one) — `HERTZNER_API_KEY`, `HERTZNER_BASE_URL`, `HERTZNER_MODELS` are injected.
3. **OpenClaw**: pick a Hetzner model in the UI, or set `OPENCLAW_MODEL_PRIMARY=hertzner/<model>` on the Environment tab and redeploy.
4. **Hermes**: nothing to do by hand — pick `hertzner/<model>` as **Default model for new agents** on the Providers page, or set `HERMES_MODEL=hertzner/<model>` on the Environment tab, and the endpoint is written into `custom_providers` for you.
5. **Odysseus / generic apps**: point the agent at Hetzner with `OPENAI_API_KEY=<hetzner key>` and `OPENAI_BASE_URL=https://inference.hetzner.com/api/v1` on the Environment tab, then choose a model.

### Notes

- API keys are visible in the panel (agent → Credentials/Environment) — treat panel access as root-equivalent.
- Template images are built once per runtime; after upgrading AgentHotel, remove `openclaw-agenthotel:latest` and redeploy to pick up entrypoint changes.
- Model ids may contain slashes and may repeat the provider's name (`unsloth/Qwen3.8-...` on a provider called `unsloth`). Write the id exactly as the provider's model list reports it; the panel resolves the prefix against that list rather than guessing.

## Private models

Running the whole fleet against inference you host yourself is the point of this
panel, and it takes one setting.

### Adding the endpoint

Under **Providers**, add your endpoint with its base URL (usually ending in
`/v1`) and an API key — set one even if the server ignores it, since several
clients refuse to send a request without it. Then use **Fetch models**: the
panel asks the server directly and lists each model with the context window it
reports.

Read that list before going further. It is where a mismatch shows up while it is
still cheap.

### Making it the fleet default

On the Providers page, pick the model under **Default model for new agents** —
for example `dgxspark/glm-5.3-flash`. Every agent deployed with its model field
left empty then gets exactly that, and each runtime is configured for it
automatically. If its provider is later removed, new agents fall back to an
automatic choice and the event log says so.

(The older `default_provider` setting still works through the settings API: it
picks the provider, and the panel then chooses that provider's first model that
passes its checks. The model setting wins when both are set.)

Either way:

- **Hermes** gets a `custom_providers` entry in its `config.yaml`, keyed to the
  env var the panel injects. The endpoint appears under its own name in `/model`
  alongside `openai-api` and `OpenRouter`, so you can switch between them live.
- **OpenClaw** gets every configured provider written into `openclaw.json`, each
  with its own base URL and model list.
- **Odysseus** manages endpoints in its own admin UI; the panel injects the key
  but does not configure the endpoint for it.

If the named default cannot serve a model, the panel uses another provider and
records a `provider.fallback` event. That is deliberate: an operator who points
the fleet at their own hardware does it so the traffic stays there, and silently
routing it to a hosted API is the one failure they must not discover afterwards.

### Context windows

Hermes refuses any model whose context window is under 64,000 tokens — its own
system prompt with tools and skills is around 23,000, and the floor is its rule,
not a consequence of prompt size. OpenClaw's prompt is comparable.

Local servers frequently default to a much smaller window. A model loaded at
8,192 fails both runtimes, in different and confusing ways: hermes refuses to
start, while openclaw retries into a streaming response whose HTTP status is 200
with the error inside the body.

So load the model with **at least 64K context** on your server. The panel checks
this for you where it can — a runtime declaring `minContextTokens` will decline a
model that reports less, rather than selecting one that cannot run. Models that
report no window at all are still tried, because a llama.cpp-style server reports
nothing while a model is loading and excluding on ignorance would lock out an
endpoint for being mid-restart.

### When a model is loaded on demand

Some servers unload an idle model and answer later requests with
`No model loaded`. Enable the server's model auto-switch, or keep the model
pinned, or the panel will pass over that provider through no fault of its own.

## Putting agents to work

Creating an agent is checking a guest in. The point is handing it a job — from
the UI, or over MCP with `ask_agent` so an external AI can dispatch work without
touching the panel by hand.

### Give it its secrets first, in the config

Anything the agent needs to authenticate with — an API token for a tool, a
service password — belongs on the agent's **Environment** tab (or, over MCP,
`set_agent_env`), not in the task message.

Env vars are re-injected on every redeploy and survive restarts. A token handed
over in a chat message lives only as long as that conversation: the agent will
use it happily, then lose it the next time it restarts and fail with an
authentication error that looks like a broken tool. Two agents given the same
job differed in exactly this way — the one with the token in its config kept
working, the one told the token in a message did not.

`set_agent_env` applies the values by redeploying the agent, which replaces its
container — volume data persists, but anything running inside it stops. Set the
variables before dispatching work, not during it. Pass `apply: false` to store
them for the next redeploy without disturbing a running agent, and `null` as a
value to remove one. It reports variable names only, never their values, so a
secret never lands in the calling agent's transcript.

### Dispatching

`ask_agent` runs synchronously by default and returns the agent's reply. For
work that outlives a request, set `background: true`: the call returns
immediately and the agent keeps going on its own.

A background agent is not fire-and-forget. You can look in while it works:

| Want to see | Use |
| --- | --- |
| What the container printed | `get_agent_logs` |
| Files it has written, exit codes, its own state | `exec_in_agent` |
| Whether it is healthy, and what the host thinks | `health_check`, `get_agent_stats`, `get_events` |

Because the same MCP endpoint exposes both the agent and the observability
tools, a supervising agent can cross-check the two: correlate what an agent
claims it did against what the host actually recorded — restarts, memory
pressure, events — and draw its own conclusion about whether the work is really
progressing or the room is on fire.

### Correcting an agent mid-run

Send another `ask_agent`. It arrives as a new message in the same conversation,
so the agent keeps its context and applies the correction. This is the normal
way to unblock one that has gone down a wrong path — diagnose with
`exec_in_agent`, then tell it what you found.

### Hosting the tools yourself

An agent with no tools cannot do much, and the tools it calls are usually
ordinary web services. The **Git App** runtime checks one in from its
repository: AgentHotel clones the repo, builds the Dockerfile and runs the
result as a guest with a domain, TLS, resource caps and persistent volumes —
the same room any agent gets.

This exists because a great many useful apps ship a Dockerfile and no
published image. Docker App can only run an image that already exists; Git App
builds one.

| Field | Meaning |
| --- | --- |
| `GIT_REPO` | Repository URL (`https://…` or `git@…`) |
| `GIT_REF` | Branch, tag or commit sha — defaults to `main` |
| `GIT_SUBDIR` | Build context, when the Dockerfile is not at the repository root |
| `PORT` | The port the container listens on |

Redeploying is how you pick up new commits: each redeploy fetches the ref again
and rebuilds, with Docker's layer cache making it cheap when nothing changed.
`VOLUME` lines in the Dockerfile become named volumes automatically, so data
survives the rebuild. The image is tagged per agent, so two Git App guests
built from different repositories never collide.

Once the tool is running, `set_agent_env` is what connects the two: give the
agents its URL and token, and the hotel is not just housing them but equipping
them.

Building an arbitrary repository means running its build on the host. That is
worth stating plainly, though it does not lower the existing bar — the panel
already holds the Docker socket and is root-equivalent, so panel access is the
security boundary either way.

### The reception: what every guest knows from check-in

Some guests are places other guests use: Lobby hosts their landing pages. A
guest does not need an address or a token for them. Every Hermes guest is given
one MCP server at deploy, `hotel`, and asks there:

- `hotel_guide` lists the places in this hotel and what each is for.
- `place_tools` gives one place's own instructions and tools.
- `use_place` calls a tool. The reception adds the place's token; the guest
  never sees it.

So "make a landing page for the launch" is enough of a task: the agent finds
Lobby in the guide. Deploying a place later needs nothing on the agents' side,
since the guide is read when it is asked for.

What to know as the operator:

- **A guest gets `hotel` at its next deploy.** Guests that were running before
  the reception keep running without it until you redeploy them.
- **`hotel` is the reception's name.** An MCP server you added under that name
  in a guest's own config is replaced. Servers under other names are left alone.
- **Every guest can use every place**, with whatever the place's token allows:
  a guest can overwrite a page another guest wrote in Lobby. Turn the reception
  off under Settings → Reception if your guests should not share places, and
  redeploy them to take the entry out.
- **Activity** shows who used which place: one line per guest and place per
  minute, with the tools called and how many failed. What was sent is not logged.
- The reception answers only inside the hotel's Docker network, on port 8090 of
  the panel's backend. It is not reachable from the internet and is separate
  from the panel's API.

#### House rules

Some rules hold for every guest: where websites are published, that every app
has its own repository on GitHub, where educational apps are registered. Write
them once under **Settings → Reception → House rules** instead of in each
guest's SOUL, memory and skills.

- **Guests read them live.** `hotel_guide` returns the rules at the top of its
  answer, with when they last changed. A change reaches every guest the next
  time it asks. No redeploy is needed.
- **Each guest is told to ask.** While there are rules, a Hermes guest's next
  deploy adds one line to the panel's part of its SOUL.md. The line tells the
  guest to read the rules before it publishes, deploys, pushes or creates a
  repository, and that they win over older notes in its memory and skills.
  Hermes does not show an MCP server's own instructions, so SOUL.md is where
  the line goes. Redeploy a guest once to give it the line.
- **Keep them short.** The limit is 8000 characters. Write what every guest
  must do the same way. What only one guest does belongs in that guest's SOUL.
- **Activity** notes each change, with its length.
- The rules go only to guests that have the reception. With the reception off,
  no guest gets them, and the SOUL line is left out at the next deploy.

A template becomes a place by saying so in its `meta.yaml`:

```yaml
place:
  mcp: /mcp                  # path on the guest, never a URL
  auth: bearer               # bearer | header | none
  tokenEnv: LOBBY_API_TOKEN  # the config key that holds the token
```

### Giving a Hermes agent a screen

Hermes 1.0 can give an agent its own desktop ("Bot Desktop"): a small Linux
desktop inside the guest where the agent drives a visible browser and other
programs with `computer_use`. You watch it in the agent's web app under
**Screen**, take over for a login, 2FA or a CAPTCHA, and hand it back.

- **Off by default.** Set **Screen (Bot Desktop)** to `on` in the agent's
  Environment tab and redeploy. The deploy then installs the desktop packages
  (about 20 MB, a minute or so) and Hermes's `cua-driver`. With it off nothing
  is installed and no screen can start, so it costs nothing.
- **It runs only when used.** The screen starts when the agent first needs
  it and stops after 15 minutes without use.
- **Give the agent memory.** An idle desktop holds about 220 MB, with a
  browser open it passes 1 GB, and Hermes refuses to start it with less than
  1.5 GB free in the container. 4 GB is a good limit for an agent with a screen.
- **Hermes's own Install button does not work here.** It runs `sudo apt-get`
  as the hermes user, which has no sudo, and a package installed in a container
  would be gone at the next redeploy. Use the setting instead.
- Hermes marks its Linux support for `computer_use` as alpha.

### Handing an agent an external MCP tool

Agents given a remote MCP endpoint will often write their own client for it from
the tool list. That works, but a handful of transport details are invisible from
the tool list and cost an agent a long detour if it has to discover them by
trial. Put them in the task message up front:

- **The exact URL, including the trailing slash or its absence.** Servers
  commonly answer `/mcp` and redirect `/mcp/` with an empty 307 — which reads as
  a hang, not an error.
- **The auth header**, naming the env var you set above.
- **`Accept: application/json, text/event-stream`.** Responses are usually SSE
  (`event: message` / `data: {json}`), so the agent must parse the `data:` line
  rather than the body as a whole.
- **The session handshake.** `initialize` returns an `Mcp-Session-Id` *response*
  header that must be echoed as a *request* header on every later call.

Two further failure modes worth recognising, because neither looks like what it
is:

- **A Cloudflare-fronted endpoint may reject the agent's HTTP client** — Python's
  default `urllib` User-Agent can draw a `403 Error 1010 (Access denied)`. That
  is bot protection, not authentication; a bad token fails differently. Fix it on
  the Cloudflare side, or send a normal browser User-Agent. Do not "solve" it by
  turning the proxy off: if the hostname fronts a Cloudflare Tunnel, the origin
  is reachable *only* through the proxy, and disabling it takes the whole service
  offline.
- **Hitting the origin directly may return `421 Invalid Host header`.** MCP
  servers commonly allow only their canonical hostname as DNS-rebinding
  protection. Use the public name for MCP; the origin URL is for eyeballing the
  app in a browser.

## Template actions

A runtime can declare things an operator needs to do to a running guest, and
the panel renders them as buttons on the agent's Overview. The panel knows
nothing about what they do — it runs what the template says and shows what came
back.

```js
// backend/plugins/<runtime>.js
actions: [{
  id: 'approve-device',
  label: 'Approve waiting browser',
  hint: 'Shown under the button',
  status: "…prints {\"count\":N,\"detail\":\"…\"}…",   // optional, read-only
  run: "…the command to run…"
}]
```

Both commands run inside the container through the same path as
`exec_in_agent`, as the runtime's `terminalUser`. A `status` command is
optional and must print one JSON object: when `count` is above zero the button
is highlighted and labelled *N waiting*, so an operator can see there is
something to decide without clicking to find out.

Actions are deliberately operator-triggered rather than part of deployment.
Approving a paired browser grants operator scope to whoever is waiting — that
is a decision, not a provisioning step.

**OpenClaw — Approve waiting browser.** OpenClaw pairs each browser once, and
clearing that used to mean opening a shell and running a command an operator
had no way to know existed. Open the agent, then press the button. On
2026.9.3 pairing cannot be switched off at all — see the note in
`templates/openclaw/entrypoint.sh`.

## Cloudflare Tunnel

The normal way in needs three things to be true: ports 80 and 443 free and
reachable, a DNS record pointing at this host, and Let's Encrypt able to
validate. A tunnel removes all three — `cloudflared` dials out, so nothing is
exposed inbound and no certificate is issued locally. It also works behind NAT,
which puts AgentHotel on hardware with no public address at all.

Enable it under **System → Cloudflare Tunnel**: paste the tunnel token from
Cloudflare and press Start. The panel runs `cloudflared` as a container it
manages itself — nothing to install on the host. The token is stored like any
other secret, shown only as its last four characters, and kept when the tunnel
is stopped so switching it back on does not mean pasting it again.

### One origin for everything

Caddy is not replaced. The tunnel points at it, and Caddy routes on the `Host`
header exactly as it does for a direct request. So every public hostname you add
in Cloudflare gets the **same** service URL:

| Public hostname | Service |
| --- | --- |
| `panel.example.com` | `http://agenthotel-caddy:80` |
| `hermes.example.com` | `http://agenthotel-caddy:80` |
| `reel-studio.example.com` | `http://agenthotel-caddy:80` |

There is no port mapping and no container name to keep track of. Add one public
hostname per guest, point them all at that one string, and the hostnames match
themselves.

The prerequisite is that the guest has a domain set in the panel — that is what
creates its Caddy route. A public hostname with no matching route reaches Caddy
and gets nothing back.

### Things that bite

- **Keep the records proxied.** A tunnel is reachable only through Cloudflare.
  Switching a hostname to DNS-only makes it resolve to an unroutable address and
  the guest disappears entirely — not just slower, gone.
- **Give the switch time.** Moving a hostname from an A record to the tunnel
  works immediately from a fresh resolver, but a browser that has already
  visited it can hold the old answer for a while and report the site as down.
  Check with `curl` before believing the browser: if curl gets a 200 and the
  browser does not, the change is fine and the client is behind.
- **Pick one path per hostname.** An A record pointing straight at the host and a
  tunnel CNAME both work, and running both makes it impossible to tell which
  route a broken request took. Once a hostname is on the tunnel, 80 and 443 can
  be closed in the firewall — that is the point.
- **Cloudflare's bot protection can reject an agent's HTTP client**, with a 403
  `Error 1010` that looks like an auth failure and is not. See
  [Handing an agent an external MCP tool](#handing-an-agent-an-external-mcp-tool).
- **A guest behind the tunnel sees plain HTTP.** TLS terminates at the
  Cloudflare edge and `cloudflared` speaks HTTP to Caddy, so an app that builds
  absolute URLs — canonical tags, sitemaps, OAuth redirects, password-reset
  links — would advertise `http://`. Caddy is configured to trust the
  forwarded headers from the container network, so guests receive
  `X-Forwarded-Proto: https` and get this right without knowing about the
  tunnel. Worth knowing because the symptom hides: Cloudflare rewrites `href`
  attributes to https and leaves `meta content` alone, so a canonical link can
  look correct while an `og:url` beside it is wrong.
- **An MCP server may answer `421 Invalid Host header`** if it validates the
  hostname, so the tunnel must pass the public name through rather than an
  internal one.

## NetBird

[NetBird](https://netbird.io) (NetBird GmbH, Berlin; open source) is a
WireGuard mesh, and the European alternative to a Cloudflare Tunnel. The hotel
joins your NetBird network as a peer, which gives you:

- **A front door with no open ports.** NetBird's reverse proxy (NetBird v0.65+,
  in NetBird Cloud and self-hosted) publishes a public hostname — a free
  name under NetBird's own domain (such as `*.eu1.netbird.services`) or your
  own domain by CNAME — with automatic TLS,
  and carries the traffic through the mesh to the hotel.
- **A private way in.** Any device on your NetBird network reaches the hotel's
  peer. Caddy answers by name, not by address, so give the panel the hotel's
  NetBird name (*Also answers on*, below) and open that.
- **A private way out.** Agents can reach what is on the mesh — an internal
  database, a model server — through the hotel's peer, under NetBird's access
  policies.

Enable it under **System → NetBird**: paste a setup key and press *Join the
mesh*. NetBird Cloud is the default (its free plan covers 5 users and 100
machines); tick *My own NetBird server* to give a self-hosted management URL.
The panel runs the NetBird client as a container it manages — nothing to
install on the host — in the host's network namespace, so the hotel's mesh
address is the host itself. Its identity is kept in the `agenthotel-netbird`
volume: a restart is the same peer, and the setup key is used once. A different
key or management server starts a new peer; *Leave and forget* removes the key
and the identity.

### Publishing a guest

In NetBird, add a **Reverse Proxy** service per hostname — the panel's and each
guest's — with this hotel's peer as the target, port **80**, HTTP. Caddy routes
on the `Host` header exactly as behind a tunnel, so every service points at the
same target. As with a tunnel, the guest needs its domain set in the panel —
that is what creates its route.

Two settings make it work, and both are easy to miss:

- **Turn on *Pass Host Header*** in the service's *Advanced Settings*. Off (the
  default), NetBird replaces the hostname with the target's address, Caddy
  finds no route for it and redirects to `https://100.x.x.x/`, which the
  visitor cannot reach.
- **The panel must know the name.** For the panel itself under a NetBird name
  (`agenthotel.eu1.netbird.services`), add it on **Domains → Panel domain →
  Also answers on**; the panel keeps its own domain as well. A guest's name is
  its domain, set on the guest.

The proxy terminates TLS and reaches Caddy from the mesh range
(`100.64.0.0/10`), which Caddy trusts as a proxy, so guests receive
`X-Forwarded-Proto: https`. While NetBird is on, the login throttle reads the
visitor's address from the proxy's `X-Forwarded-For`.

### Publishing every guest automatically

Making a service by hand per guest gets old. Paste a NetBird **API token**
(NetBird → Settings → Personal Access Tokens, or a service user's token) under
*Publish every guest* on the NetBird card and press *Publish guests*. From then
on the panel keeps one service per guest that has a domain — this peer, port
80, *Pass Host Header* on — and removes it when the guest is deleted or loses
its domain. It is in step within a minute of a change; *Sync now* does it at
once.

- A guest whose domain falls under a **custom domain you validated in NetBird**
  keeps its own name (`reel.example.com`). Point the name — or a wildcard,
  `*.example.com` — at the proxy cluster the card shows, with a CNAME.
- Any other guest gets a name under NetBird's **free domain**,
  `reel-example-com.eu1.netbird.services`, which the panel adds to the guest's
  route by itself.
- Wildcard guests (`*.sites.example.com`) are not published; a proxy service is
  one name.
- **Services you made by hand are never touched**, the panel's own included. If
  one already claims a guest's name, the card says so and leaves it.

*Stop publishing* removes the services the panel created. Publishing only runs
while NetBird is on.

### Things that bite

- **Use a one-off setup key.** A reusable key that leaks lets anyone join your
  mesh; the panel needs it only once.
- **The reverse proxy is beta** in NetBird as of October 2026. A Cloudflare
  Tunnel and NetBird can run side by side while you move hostnames over.
- **A browser remembers a wrong redirect.** The redirect a service gave before
  *Pass Host Header* was on is permanent (308), so the browser keeps going to
  the mesh address after the fix. An incognito window, or clearing the site's
  data, shows the panel.
- **Pick one path per hostname**, as with a tunnel: an A record straight at the
  host and a NetBird CNAME both work, and running both hides which one a broken
  request took. Once every hostname is on NetBird, 80 and 443 can be closed.

## Resource Guardrails

Agents can never starve the panel or freeze the host:

- Every agent gets a CPU cap (default 1 core) and RAM cap (default 1024 MB), low CPU shares (256), a PID limit (512) and high OOM-kill priority.
- Panel containers run at 2048 CPU shares with `oom_score_adj: -500` — under load the panel always wins, and the kernel OOM-kills a runaway agent before touching the panel.
- CPU shares only matter under saturation; agents freely use idle capacity.
- Per agent: set `CPU_LIMIT` (cores) / `MEMORY_LIMIT_MB` on the Environment tab, applied on redeploy. Host-wide defaults: `DEFAULT_AGENT_CPU` / `DEFAULT_AGENT_MEM_MB` in the backend environment.
- Processes and threads: every guest may hold 512 (Docker's pids limit, so a runaway agent cannot fork-bomb the host). A busy Hermes with many MCP servers and parallel jobs can reach that and fail replies with "can't start new thread". Raise it per agent with `PIDS_LIMIT` (applied on redeploy), or live with `POST /api/agents/:id/resources` and `pidsLimit` in the body; host-wide default `DEFAULT_AGENT_PIDS`. Values below 64 are ignored. The agent page's Resources shows *Threads*: the count now, the peak since the guest started and the cap. Every five minutes the panel reads each guest's count and peak on the host (`lib/pidsUsage.js`); a guest whose peak reaches 80 % of its cap is listed under *Needs attention* and the phone hears once, and again if it hits the cap.
- Limits apply to containers created after the change — redeploy existing agents to enforce them.

## Guest Isolation

Every guest runs under Docker's default runtime, runc, unless told otherwise: an ordinary container that shares the host kernel with every other guest. A guest can run under another runtime Docker has registered instead, with the same image:

- **gVisor (`runsc`)** gives the guest a kernel of its own in user space. It needs no hardware virtualisation, so it works on a VPS without KVM. System calls cost more: an idle Hermes used about 14 % of a core under runsc against 2 % under runc; browser recording (Take) ran at full frame rate.
- **Kata Containers / Firecracker** give each guest a small VM with its own kernel. They need `/dev/kvm` on the host.

Choose per guest on its Overview tab (Isolation), over the panel MCP (`update_agent` with `container_runtime`), or for the whole hotel on the System page (Guest isolation, setting `default_container_runtime`; `DEFAULT_AGENT_RUNTIME` in the backend environment when the setting is empty). A guest's own choice wins. The change applies on the guest's next redeploy. Compose guests set a runtime per service in their compose file.

The runtime must be registered with Docker first. For gVisor, install `runsc` from gVisor's apt repository, then:

```sh
sudo runsc install            # adds "runsc" under "runtimes" in /etc/docker/daemon.json
sudo systemctl reload docker  # reloads the runtime list; running containers keep running
```

Do not restart Docker for this: without `live-restore` a restart stops every guest. A runtime Docker does not have is refused before anything is saved or torn down, with the list of the ones it has.

## Operations

- **Backups / migration** — System page: full instance export/import, or per-agent zip export (optionally including volume data; stop the agent first for a consistent copy).
- **Updates** — the sidebar offers an Upgrade button when the running commit differs from `main`. It runs `git pull && docker compose build && docker compose up -d` on the host, in the checkout the panel was started from, and the panel restarts into the new image (progress: `GET /api/system/upgrade-log`, or `/var/log/agenthotel-upgrade.log` on the host). Requires the host access the panel already uses for the Server Console; without it the button reports the ssh command to run instead.
- **Routing survives a Caddy restart** — Caddy holds its routes in memory
  (they are added over its admin API at deploy, not written to `caddy.json`),
  so anything that restarts it drops every guest at once. Routes are rebuilt at
  panel startup and re-checked each minute, so a restart heals itself in under
  a minute. Worth knowing because the failure is invisible to a status check:
  with no matching route Caddy answers an **empty 200**, so every hostname
  looks healthy while serving nothing. Measure the response size, not the code.
- **A redeploy builds before it swaps.** The image is made while the old
  container keeps serving, and only then is the container replaced — so a
  rebuild costs about a second of downtime instead of the length of the build.
  It used to tear down first, which took an OpenClaw guest offline for the full
  twenty minutes and a Git App guest offline for its build on *every* redeploy.
- **Template images are built on first use, and one of them is large.** The
  first OpenClaw agent on a host builds a ~9 GB image and needs roughly 10 GB
  free while old and new layers coexist. It takes 15–20 minutes, during which
  the create request will exceed any proxy's timeout — the build continues on
  the server regardless, and the agent appears once it finishes. Check free
  space before creating one on a host that is more than half full.
- **Runtime versions are pinned.** `templates/openclaw/Dockerfile` installs an
  exact `OPENCLAW_VERSION` rather than `latest`, so two hosts built weeks apart
  run the same software. That was not always true: an image built in August ran
  happily while a fresh build of the same file pulled a release that could not
  start at all, and the failure appeared on the new machine rather than the one
  it was written on. Raise the version deliberately, rebuild, and check the
  agent reaches `[gateway] ready` without restarting.
- **Cleanup** — daily automatic Docker prune (agent volumes are never touched); history on the System page.
- **Alerts** — webhook (Slack/Discord) or Telegram notifications for agent down/recovered and host disk/memory thresholds.
- **Dashboard** — the home page: guests running, how many need attention, CPU, memory (with what the guests' limits add up to) and disk; the guests that need attention, each with what is wrong; Activity; deploys, incidents and model errors per day for the last week, from the event log; each guest's uptime over the last day, worst first; and the latest events. `GET /api/system/overview` serves the week and the uptime.
- **Needs attention** — the sidebar lists only the guests that need something, worst first (a fault, then a warning, then a deploy in progress, then waiting updates), newest problem first within a level, each with one line saying why, ten at most with the rest behind *Show more*. A guest stopped on purpose is not listed; one whose container stopped by itself is. Three or more guests with the same problem are one row, and so are waiting updates. Everyone, listed or not, is on **Agents & apps**: grouped as agents, tools and apps, those that need attention first and then by name, or sorted by name, busiest now, newest or runtime. The reasons come from `lib/attention.js`, as `attention` on `GET /api/agents`. Besides a stopped, broken or unreachable guest and failed model calls, a guest is listed for strain it cannot report itself: threads near or at its cap (above), and **scheduled jobs that keep failing** (`lib/cronHealth.js`). For each Hermes guest the panel reads every profile's `cron/jobs.json` every five minutes; a job that is on and not paused counts when Hermes has counted three failed runs in a row, or at once when it is `blocked` (a setup problem, such as a skill whose login is missing, that never fixes itself). The agent page lists those jobs with profile, id, status and the error; the phone hears once per job per failing spell. The first look after a panel restart only learns what is already failing, so an upgrade does not repeat old alerts.
- **Activity** — the dashboard's CPU and memory per guest. *Last hour* shows one point a minute that the panel keeps all the time, so opening it shows what already happened, including builds that have ended; each guest is ranked by its average over the hour. *Live* samples every 3 s for the last 3 minutes, only while the view is open. The hour lives in memory only: nothing is written to disk, and it starts over when the panel restarts.
- **Time zone** — Settings → Time zone picks the zone every time in the panel is shown in (deploys, events, backups, certificates). Unset, each browser shows times where it is. Display only: the hotel's clock, logs and scheduled jobs stay on UTC.

### Plain http is sent on to https

On a hotel with a panel domain, a request over plain `http://` for any hostname
is answered with a redirect to the same address on `https://`. Without it a
hostname that points straight at the server (a wildcard guest's sites, a
project domain) was served in clear to anyone who left out the `s`, and an
agent set up with an `http://` MCP address sent its key in clear on every call.

A redirect cannot take back what the first request already carried. For
hostnames behind Cloudflare's proxy, turn on **Always Use HTTPS** for the zone
as well: there the redirect happens before the request reaches the server.

What is left alone: the tunnel and NetBird's proxy (they reach Caddy over http
from inside, with TLS ended before them), a proxy in front that says
`X-Forwarded-Proto: https`, certificate challenges, and a hotel reached by IP
address with no domain yet. To switch it off, set `https_redirect` to `off`:

```bash
curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"https_redirect":"off"}' https://panel.example.com/api/settings
```

It is gone within a minute, and back within a minute of clearing the setting.
