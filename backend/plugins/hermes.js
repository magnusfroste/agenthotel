const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/data/agenthotel.db');
const { BUILTIN, slugify, effectiveBaseUrl } = require('../lib/builtinProviders');

// By slug, so "Open AI" and "openai" are the same provider — the same rule
// that names the env vars a guest receives. Built-ins answer at their fixed
// address whatever the row stored.
function getProvider(name) {
  const want = slugify(name);
  const row = db.prepare('SELECT name, apiKey, baseUrl FROM providers').all().find(p => slugify(p.name) === want);
  return row ? { apiKey: row.apiKey, baseUrl: effectiveBaseUrl(row) } : undefined;
}

// Provider name → base_url. Hermes auto-detects the provider from the base_url
// host (see _URL_TO_PROVIDER) and from it knows the model's context length and
// the correct API mode. We therefore ONLY set provider: auto + base_url + the
// bare model — no api_mode and no custom_providers (those triggered
// "Context length exceeded" / "session_id" bugs in v0.19.0).
const PROVIDER_BASE_URL = Object.fromEntries(Object.entries(BUILTIN).map(([slug, e]) => [slug, e.baseUrl]));

// API key env var per canonical provider name.
const PROVIDER_KEYS = Object.fromEntries(Object.entries(BUILTIN).map(([slug, e]) =>
  [slug, { keyEnv: e.keyEnv, ...(e.baseUrlEnv ? { baseUrlEnv: e.baseUrlEnv } : {}) }]));

// Model-prefix → valid auth registry provider (auth.py PROVIDER_REGISTRY +
// provider plugins in v0.19.0). Anything unmapped falls back to `custom`
// (which resolves against the configured base_url).
const PROVIDER_REGISTRY_NAME = {
  openai: 'openai-api',
  openrouter: 'openrouter',
  anthropic: 'anthropic',
  gemini: 'gemini',
  zai: 'zai',
  deepseek: 'deepseek',
  xai: 'xai'
};

// Split "provider/model" — except a model id may itself contain slashes, and
// may even repeat the provider's name: this endpoint serves
// "unsloth/Qwen3.8-Flash-Next-GGUF" from a provider named "unsloth". Splitting
// on the first slash then cannot tell a prefix from part of the id, and got it
// wrong in exactly that case, writing a model the server had never heard of.
//
// The operator's own model list for that provider settles it: prefer whichever
// candidate actually appears in <SLUG>_MODELS. With no list to consult, fall
// back to stripping one segment, which is right for canonical providers.
// Who serves a model named without a prefix. The panel already knows: each
// own endpoint's model list is injected as <SLUG>_MODELS (built-ins get none;
// a bare hosted name falls through to openai, and hermes knows those vendors). Assuming openai
// instead sent "glm-5.3-flash" to api.openai.com, and hermes — which reads the
// glm- family as Z.ai — then asked for a Z.ai key for a model running on the
// operator's own hardware. The name was right; nothing had said whose it was.
//
// Only an unambiguous answer counts. Two providers listing the same id is a
// question the operator has to settle with a prefix.
// Every endpoint of the operator's own that this agent was handed: a
// <SLUG>_BASE_URL with its <SLUG>_API_KEY, which is exactly what the panel
// injects for one (a built-in gets only its key). Hermes lists a custom
// endpoint in its model picker only if custom_providers names it, and the
// panel used to write the one entry for the default model's provider — so
// garageai, added after the agent was made, reached the agent's environment
// on redeploy and never its picker, and switching the default to OpenAI made
// dgxspark vanish from it (2026-10-07).
//
// Names hermes already uses for its own providers are left alone: an endpoint
// called "openrouter" or "custom" must not shadow the real one.
const RESERVED_PROVIDER_NAMES = new Set(['custom', 'auto', 'nous', 'openai-api', 'openai', 'openrouter', 'anthropic',
  'gemini', 'zai', 'deepseek', 'xai', 'groq', 'mistral']);

function ownEndpoints(config, alwaysInclude = null) {
  const out = [];
  for (const [key, value] of Object.entries(config || {})) {
    const m = /^([A-Z0-9]+)_BASE_URL$/.exec(key);
    if (!m || !value || !/^https?:\/\//.test(String(value).trim())) continue;
    const name = m[1].toLowerCase();
    if (RESERVED_PROVIDER_NAMES.has(name) || BUILTIN[name]) continue;
    // A key or a model list says the panel put it there; a bare FOO_BASE_URL an
    // operator set for some other tool is not a model provider. The default's
    // endpoint is always included — it always was, keyless servers like a
    // local Ollama among them.
    const wanted = alwaysInclude && name === String(alwaysInclude).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    if (!wanted && !config[`${m[1]}_API_KEY`] && !config[`${m[1]}_MODELS`]) continue;
    const models = String(config[`${m[1]}_MODELS`] || '').split(',').map(x => x.trim()).filter(Boolean);
    out.push({ name, baseUrl: String(value).trim(), keyEnv: `${m[1]}_API_KEY`, models });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// The custom_providers block: the default's endpoint first with the default
// model, then every other endpoint with the first model it lists. Values are
// quoted — model ids carry slashes and colons ("unsloth/Qwen…-GGUF:UD-Q2_K_XL").
function customProvidersBlock(endpoints, defaultName, defaultModel) {
  if (!endpoints.length) return '';
  const q = (v) => JSON.stringify(String(v));
  // Matched by slug, named as the model id wrote it: "dgx-spark/…" has always
  // produced provider: dgx-spark, and the entry must carry the same name.
  const slugOf = (v) => String(v || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const isDefault = (e) => defaultName && e.name === slugOf(defaultName);
  const ordered = [...endpoints].sort((a, b) => isDefault(b) - isDefault(a));
  const lines = ['custom_providers:'];
  for (const e of ordered) {
    const model = isDefault(e) ? defaultModel : e.models[0];
    lines.push(`- name: ${isDefault(e) ? defaultName : e.name}`);
    lines.push(`  base_url: ${e.baseUrl}`);
    lines.push(`  key_env: ${e.keyEnv}`);
    if (model) lines.push(`  model: ${q(model)}`);
  }
  return lines.join('\n') + '\n';
}

function providerListing(model, config) {
  const owners = [];
  for (const [key, value] of Object.entries(config || {})) {
    const m = /^([A-Z0-9]+)_MODELS$/.exec(key);
    if (!m) continue;
    const listed = String(value || '').split(',').map(x => x.trim()).filter(Boolean);
    if (listed.includes(model)) owners.push(m[1].toLowerCase());
  }
  return owners.length === 1 ? owners[0] : null;
}

// Whether the agent has a provider by this name: the panel injected its key.
function isConfiguredProvider(name, config) {
  const slug = String(name || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return Boolean(slug && config && config[`${slug}_API_KEY`]);
}

function splitModel(value, config) {
  const raw = (value || '').trim();
  if (!raw.includes('/')) return { providerIn: providerListing(raw, config) || 'openai', model: raw };

  // A proxy's own model ids carry slashes: garageai lists
  // "garage/autoversio/deepseek/deepseek-v4.1-flash" and also
  // "deepseek/deepseek-v4.1-flash". Written without the garageai/ prefix, the
  // first segment was taken for the provider — "garage", which does not exist,
  // so hermes got no model block and guessed OpenRouter; or "deepseek", a real
  // vendor, which would have asked for a DeepSeek key (2026-10-07).
  //
  // So the first segment counts as the provider only when the agent actually
  // has that provider. When it does not, and exactly one provider lists the
  // whole id, that provider is meant. Every id that resolved correctly before
  // still does: its prefix is a configured provider, and this never runs.
  const head = raw.slice(0, raw.indexOf('/'));
  if (!isConfiguredProvider(head, config)) {
    const owner = providerListing(raw, config);
    if (owner) return { providerIn: owner, model: raw };
  }

  const providerIn = raw.slice(0, raw.indexOf('/'));
  const stripped = raw.slice(raw.indexOf('/') + 1);
  const slug = providerIn.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const listed = String((config && config[`${slug}_MODELS`]) || '')
    .split(',').map(m => m.trim()).filter(Boolean);

  if (listed.length) {
    if (listed.includes(raw)) return { providerIn, model: raw };
    if (listed.includes(stripped)) return { providerIn, model: stripped };
  }
  return { providerIn, model: stripped };
}

// The provider generateConfig writes as model.provider, or null when it writes
// no model block and hermes resolves the model from the environment itself.
function configProvider(config) {
  if (!config.HERMES_MODEL) return null;
  const { providerIn } = splitModel(config.HERMES_MODEL, config);
  if (PROVIDER_REGISTRY_NAME[providerIn]) return PROVIDER_REGISTRY_NAME[providerIn];
  const slug = providerIn.replace(/[^a-z0-9]/g, '').toUpperCase();
  return config[`${slug}_BASE_URL`] ? providerIn : null;
}

// The Webapp (the Hermes Desktop workspace in a browser) is served by the gateway
// on its own port. It needs a domain of its own to be reached at, and a wildcard
// domain cannot be its public address. An agent created before this has no
// HERMES_WEBAPP at all and is left as it is: turning it on moves what its address
// shows, which should be its operator's choice.
const WEBAPP_PORT = 9120;

// What Hermes's Bot Desktop needs (its own install hint, Debian names), plus two
// it does not list. Without an icon theme the dock's Terminal and Browser draw as
// blank squares, and computer_use has to guess which is which: a qwen3.8-27b run
// opened the Terminal first and lost two minutes. Breeze is the second theme the
// desktop's launcher looks for (73 MB; Papirus, the first, is 187 MB) and has
// all three dock icons. Its icons are SVG only, and without librsvg2-common GTK
// has no SVG loader and still draws the blank squares. Without a colour emoji
// font, emoji on web pages draw as empty boxes in what the agent and the person
// watching see.
const SCREEN_PACKAGES = ['tigervnc-standalone-server', 'xfce4-panel', 'xfwm4', 'xfdesktop4', 'xfce4-settings',
  'xfce4-terminal', 'dbus-x11', 'x11-xserver-utils', 'x11-utils', 'x11-xkb-utils', 'xauth', 'fonts-dejavu-core',
  'breeze-icon-theme', 'librsvg2-common', 'fonts-noto-color-emoji'];
// Hermes's default is 30. Shorter here: an idle desktop holds about 220 MB and
// an abandoned browser in it far more, on a machine shared by every guest.
const SCREEN_IDLE_MINUTES = 15;
function screenOn(config) {
  return String((config && config.HERMES_SCREEN) || '') === 'on';
}
const ADMIN_PREFIX = '/admin';

function realDomain(domain) {
  return !!domain && domain.includes('.') && !domain.startsWith('*.');
}

function webappOn(config, domain) {
  return String(config.HERMES_WEBAPP) === 'true' && realDomain(domain);
}

// A2A from outside the hotel. Inside it, guests reach each other's A2A port by
// container name and need no route. Opening it to the internet is a switch of
// its own, and only takes effect when Hermes would answer with a token check:
// without A2A_PEER_TOKENS (or A2A_BEARER_TOKEN) Hermes listens on loopback only,
// and a route to it would only ever give 502. Calls arrive at /a2a, prefix
// stripped, since Hermes answers JSON-RPC at its own root; the Agent Card is
// also served where clients look for it first, at the domain's /.well-known.
const A2A_PREFIX = '/a2a';
const A2A_CARD_PATHS = ['/.well-known/agent-card.json', '/.well-known/agent.json'];

function a2aPort(config) {
  const port = Number(config.A2A_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function a2aPublicOn(config, domain) {
  return String(config.HERMES_A2A_PUBLIC) === 'true' && realDomain(domain) && !!a2aPort(config)
    && !!(config.A2A_PEER_TOKENS || config.A2A_BEARER_TOKEN);
}

// buildEnv sees the hostnames only through AGENTHOTEL_DOMAINS; the first is the
// agent's own domain.
function primaryDomain(config) {
  return String(config.AGENTHOTEL_DOMAINS || '').split(',')[0].trim();
}

module.exports = {
  // For tests: how a model id and the agent's env become hermes's config.
  _internals: { splitModel, ownEndpoints, customProvidersBlock, configProvider },
  name: 'Hermes Agent',
  description: 'NousResearch Hermes Agent — multi-tool AI agent with MCP support',
  defaultImage: 'nousresearch/hermes-agent:latest',
  defaultPort: 9119,
  // The panel's Chat talks to the agent over the Agent Client Protocol:
  // `hermes acp` in the container, one process per open chat pane.
  acp: { command: ['hermes', 'acp'], cwd: '/opt/data' },
  // Hermes sends reasoning.effort; models that predate it reject the request.
  // Declared here so lib/modelSelect.js can probe for it rather than relying
  // on a hardcoded model name being right on someone else's account.
  modelConfigKey: 'HERMES_MODEL',
  // The dashboard answers 302 (login redirect) when healthy — anything under
  // 500 means the app is up and talking.
  healthCheck: { type: 'http', path: '/', expectBelow: 500 },
  // Deliberately NO extra probe parameters. An earlier version required
  // `reasoning: { effort: 'low' }`, inferred from a comment about what hermes
  // sends internally — but /chat/completions rejects that key at the top level
  // ("Unknown parameter: 'reasoning'"), so the probe failed EVERY OpenAI model
  // including gpt-5.6-luna, which hermes runs happily in production. It then
  // steered hermes to whichever provider merely tolerated the extra key, and
  // would have excluded a private endpoint for a reason that had nothing to do
  // with the model. Probing that a model exists and answers is the honest test
  // at this layer; which model reasons well is a choice, not a capability the
  // panel can detect from here.
  modelRequirements: {},
  // Hermes refuses to start on a model whose window is under this, and says so
  // itself: "has a context window of 8,192 tokens, which is below the minimum
  // 64,000 required by Hermes Agent". Its own prompt is ~23k, so the floor is
  // the agent's rule, not a consequence of prompt size. Declared here so the
  // panel can decline such a model instead of selecting one that cannot run.
  //
  // OpenClaw deliberately declares no floor: it never states one, and inventing
  // a number from an observed prompt size would repeat the mistake that made
  // hermes probe for a `reasoning` parameter it does not accept.
  minContextTokens: 64000,
  // How to hand this runtime a task and get its answer back, as argv so no
  // quoting of the message is required. -z is hermes's one-shot mode: it runs a
  // single turn and exits rather than opening a session.
  dispatch: (message) => ['hermes', '-z', message],
  fallbackModel: 'gpt-5.6-luna',
  configFields: [
    { key: 'HERMES_MODEL', label: 'Model', type: 'text', default: 'openai/gpt-5.6-luna', placeholder: 'provider/model — e.g. dgxspark/glm-5.3-flash', format: 'provider/model',
      description: 'Write provider/model, with the provider as it is named under Providers — copy it from there. Without a prefix hermes guesses the vendor from the name: glm-5.3-flash is read as Z.ai\'s even when it runs on your own hardware.' },
    // hermes warns on every start when TERMINAL_CWD is in the environment and
    // terminal.cwd is left at the non-explicit default ("." / "auto" / ""), so
    // an explicit path silences it — see hermes_cli/config.py. /opt/data is
    // also the better default in its own right: it is the agent's persistent
    // volume, where its work actually lives, rather than /opt/hermes where the
    // application happens to be installed.
    // An agent that cannot reach the organisation's tools is an agent that can
    // only talk. SkillHub — nineteen tools over MCP, identity derived from the
    // key in the header — is the case this exists for, but nothing here is
    // SkillHub-specific: any MCP server hermes can reach fits.
    { key: 'MCP_SERVERS', label: 'MCP servers (JSON)', type: 'textarea', required: false,
      placeholder: '{"skillhub": {"url": "https://skillhub.example.com/skillhub", "headers": {"apikey": "…"}}}' },
    // What guards the agent's dashboard. Undeclared, these were invisible: you
    // could set them, but only if you already knew they existed — and looking in
    // the panel would never tell you.
    { key: 'HERMES_DASHBOARD_BASIC_AUTH_USERNAME', label: 'Dashboard username', type: 'text', default: 'admin',
      description: 'What you type in the login form, with the password below' },
    { key: 'HERMES_DASHBOARD_BASIC_AUTH_PASSWORD', label: 'Dashboard password', type: 'password', required: false,
      placeholder: 'Generated per agent if left empty',
      description: 'Any length. This is the one you log in with' },
    { key: 'HERMES_DASHBOARD_BASIC_AUTH_SECRET', label: 'Session signing key', type: 'password', required: false,
      placeholder: 'Generated per agent — change only if you know why',
      description: 'Signs dashboard sessions and is never typed by anyone. Must be at least 32 bytes; a short value stops the dashboard from starting at all' },
    // Hermes injects SOUL.md into every session. Without this an agent hired as
    // the hotel's caretaker introduces itself as "an AI assistant" and does not
    // know what it is responsible for — the tools it was given say what it may
    // do, not who it is.
    { key: 'HERMES_WEBAPP', label: 'Web app at the main address', type: 'select', options: ['true', 'false'], default: 'true',
      description: 'true: the workspace at the domain and the dashboard at /admin, one login for both. false: the dashboard at the domain. Takes effect on redeploy' },
    { key: 'HERMES_A2A_PUBLIC', label: 'A2A reachable from the internet', type: 'select', options: ['false', 'true'], default: 'false',
      description: 'true: agents outside the hotel call this one at https://<domain>/a2a. Needs A2A_PORT and A2A_PEER_TOKENS (name:token per caller); only those tokens get in, 20 calls a minute each. Guests in the hotel reach it without this. Takes effect on redeploy' },
    { key: 'HERMES_SCREEN', label: 'Screen (Bot Desktop)', type: 'select', options: ['on', 'off'], default: 'on',
      description: 'on: the agent gets its own desktop with a visible browser, which you watch and take over in the web app (logins, 2FA, CAPTCHAs). The deploy installs the desktop packages and cua-driver, the screen starts when the agent needs it and stops after 15 idle minutes. Idle it holds about 220 MB, with a browser over 1 GB: give the agent 4 GB of memory. off: nothing is installed and no screen can start. New agents start with on; one created before 2026-12-19 with no value set is off. Takes effect on redeploy' },
    { key: 'HERMES_SOUL', label: 'Who this agent is', type: 'textarea', required: false,
      placeholder: 'You are the caretaker of this hotel. You look after the shared data store…',
      description: "Appended to the agent's SOUL.md, which hermes injects into every session. The stock instructions are kept" },
    { key: 'HERMES_TERMINAL_CWD', label: 'Terminal working directory', type: 'text', default: '/opt/data', placeholder: 'Where the agent shell and terminal tools start' },
    { key: 'OPENAI_API_KEY', label: 'OpenAI API Key', type: 'password', required: false },
    { key: 'OPENAI_BASE_URL', label: 'OpenAI-compatible Base URL', type: 'text', required: false, placeholder: 'Only for custom/vLLM/Ollama endpoints' },
    { key: 'OPENROUTER_API_KEY', label: 'OpenRouter Key', type: 'password', required: false },
    { key: 'ANTHROPIC_API_KEY', label: 'Anthropic Key', type: 'password', required: false },
    { key: 'GEMINI_API_KEY', label: 'Gemini Key', type: 'password', required: false },
    { key: 'DEEPSEEK_API_KEY', label: 'DeepSeek Key', type: 'password', required: false },
    { key: 'GROQ_API_KEY', label: 'Groq Key', type: 'password', required: false }
  ],

  buildConfig({ name, domain, image, port, config }) {
    const autoConfig = { ...config };
    // Auto-inject provider credentials, mapped by provider NAME (not type).
    for (const [providerName, { keyEnv, baseUrlEnv }] of Object.entries(PROVIDER_KEYS)) {
      const row = getProvider(providerName);
      if (row) {
        if (!autoConfig[keyEnv] && row.apiKey) autoConfig[keyEnv] = row.apiKey;
        // The override slot holds an address only when it differs from the
        // provider's own: writing OpenAI's address into OPENAI_BASE_URL said
        // nothing and read as a leftover custom endpoint (2026-10-17).
        if (baseUrlEnv && !autoConfig[baseUrlEnv] && row.baseUrl && row.baseUrl !== PROVIDER_BASE_URL[providerName.toLowerCase()]) autoConfig[baseUrlEnv] = row.baseUrl;
      }
    }
    if (!autoConfig.HERMES_MODEL) autoConfig.HERMES_MODEL = 'openai/gpt-5.6-luna';
    // buildConfig runs only when an agent is created, so this is the default for
    // new guests and never changes one that already exists.
    if (!autoConfig.HERMES_WEBAPP) autoConfig.HERMES_WEBAPP = 'true';
    // The screen too (2026-12-19): every new guest may start its own desktop when
    // it needs one. It costs nothing until it starts and stops after 15 idle
    // minutes. A guest with no value, created before this, stays off.
    if (!autoConfig.HERMES_SCREEN) autoConfig.HERMES_SCREEN = 'on';

    // A generated password per agent, written into the config so it shows up
    // under Credentials like every other secret the panel owns. buildEnv still
    // falls back to the old constant, which is what agents created before this
    // are running on — their login must not stop working because the default
    // improved. A value set here wins, exactly as SkillHub's DASHBOARD_PASSWORD
    // does in its own env.
    if (!autoConfig.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD && !autoConfig.HERMES_DASHBOARD_PASSWORD) {
      autoConfig.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD = require('crypto').randomBytes(12).toString('base64url');
    }
    if (!autoConfig.HERMES_DASHBOARD_BASIC_AUTH_USERNAME) {
      autoConfig.HERMES_DASHBOARD_BASIC_AUTH_USERNAME = 'admin';
    }

    // Dashboard sessions are stateless HMAC-signed tokens. With no secret the
    // plugin generates a random one per process and says so: "Sessions will not
    // survive a restart or span multiple workers." Every redeploy then logs
    // everyone out. A secret that lives in the agent's config outlives the
    // process, which is the whole point.
    if (!autoConfig.HERMES_DASHBOARD_BASIC_AUTH_SECRET) {
      autoConfig.HERMES_DASHBOARD_BASIC_AUTH_SECRET = require('crypto').randomBytes(32).toString('base64');
    }

    // Deliberately NOT hijacking the OPENAI_* slot for a private provider any
    // more. That worked, but made the private endpoint the ONLY one hermes
    // could reach, since it overwrote the real OpenAI credentials. A private
    // endpoint belongs in custom_providers instead, where it appears in the
    // model picker under its own name and coexists with the hosted providers —
    // which is what the operator expected, and what OpenClaw already does.
    return autoConfig;
  },

  buildEnv(config) {
    // Newer Hermes image fails closed: a non-loopback dashboard needs an auth
    // provider. Use HTTP Basic Auth so the chat UI is reachable via Caddy.
    const user = config.HERMES_DASHBOARD_BASIC_AUTH_USERNAME || 'admin';
    const pass = config.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD || (config.HERMES_DASHBOARD_PASSWORD || 'agenthotel');

    const env = [
      'HERMES_DASHBOARD=1',
      'HERMES_DASHBOARD_HOST=0.0.0.0',
      'HERMES_DASHBOARD_PORT=9119',
      'HERMES_DASHBOARD_TUI=1',
      `HERMES_DASHBOARD_BASIC_AUTH_USERNAME=${user}`,
      `HERMES_DASHBOARD_BASIC_AUTH_PASSWORD=${pass}`
    ];

    // Only when there is one. An agent created before this has no secret in its
    // config, and an empty value would be worse than none: hermes treats unset
    // as "generate one", and an empty string as a signing key of nothing.
    //
    // Too short is worse still. Hermes then fails to register the auth provider
    // and refuses to bind the dashboard — reported as "no auth providers are
    // registered", which sends you looking for a missing plugin rather than at
    // the field you just edited. Say what is actually wrong, and say it here
    // rather than in a container that restarts every ten seconds.
    if (config.HERMES_DASHBOARD_BASIC_AUTH_SECRET) {
      const secret = String(config.HERMES_DASHBOARD_BASIC_AUTH_SECRET);
      const bytes = /^[0-9a-fA-F]+$/.test(secret) ? secret.length / 2
        : /^[A-Za-z0-9+/_-]+={0,2}$/.test(secret) ? Math.floor(secret.length * 3 / 4)
          : Buffer.byteLength(secret);
      if (bytes < 32) {
        throw new Error(
          `HERMES_DASHBOARD_BASIC_AUTH_SECRET is too short (${secret.length} characters, about ${bytes} bytes). ` +
          'It signs dashboard sessions and must be at least 32 bytes — leave it empty and the panel generates one. ' +
          'If you meant to change the login password, that is HERMES_DASHBOARD_BASIC_AUTH_PASSWORD.');
      }
    }
    if (config.HERMES_DASHBOARD_BASIC_AUTH_SECRET) {
      env.push(`HERMES_DASHBOARD_BASIC_AUTH_SECRET=${config.HERMES_DASHBOARD_BASIC_AUTH_SECRET}`);
    }

    // HERMES_MODEL must be the BARE model name here (provider routing lives in
    // config.yaml; a prefixed value like "openai/gpt-5.4" triggers "Unknown
    // provider 'openai'" because hermes looks up "openai" as a provider name).
    if (config.HERMES_MODEL) {
      env.push(`HERMES_MODEL=${splitModel(config.HERMES_MODEL, config).model}`);
      // Hermes's own chat (the dashboard side panel, the TUI) treats
      // HERMES_MODEL as a launch seed and looks the bare name up in its vendor
      // catalogue before it reads config.yaml: mimo-v2.6-flash on a private
      // endpoint became provider 'xiaomi' and failed with "Set XIAOMI_API_KEY"
      // (2026-10-10), while `hermes -z` and ACP, which read config.yaml, worked.
      // HERMES_TUI_PROVIDER names the provider outright — the one config.yaml has.
      const provider = configProvider(config) || config.HERMES_TUI_PROVIDER;
      if (provider) env.push(`HERMES_TUI_PROVIDER=${provider}`);
    }

    const keys = [
      'OPENAI_API_KEY', 'OPENAI_BASE_URL',
      'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY',
      'DEEPSEEK_API_KEY', 'GROQ_API_KEY', 'XAI_API_KEY', 'MISTRAL_API_KEY'
    ];
    for (const key of keys) {
      if (config[key]) env.push(`${key}=${config[key]}`);
    }
    // The dashboard credentials are written above, from config or from the
    // fallback. Without naming them here the pass-through appends a second copy
    // of each — harmless while the values agree, but it also defeats the guard
    // that keeps an empty secret out of the environment.
    // A2A open to the internet: the Agent Card has to name the public address,
    // or a caller outside is sent to the container name; the listener has to
    // bind beyond loopback for Caddy to reach it; and a peer outside should not
    // be able to spend this agent's model budget at Hermes's default 60 calls a
    // minute. Each one only when the operator has not set it.
    const domain = primaryDomain(config);
    if (a2aPublicOn(config, domain)) {
      if (!config.A2A_PUBLIC_URL) env.push(`A2A_PUBLIC_URL=https://${domain}${A2A_PREFIX}`);
      if (!config.A2A_HOST) env.push('A2A_HOST=0.0.0.0');
      if (!config.A2A_RATE_LIMIT) env.push('A2A_RATE_LIMIT=20');
    }
    require('../lib/envPassthrough').appendUnknownEnv(env, config, [...keys, 'HERMES_MODEL', 'HERMES_TUI_PROVIDER', 'HERMES_WEBAPP', 'HERMES_A2A_PUBLIC', 'HERMES_SCREEN',
      'HERMES_DASHBOARD_BASIC_AUTH_USERNAME', 'HERMES_DASHBOARD_BASIC_AUTH_PASSWORD',
      'HERMES_DASHBOARD_BASIC_AUTH_SECRET', 'HERMES_DASHBOARD_PASSWORD']);
    return env;
  },

  // Null means one interface on one port: the dashboard, as before.
  routeLayout(config, domain, port) {
    const webapp = webappOn(config, domain);
    const a2a = a2aPublicOn(config, domain);
    if (!webapp && !a2a) return null;
    const layout = { rootPort: webapp ? WEBAPP_PORT : port, mounts: [] };
    if (a2a) {
      layout.paths = [{ paths: A2A_CARD_PATHS, port: a2aPort(config) }];
      layout.mounts.push({ prefix: A2A_PREFIX, port: a2aPort(config) });
    }
    if (webapp) layout.mounts.push({ prefix: ADMIN_PREFIX, port, assetsFromReferer: true });
    return layout;
  },

  // The screen (Hermes 1.0 "Bot Desktop"): a headless Xfce desktop per profile
  // that computer_use and a headed browser act on, watched and taken over from
  // the web app. Its packages are not in the image: a guest with the screen off
  // has none, so off costs nothing and no screen can start. With it on, the
  // deploy installs them into the container (screenInstallCommand) and this
  // block lets the screen start by itself and stop again when unused. Null for
  // a guest that never chose leaves its file alone.
  generateDesktopBlock(config) {
    if (screenOn(config)) return `bot_desktop:\n  auto_start: true\n  idle_stop_minutes: ${SCREEN_IDLE_MINUTES}\n`;
    return String(config.HERMES_SCREEN) === 'off' ? 'bot_desktop:\n  auto_start: false\n' : null;
  },

  screenOn(config) { return screenOn(config); },

  // Run as root in the guest at deploy. Hermes's own Install button runs
  // apt-get with sudo as the hermes user, who has no sudo here, and a package
  // installed in a container is gone at the next redeploy anyway: the panel
  // installs them at every deploy instead. Skipped when every package is already
  // there (a restart, not a recreate); a container that has only some of them,
  // such as one from before a package was added to the list, gets the rest. cua-driver goes in as the hermes user into its
  // home on the volume, so it survives redeploys and is only fetched once.
  screenInstallCommand() {
    return [
      'set -e',
      `if ! dpkg -s ${SCREEN_PACKAGES.join(' ')} >/dev/null 2>&1; then`,
      '  export DEBIAN_FRONTEND=noninteractive',
      '  apt-get update -qq',
      `  apt-get install -y -qq --no-install-recommends ${SCREEN_PACKAGES.join(' ')} >/dev/null`,
      '  rm -rf /var/lib/apt/lists/*',
      'fi',
      `su -s /bin/sh hermes -c 'cd /opt/data && (hermes -p default computer-use status 2>/dev/null | grep -q "not installed") && hermes -p default computer-use install || true'`
    ].join('\n');
  },

  // The webapp: block for /opt/data/config.yaml. Upstream has no environment
  // variable for it. Bound to 0.0.0.0 so Caddy can reach it, which also puts it
  // behind the same sign-in as the dashboard. Null leaves the file alone.
  generateWebappBlock(config, domain) {
    if (webappOn(config, domain)) {
      return `webapp:\n  enabled: true\n  host: 0.0.0.0\n  port: ${WEBAPP_PORT}\n  public_url: https://${domain}\n`;
    }
    return String(config.HERMES_WEBAPP) === 'false' ? 'webapp:\n  enabled: false\n' : null;
  },

  // Generate a model: block for /opt/data/config.yaml.
  //
  // Critical (verified 2026-07-31 against v0.19.0, dashboard WS flow):
  // `provider: auto` + `base_url: api.openai.com` makes the CLI work but breaks
  // the dashboard/TUI gateway agent build — the gateway derives the provider
  // from the base_url host (agent/model_metadata.py _URL_TO_PROVIDER maps
  // api.openai.com → "openai") and "openai" is NOT a valid auth provider
  // (auth.py PROVIDER_REGISTRY: openai-api, openrouter, custom, anthropic,
  // gemini, zai, …), yielding "agent init failed: Unknown provider 'openai'".
  // The explicit registry name `openai-api` (API key from OPENAI_API_KEY, base
  // URL override from OPENAI_BASE_URL) works for BOTH CLI and dashboard.
  // Do NOT set api_mode or custom_providers — those triggered "Context length
  // exceeded" / "session_id" bugs in v0.19.0.
  // Turn MCP_SERVERS into the mcp_servers: block hermes reads from
  // /opt/data/config.yaml. Written as YAML by hand rather than with a library
  // because the patcher splices text into a file hermes also owns, and a
  // reformatted file is a file whose other sections moved.
  //
  // Malformed JSON returns null rather than throwing: a typo in one field must
  // not take down a deploy that is otherwise fine. It shows up as an agent
  // without its tools, which is visible, instead of a failed redeploy.
  // One real turn through the agent, the way its own chat makes one: agent
  // init, provider resolution, the model call. `hermes -z` exits 0 even when it
  // fails and prints the error as if it were the reply, so success is judged by
  // whether the model repeated a word it could not have guessed.
  selfTest(nonce) {
    return `cd /opt/data && hermes -z "Reply with exactly this word and nothing else: ${nonce}" 2>&1`;
  },

  // What the agent page shows as the running version: "Hermes Agent v0.21.5
  // (2026.9.24) · upstream 749220ef". Asked once per image, not per page load.
  versionCommand: 'hermes --version 2>/dev/null | head -1',

  // Replies that failed at the model (lib/modelErrors.js parses them): the
  // final error lines of a turn, and the base_url lines that say which gateway
  // it was talking to. The tail keeps the exec's output small on a busy agent.
  modelErrorsCommand: "grep -hE 'agent\\.conversation_loop: (\\[subagent-[0-9]+\\] )?(Non-retryable client error|API call failed after)|base_url=' /opt/data/logs/agent.log 2>/dev/null | tail -n 400",

  // Its scheduled jobs, every profile's, one JSON line each (lib/cronHealth.js
  // decides which keep failing). Read from the files rather than `hermes cron
  // list`: the CLI follows the sticky profile (magnus's is flowwink, so it
  // missed every job of the default one) and takes seconds to start.
  cronJobsCommand: [
    "python3 - <<'PY' 2>/dev/null",
    'import json, glob',
    'for f in ["/opt/data/cron/jobs.json"] + glob.glob("/opt/data/profiles/*/cron/jobs.json"):',
    '    try:',
    '        d = json.load(open(f))',
    '    except Exception:',
    '        continue',
    '    jobs = d.get("jobs", []) if isinstance(d, dict) else d',
    '    p = f.split("/")[4] if "/profiles/" in f else "default"',
    '    for j in jobs if isinstance(jobs, list) else []:',
    '        print(json.dumps({"profile": p, "id": j.get("id"), "name": j.get("name"), "enabled": j.get("enabled"), "state": j.get("state"), "status": j.get("last_status"), "streak": j.get("failure_streak"), "at": j.get("last_run_at"), "error": (j.get("last_error") or "")[:400]}))',
    'PY'
  ].join('\n'),

  // One server's entry in that block, indented to sit under mcp_servers:. Also
  // used on its own for the reception (lib/reception.js), which is written into
  // the block a guest already has instead of replacing it.
  generateMcpEntry(name, spec) {
    if (!spec || typeof spec !== 'object' || !spec.url) return null;
    const quote = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    const lines = [`  ${name}:`, `    url: ${quote(spec.url)}`];
    // Streamable HTTP servers answer 406 unless the request accepts both media
    // types — Supabase's own MCP server does, and hermes sends only
    // application/json, then falls back to SSE that may not exist. The failure
    // is one warning among hundreds and the server simply never connects.
    // Right for every MCP server, wrong for none, so it is the default rather
    // than something each operator has to discover.
    const headers = { Accept: 'application/json, text/event-stream', ...(spec.headers || {}) };
    lines.push('    headers:');
    for (const [h, v] of Object.entries(headers)) lines.push(`      ${h}: ${quote(v)}`);
    if (spec.transport) lines.push(`    transport: ${quote(spec.transport)}`);
    lines.push(`    enabled: ${spec.enabled === false ? 'false' : 'true'}`);
    lines.push(`    timeout: ${parseInt(spec.timeout) || 120}`);
    return lines.join('\n') + '\n';
  },

  generateMcpBlock(config) {
    const raw = String(config.MCP_SERVERS || '').trim();
    if (!raw) return null;
    let servers;
    try {
      servers = JSON.parse(raw);
    } catch (err) {
      console.error(`[Hermes] MCP_SERVERS is not valid JSON, ignoring it: ${err.message}`);
      return null;
    }
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;

    const lines = ['mcp_servers:'];
    for (const [name, spec] of Object.entries(servers)) {
      const entry = this.generateMcpEntry(name, spec);
      if (entry) lines.push(entry.replace(/\n$/, ''));
    }
    return lines.length > 1 ? lines.join('\n') + '\n' : null;
  },

  generateConfig(config) {
    let providerIn = 'openai';
    let bareModel = 'gpt-5.6-luna';
    if (config.HERMES_MODEL) {
      const parsed = splitModel(config.HERMES_MODEL, config);
      providerIn = parsed.providerIn;
      bareModel = parsed.model;
    }

    // Resolve the base URL. Honour a user-provided OPENAI_BASE_URL for custom
    // OpenAI-compatible endpoints; otherwise use the canonical provider URL.
    let baseUrl;
    if (config.OPENAI_BASE_URL && (providerIn === 'openai' || !PROVIDER_BASE_URL[providerIn])) {
      baseUrl = config.OPENAI_BASE_URL;
    } else {
      baseUrl = PROVIDER_BASE_URL[providerIn] || config.OPENAI_BASE_URL || PROVIDER_BASE_URL.openai;
    }

    // 'custom' is not a usable provider here: it is absent from hermes's model
    // picker and its auth registry, so a private endpoint configured that way
    // answers every request with "401: Invalid token payload" no matter which
    // key is injected. Every provider the panel supports is OpenAI-compatible
    // — providerEnv routes unknown ones through the OPENAI_* slots — so an
    // unrecognised name is an openai-api endpoint with a different base URL,
    // which resolves auth from OPENAI_API_KEY and honours the override.
    // A private, OpenAI-compatible endpoint must NOT be pinned here. hermes
    // resolves those from OPENAI_BASE_URL + OPENAI_API_KEY + a bare
    // HERMES_MODEL entirely on its own — that is how an earlier
    // deployment of this same image worked against this same endpoint, with no
    // config.yaml block at all. Patching one in fights that resolution: it
    // pinned `provider: custom`, which is absent from hermes's auth registry
    // and answered every request with "401: Invalid token payload".
    //
    // The patch exists for the canonical hosted providers, where the image
    // bakes a wrong default. Returning null for anything else leaves hermes to
    // configure itself from the environment, which is what it does best.
    // A non-canonical provider is a custom endpoint. Hermes has a first-class
    // slot for those — custom_providers in config.yaml — which is the entry the
    // model picker shows as "Custom endpoint" when it is empty. Filling it in
    // makes the endpoint appear under its own name, keyed to the env var the
    // panel already injects, without displacing the hosted providers.
    const canonical = PROVIDER_REGISTRY_NAME[providerIn];
    const endpoints = ownEndpoints(config, canonical ? null : providerIn);
    if (!canonical) {
      const slug = providerIn.replace(/[^a-z0-9]/g, '').toUpperCase();
      const customBaseUrl = config[`${slug}_BASE_URL`];
      // No base URL means nothing to point at; leave hermes to its own
      // environment resolution rather than writing a broken entry.
      if (!customBaseUrl) return null;
      return `model:
  provider: ${providerIn}
  default: ${bareModel}
` + customProvidersBlock(endpoints, providerIn, bareModel);
    }
    const provider = canonical;

    return `model:
  provider: ${provider}
  default: ${bareModel}
  base_url: ${baseUrl}
` + customProvidersBlock(endpoints, null, null);
  }
};
