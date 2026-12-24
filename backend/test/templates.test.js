// Turning a template into a deployable agent. Until recently this path was dead
// end to end: the library listed templates and deploying one answered
// "Unknown runtime".
const { test } = require('node:test');
const assert = require('node:assert');
process.env.TEMPLATES_DIR = require('path').join(__dirname, '../../templates');
const { normalizeDeploy, normalizePlace, materializeDeploy, listTemplates } = require('../lib/templates');

test('a git-compose template keeps the repository, not just the compose file', () => {
  // A compose file that mounts its own repo's files cannot be carried as text.
  const deploy = normalizeDeploy({
    runtime: 'git-compose', repo: 'https://example.com/repo', ref: 'main',
    composeFile: 'docker-compose.yml', routeService: 'kong', routePort: 8000,
  });
  assert.strictEqual(deploy.runtime, 'git-compose');
  const { runtime, config } = materializeDeploy(deploy, {});
  assert.strictEqual(runtime, 'git-compose');
  assert.strictEqual(config.GIT_REPO, 'https://example.com/repo');
  assert.strictEqual(config.ROUTE_SERVICE, 'kong');
  assert.strictEqual(config.ROUTE_PORT, '8000');
});

test('a deploy block for an unknown runtime is refused', () => {
  assert.strictEqual(normalizeDeploy({ runtime: 'something-else', image: 'x' }), null);
  assert.strictEqual(normalizeDeploy({ runtime: 'git-compose' }), null, 'a repo is required');
  assert.strictEqual(normalizeDeploy({ runtime: 'docker-app' }), null, 'an image is required');
});

test('a docker-app template carries image and port as columns, not only config', () => {
  // They were only in config once, and the container was created from an empty
  // image: "no command specified", which says nothing about the cause.
  const filled = materializeDeploy(normalizeDeploy({ runtime: 'docker-app', image: 'caddy:2', port: 80 }), {});
  assert.strictEqual(filled.image, 'caddy:2');
  assert.strictEqual(filled.port, 80);
});

test('declared secrets are generated and substituted into the env file', () => {
  const deploy = normalizeDeploy({
    runtime: 'git-compose', repo: 'r',
    envFile: 'PASS=${PASS}\nSITE=https://${DOMAIN}\n',
    secrets: [{ key: 'PASS', generate: 'password', length: 20 }],
  });
  const { config } = materializeDeploy(deploy, { DOMAIN: 'example.com' });
  assert.match(config.COMPOSE_ENV, /^PASS=[A-Za-z0-9]{20}$/m);
  assert.match(config.COMPOSE_ENV, /^SITE=https:\/\/example\.com$/m);
});

test('a field left untouched means its default, not an unfilled placeholder', () => {
  const deploy = normalizeDeploy({
    runtime: 'git-compose', repo: 'r',
    envFile: 'MODEL=${EMBEDDING_MODEL}\n',
    env: [{ key: 'EMBEDDING_MODEL', default: 'text-embedding-3-small' }],
  });
  const { config } = materializeDeploy(deploy, {});
  assert.strictEqual(config.COMPOSE_ENV.trim(), 'MODEL=text-embedding-3-small');
});

test('what the panel knows about a deployment is substituted, not configured', () => {
  // DOMAIN and AGENT_NAME fill the env file; they are not the agent's own env.
  const { config } = materializeDeploy(
    normalizeDeploy({ runtime: 'docker-app', image: 'x', port: 80 }),
    { DOMAIN: 'a.example.com', AGENT_NAME: 'bob' });
  assert.strictEqual(config.AGENT_NAME, undefined);
  assert.strictEqual(config.DOMAIN, undefined);
});

test('a git-app template builds from the repository, with its env as config keys', () => {
  // One Dockerfile, no image published — how most MCP tools ship.
  const deploy = normalizeDeploy({
    runtime: 'git-app', repo: 'https://example.com/tool', port: 8000, healthcheck: '/health',
    envFile: 'TOOL_TOKEN=${TOOL_TOKEN}\nPUBLIC_URL=https://${DOMAIN}\n# a comment\n',
    secrets: [{ key: 'TOOL_TOKEN', generate: 'hex', bytes: 32 }],
    env: [{ key: 'VOICE', default: 'edge' }],
  });
  assert.strictEqual(deploy.runtime, 'git-app');
  const { runtime, port, config } = materializeDeploy(deploy, { DOMAIN: 'tool.example.com', AGENT_NAME: 'tool' });
  assert.strictEqual(runtime, 'git-app');
  assert.strictEqual(port, 8000, 'the port is a column, as for docker-app');
  assert.strictEqual(config.GIT_REPO, 'https://example.com/tool');
  assert.strictEqual(config.GIT_REF, 'main');
  assert.strictEqual(config.HEALTHCHECK_PATH, '/health');
  assert.match(config.TOOL_TOKEN, /^[0-9a-f]{64}$/, 'generated, and a key of its own so Credentials finds it');
  assert.strictEqual(config.PUBLIC_URL, 'https://tool.example.com');
  assert.strictEqual(config.VOICE, 'edge', 'a form field the env file did not mention still reaches the container');
  assert.strictEqual(config.DOMAIN, undefined, 'what the panel knows is substituted, not configured');
  assert.strictEqual(config.AGENT_NAME, undefined);
});

test('a git-app template needs a repository', () => {
  assert.strictEqual(normalizeDeploy({ runtime: 'git-app' }), null);
});

test('the sluss template is a git-app with generated secrets, the hotel\'s provider keys and its public address', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/sluss/meta.yaml'), 'utf8'));
  const deploy = normalizeDeploy(meta.deploy);
  assert.strictEqual(deploy.runtime, 'git-app');
  assert.strictEqual(deploy.port, 8080);
  assert.strictEqual(deploy.healthcheck, '/healthz');
  const { config } = materializeDeploy(deploy, { DOMAIN: 'sluss.example.eu', AGENT_NAME: 'sluss' });
  assert.strictEqual(config.ROUTER_PUBLIC_URL, 'https://sluss.example.eu');
  assert.strictEqual(config.INJECT_PROVIDER_ENV, 'true');
  assert.strictEqual(config.ROUTER_POLICY_PATH, 'builtin:nis2-baseline');
  assert.strictEqual(config.ROUTER_ADMIN_USER, 'admin');
  assert.match(config.LOCAL_API_KEY, /^[0-9a-f]{48}$/);
  assert.strictEqual(config.ROUTER_ADMIN_PASSWORD.length, 24);
  // Optional OIDC fields are not in the env file on purpose: an unfilled
  // ${PLACEHOLDER} would reach Sluss as a literal issuer. Left empty on the
  // form they never become environment, and SSO stays off.
  assert.strictEqual(config.ROUTER_OIDC_ISSUER, undefined);
  const withSSO = materializeDeploy(deploy, { DOMAIN: 'sluss.example.eu', ROUTER_OIDC_ISSUER: 'https://login.microsoftonline.com/t/v2.0' }).config;
  assert.strictEqual(withSSO.ROUTER_OIDC_ISSUER, 'https://login.microsoftonline.com/t/v2.0');
  assert.strictEqual(config.AGENT_NAME, undefined);
});

test('the reel-studio template asks for two cores — a recording needs one for the encoder alone', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/reel-studio/meta.yaml'), 'utf8'));
  const { config } = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'reel.example.com', AGENT_NAME: 'reel' });
  assert.strictEqual(config.CPU_LIMIT, '2');
  assert.strictEqual(config.MEMORY_LIMIT_MB, '2048');
  assert.strictEqual(config.REEL_PUBLIC_BASE_URL, 'https://reel.example.com');
});

test('the agentreports template generates the password and the first agent key, and trusts Caddy for the client address', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/agentreports/meta.yaml'), 'utf8'));
  const { runtime, config } = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'reports.example.com', AGENT_NAME: 'reports' });
  assert.strictEqual(runtime, 'git-app');
  assert.ok(config.REPORTS_PASSWORD.length >= 20, 'the app refuses passwords under 20 characters');
  assert.match(config.MCP_KEYS, /^hermes:[0-9a-f]{64}$/);
  assert.strictEqual(config.PUBLIC_URL, 'https://reports.example.com');
  // Caddy works out the visitor's address and passes it on as X-Real-IP;
  // X-Forwarded-For's last entry is cloudflared or NetBird's proxy.
  assert.strictEqual(config.TRUSTED_PROXY_HEADER, 'X-Real-IP');
  assert.strictEqual(config.HEALTHCHECK_PATH, '/health');
  assert.strictEqual(config.SITE_TITLE, 'Reports');
  const named = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'r.example.com', FIRST_AGENT: 'laptop' }).config;
  assert.match(named.MCP_KEYS, /^laptop:[0-9a-f]{64}$/);
});

test('the fortnox template sends the sign-in back to its own domain and generates the agent key and start token', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/fortnox/meta.yaml'), 'utf8'));
  const { runtime, port, config } = materializeDeploy(normalizeDeploy(meta.deploy),
    { DOMAIN: 'fortnox.example.se', AGENT_NAME: 'fortnox', FORTNOX_CLIENT_ID: 'id', FORTNOX_CLIENT_SECRET: 'secret' });
  assert.strictEqual(runtime, 'git-app');
  assert.strictEqual(port, 8000);
  assert.strictEqual(config.HEALTHCHECK_PATH, '/health');
  // Fortnox matches the redirect exactly; it must be the one the instructions tell people to register.
  assert.strictEqual(config.FORTNOX_REDIRECT_URI, 'https://fortnox.example.se/oauth/callback');
  assert.strictEqual(config.PUBLIC_URL, 'https://fortnox.example.se');
  assert.match(config.MCP_KEYS, /^hermes:[0-9a-f]{64}$/);
  // The service turns sign-in off for a start token under 32 characters.
  assert.match(config.OAUTH_START_TOKEN, /^[0-9a-f]{64}$/);
  assert.match(config.LINK_SECRET, /^[0-9a-f]{64}$/);
  assert.strictEqual(config.FORTNOX_CLIENT_ID, 'id');
  assert.strictEqual(config.FORTNOX_READ_ONLY, 'false');
  assert.strictEqual(config.FORTNOX_SYNC_FROM, undefined, 'left empty, the service picks its own default');
  assert.match(meta.instructions, /oauth\/callback/);
});

test('the scan template generates the agent key and the operator token, asks for what its reader needs and is no place', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/scan/meta.yaml'), 'utf8'));
  const { runtime, port, config } = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'scan.example.se', AGENT_NAME: 'scan' });
  assert.strictEqual(runtime, 'git-app');
  assert.strictEqual(port, 8000);
  assert.strictEqual(config.HEALTHCHECK_PATH, '/health');
  // With https in PUBLIC_URL the service refuses a key sent over plain http.
  assert.strictEqual(config.PUBLIC_URL, 'https://scan.example.se');
  assert.match(config.MCP_KEYS, /^hermes:[0-9a-f]{64}$/);
  // Under 32 characters the service turns the upload page off: people's links are derived from this token.
  assert.match(config.OPERATOR_TOKEN, /^[0-9a-f]{64}$/);
  assert.match(config.LINK_SECRET, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(config.OPERATOR_TOKEN, config.LINK_SECRET);
  // The built-in OCR is why: a phone photo is read on the machine itself.
  assert.strictEqual(config.CPU_LIMIT, '2');
  assert.strictEqual(config.MEMORY_LIMIT_MB, '2048');
  assert.strictEqual(config.BIN_DAYS, '30');
  // Left empty there is no vision model, and no page picture leaves the server.
  for (const k of ['VISION_BASE_URL', 'VISION_MODEL', 'VISION_API_KEY', 'PAGE_LANG']) assert.strictEqual(config[k], undefined, k);
  const named = materializeDeploy(normalizeDeploy(meta.deploy),
    { DOMAIN: 's.example.se', FIRST_AGENT: 'anna', VISION_BASE_URL: 'https://models.example.se/v1', VISION_MODEL: 'eyes' }).config;
  assert.match(named.MCP_KEYS, /^anna:[0-9a-f]{64}$/);
  assert.strictEqual(named.VISION_BASE_URL, 'https://models.example.se/v1');
  assert.strictEqual(named.VISION_MODEL, 'eyes');
  // Through the reception every guest would hold the same key, and a box is one company's receipts.
  assert.strictEqual(meta.place, undefined);
  // The operator's token goes in a header, never in an address.
  assert.match(meta.instructions, /Authorization: Bearer <OPERATOR_TOKEN>" https:\/\/<domain>\/health\/boxes/);
  assert.doesNotMatch(meta.instructions, /health\/<OPERATOR_TOKEN>/);
  assert.match(meta.agentUse, /ledger/);
});

test('the book template generates the agent key and the operator token, stays small and is no place', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/book/meta.yaml'), 'utf8'));
  const { runtime, port, config } = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'book.example.se', AGENT_NAME: 'book' });
  assert.strictEqual(runtime, 'git-app');
  assert.strictEqual(port, 8000);
  assert.strictEqual(config.HEALTHCHECK_PATH, '/health');
  // With https in PUBLIC_URL the service refuses a key sent over plain http.
  assert.strictEqual(config.PUBLIC_URL, 'https://book.example.se');
  assert.match(config.MCP_KEYS, /^hermes:[0-9a-f]{64}$/);
  // Under 32 characters the service turns the person's page off: the links are derived from this token.
  assert.match(config.OPERATOR_TOKEN, /^[0-9a-f]{64}$/);
  assert.match(config.LINK_SECRET, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(config.OPERATOR_TOKEN, config.LINK_SECRET);
  // Python's standard library and SQLite: no reader, no model.
  assert.strictEqual(config.CPU_LIMIT, '0.5');
  assert.strictEqual(config.MEMORY_LIMIT_MB, '256');
  assert.strictEqual(config.PAGE_LANG, undefined);
  const named = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'b.example.se', FIRST_AGENT: 'anna', PAGE_LANG: 'sv' }).config;
  assert.match(named.MCP_KEYS, /^anna:[0-9a-f]{64}$/);
  assert.strictEqual(named.PAGE_LANG, 'sv');
  // A new book is a real one: no limit is opened to agents unless the form says so, and then it is passed on.
  assert.strictEqual(config.AGENT_UNLOCK, undefined);
  assert.strictEqual(config.CREATIVE_MODE, undefined);
  const test = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'b.example.se', AGENT_UNLOCK: 'main:all; alfa-ab:none', CREATIVE_MODE: 'main' }).config;
  assert.strictEqual(test.AGENT_UNLOCK, 'main:all; alfa-ab:none');
  assert.strictEqual(test.CREATIVE_MODE, 'main');
  // Through the reception every guest would hold the same key, and a book is one company's accounts.
  assert.strictEqual(meta.place, undefined);
  // The operator's token goes in a header, never in an address.
  assert.match(meta.instructions, /Authorization: Bearer <OPERATOR_TOKEN>" https:\/\/<domain>\/health\/books/);
  assert.match(meta.agentUse, /FlowWink/);
});

test('a form field keeps its example, and the example is never deployed', () => {
  const deploy = normalizeDeploy({
    runtime: 'git-app', repo: 'https://example.com/x.git',
    env: [{ key: 'SMTP_URL', placeholder: 'smtp://user@example.com:587' }, { key: 'LANG_', default: 'sv' }]
  });
  assert.deepStrictEqual(deploy.env.map(f => f.placeholder), ['smtp://user@example.com:587', '']);
  const { config } = materializeDeploy(deploy, {});
  assert.strictEqual(config.SMTP_URL, undefined);
  assert.strictEqual(config.LANG_, 'sv');
});

test('the limits chosen on the form win over the ones a template sets', () => {
  for (const deploy of [
    { runtime: 'git-app', repo: 'https://example.com/x.git', envFile: 'CPU_LIMIT=0.5\nMEMORY_LIMIT_MB=256\nA=1\n' },
    { runtime: 'docker-app', image: 'x', envFile: 'CPU_LIMIT=0.5\nMEMORY_LIMIT_MB=256\nA=1\n' }
  ].map(normalizeDeploy)) {
    const own = materializeDeploy(deploy, {}).config;
    assert.deepStrictEqual([own.MEMORY_LIMIT_MB, own.CPU_LIMIT], ['256', '0.5']);
    const chosen = materializeDeploy(deploy, { MEMORY_LIMIT_MB: '1024', CPU_LIMIT: '2' }).config;
    assert.deepStrictEqual([chosen.MEMORY_LIMIT_MB, chosen.CPU_LIMIT], ['1024', '2']);
    // Only the limits: a line of the env file is still the template's.
    assert.strictEqual(materializeDeploy(deploy, { A: '2' }).config.A, '1');
  }
});

test('the library says what a template is built from and the limits it sets', () => {
  const all = Object.fromEntries(listTemplates({}).map(t => [t.id, t]));
  assert.strictEqual(all.book.defaultImage, 'git-app');
  assert.deepStrictEqual(all.book.limits, { memoryMB: 256, cpus: 0.5 });
  assert.match(all.n8n.defaultImage, /n8n/);
  for (const t of Object.values(all)) {
    if (t.deployRuntime !== 'compose') assert.notStrictEqual(t.defaultImage, 'compose', t.id);
  }
});

test('a docker-app template generates its secrets, fills in the domain and keeps its data in a named volume', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/n8n/meta.yaml'), 'utf8'));
  const { runtime, image, port, config } = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'n8n.example.com', AGENT_NAME: 'n8n' });
  assert.strictEqual(runtime, 'docker-app');
  assert.strictEqual(image, 'docker.n8n.io/n8nio/n8n:latest');
  assert.strictEqual(port, 5678);
  assert.strictEqual(config.IMAGE, image, 'the column and the config agree');
  assert.strictEqual(config.N8N_HOST, 'n8n.example.com');
  assert.strictEqual(config.WEBHOOK_URL, 'https://n8n.example.com/');
  assert.match(config.N8N_ENCRYPTION_KEY, /^[0-9a-f]{64}$/);
  assert.strictEqual(config.GENERIC_TIMEZONE, 'Europe/Stockholm', 'an untouched field means its default');
  assert.strictEqual(config.VOLUMES, 'n8n:/home/node/.n8n', 'without it every redeploy started n8n empty');
  assert.strictEqual(config.HEALTHCHECK_PATH, '/healthz');
  assert.strictEqual(config.DOMAIN, undefined);
  const other = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'b.example.com' }).config;
  assert.notStrictEqual(other.N8N_ENCRYPTION_KEY, config.N8N_ENCRYPTION_KEY, 'two deployments never share a key');
});

test('a template can ask for named volumes, never a path on the host', () => {
  const deploy = normalizeDeploy({ runtime: 'docker-app', image: 'x', volumes: ['data:/data', '/var/run/docker.sock:/sock', '/etc:/host-etc', 'cache:/cache:ro'] });
  assert.deepStrictEqual(deploy.volumes, ['data:/data', 'cache:/cache:ro']);
});

test('every template in the library that is not an agent itself says how an agent uses it', () => {
  // The hotel takes an agent's luggage — tools an agent can use — not anything
  // with a Dockerfile (CONTRIBUTING.md, "What belongs in the library").
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const root = path.join(__dirname, '../../templates');
  const missing = [];
  for (const id of fs.readdirSync(root)) {
    const file = path.join(root, id, 'meta.yaml');
    if (id === 'custom' || !fs.existsSync(file)) continue;
    const meta = yaml.load(fs.readFileSync(file, 'utf8')) || {};
    if (!meta.deploy) continue; // a runtime: an agent, or the generic Docker/Git/Compose forms
    if (!String(meta.agentUse || '').trim()) missing.push(id);
  }
  assert.deepStrictEqual(missing, []);
});

test('a place is a path and the name of a variable, never an address or a token', () => {
  assert.deepStrictEqual(normalizePlace({ tokenEnv: 'LOBBY_API_TOKEN' }), { mcp: '/mcp', auth: 'bearer', tokenEnv: 'LOBBY_API_TOKEN' });
  assert.deepStrictEqual(normalizePlace({ mcp: '/api/mcp', auth: 'header', header: 'X-API-Key', tokenEnv: 'PAGES_KEY' }),
    { mcp: '/api/mcp', auth: 'header', tokenEnv: 'PAGES_KEY', header: 'X-API-Key' });
  assert.deepStrictEqual(normalizePlace({ auth: 'none' }), { mcp: '/mcp', auth: 'none' });
  for (const bad of [
    null, 'lobby', [],
    { mcp: 'http://169.254.169.254/latest', tokenEnv: 'T' },   // a URL would let a template aim the hotel's token anywhere
    { mcp: '//evil.example/mcp', tokenEnv: 'T' },
    { mcp: '/a/../../admin', tokenEnv: 'T' },
    { mcp: '/mcp?x=1', tokenEnv: 'T' },
    { mcp: '/mcp' },                                            // bearer with nothing to send
    { tokenEnv: 'sk-live-not-a-name' },                         // a value where a name belongs
    { auth: 'basic', tokenEnv: 'T' },
    { auth: 'header', tokenEnv: 'T' },                          // which header?
    { auth: 'header', tokenEnv: 'T', header: 'X-Hotel-Guest' }, // the reception's own
    { auth: 'header', tokenEnv: 'T', header: 'Host' },
    { auth: 'header', tokenEnv: 'T', header: 'X Bad\r\nInjected: 1' }
  ]) assert.strictEqual(normalizePlace(bad), null, JSON.stringify(bad));
});

test('the lobby template is a place: its MCP path and the variable its token is in', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/lobby/meta.yaml'), 'utf8'));
  assert.deepStrictEqual(normalizePlace(meta.place), { mcp: '/mcp', auth: 'bearer', tokenEnv: 'LOBBY_API_TOKEN' });
  // The variable it names is one the template itself generates.
  const { config } = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'lobby.example.eu', AGENT_NAME: 'lobby' });
  assert.ok(config.LOBBY_API_TOKEN && config.LOBBY_API_TOKEN.length >= 32);
  assert.match(meta.agentUse, /reception/);
});

test('the pages template is a place: every guest publishes under its own name through the reception', () => {
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/agentpages/meta.yaml'), 'utf8'));
  assert.deepStrictEqual(normalizePlace(meta.place), { mcp: '/mcp', auth: 'bearer', tokenEnv: 'HOTEL_TOKEN' });
  const { config } = materializeDeploy(normalizeDeploy(meta.deploy), { DOMAIN: 'pages.example.eu', AGENT_NAME: 'pages' });
  // Generated, and set in the container's environment, where AgentPages reads it.
  assert.ok(config.HOTEL_TOKEN && config.HOTEL_TOKEN.length >= 32);
  assert.match(meta.agentUse, /reception/);
});

test('the zeroclaw template turns pairing on and leaves an empty model key out of the environment', () => {
  // The image ships with require_pairing = false: on a public domain anyone
  // could read its config and memory (checked 2026-11-24).
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/zeroclaw/meta.yaml'), 'utf8'));
  const deploy = normalizeDeploy(meta.deploy);
  const { runtime, image, port, config } = materializeDeploy(deploy, { DOMAIN: 'zeroclaw.example.com', AGENT_NAME: 'zeroclaw' });
  assert.strictEqual(runtime, 'docker-app');
  // Not the distroless :latest, which has no shell for the Console tab.
  assert.strictEqual(image, 'ghcr.io/zeroclaw-labs/zeroclaw:debian');
  assert.strictEqual(port, 42617);
  assert.strictEqual(config.HEALTHCHECK_PATH, '/health');
  assert.strictEqual(config.VOLUMES, 'zeroclaw:/zeroclaw-data');
  assert.strictEqual(config.ZEROCLAW_gateway__require_pairing, 'true');
  // Empty on the form, it never becomes environment, which would win over a
  // key set later in the dashboard.
  assert.ok(!('ZEROCLAW_providers__models__openrouter__default__api_key' in config));
  const withKey = materializeDeploy(deploy, { DOMAIN: 'zeroclaw.example.com', ZEROCLAW_providers__models__openrouter__default__api_key: 'sk-or-example' }).config;
  assert.strictEqual(withKey.ZEROCLAW_providers__models__openrouter__default__api_key, 'sk-or-example');
});

test('the zeroclaw template raises the runtime limits a real task runs out of', () => {
  // A guest asked to build a small web app stopped at 10 tool steps, at 20
  // actions an hour, and at a context window it guessed at 32,000 tokens
  // (2026-11-25, zeroclaw-labs/zeroclaw#12014).
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const meta = yaml.load(fs.readFileSync(path.join(__dirname, '../../templates/zeroclaw/meta.yaml'), 'utf8'));
  const deploy = normalizeDeploy(meta.deploy);
  const { config } = materializeDeploy(deploy, { DOMAIN: 'zeroclaw.example.com', AGENT_NAME: 'zeroclaw' });
  assert.strictEqual(config.ZEROCLAW_runtime_profiles__default__context_compact_ratio, '0.8');
  assert.strictEqual(config.ZEROCLAW_runtime_profiles__default__max_tool_iterations, '40');
  assert.strictEqual(config.ZEROCLAW_runtime_profiles__default__max_actions_per_hour, '200');
  // web_fetch refuses .js and .css, and an unanswered approval is denied
  // after 120 s; shell still asks.
  const approved = config.ZEROCLAW_risk_profiles__default__auto_approve.split(',');
  assert.ok(approved.includes('http_request') && approved.includes('file_read'));
  assert.ok(!approved.includes('shell'));
  // Empty, the context window stays out, and ZeroClaw keeps its own guess.
  const windowKey = 'ZEROCLAW_providers__models__openrouter__default__context_window';
  assert.ok(!(windowKey in config));
  assert.strictEqual(materializeDeploy(deploy, { DOMAIN: 'zeroclaw.example.com', [windowKey]: '200000' }).config[windowKey], '200000');
});

test('every variable a docker-app or git-app template sets reaches the container', () => {
  // The ZeroClaw template's ZEROCLAW_gateway__require_pairing was stored and
  // never passed on, because the passthrough took UPPER_SNAKE keys only
  // (2026-11-24). Each key in a template's env file and form must pass it.
  const fs = require('fs'); const path = require('path'); const yaml = require('js-yaml');
  const { ENV_KEY_RE } = require('../lib/envPassthrough');
  const root = path.join(__dirname, '../../templates');
  const dropped = [];
  for (const id of fs.readdirSync(root)) {
    const file = path.join(root, id, 'meta.yaml');
    if (!fs.existsSync(file)) continue;
    const deploy = normalizeDeploy((yaml.load(fs.readFileSync(file, 'utf8')) || {}).deploy);
    if (!deploy || !['docker-app', 'git-app'].includes(deploy.runtime)) continue;
    const keys = [...deploy.env.map(f => f.key),
      ...String(deploy.envFile || '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => l.slice(0, l.indexOf('=')).trim())];
    for (const k of keys) if (!ENV_KEY_RE.test(k)) dropped.push(`${id}: ${k}`);
  }
  assert.deepStrictEqual(dropped, []);
});

test('a ZeroClaw setting reaches the container environment, the panel\'s own keys do not', () => {
  const { appendUnknownEnv } = require('../lib/envPassthrough');
  const env = appendUnknownEnv([], {
    ZEROCLAW_gateway__require_pairing: 'true',
    OPENAI_API_KEY: 'sk-example',
    domain: 'zeroclaw.example.com',
    volumes: 'zeroclaw:/zeroclaw-data',
    IMAGE: 'ghcr.io/zeroclaw-labs/zeroclaw:debian',
    EMPTY_ONE: ''
  }, ['IMAGE']);
  assert.deepStrictEqual(env, ['ZEROCLAW_gateway__require_pairing=true', 'OPENAI_API_KEY=sk-example']);
});
