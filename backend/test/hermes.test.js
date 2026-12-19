// The hermes runtime's own decisions: what reaches the container's environment,
// and what it is told about the tools it may use.
const { test } = require('node:test');
const assert = require('node:assert');
// The plugin opens the panel database at import to look up providers. A test
// gets its own empty one rather than the live file.
const os = require('node:os');
const path = require('node:path');
process.env.DB_PATH = path.join(os.tmpdir(), `agenthotel-test-${process.pid}.db`);
const Database = require('better-sqlite3');
new Database(process.env.DB_PATH).exec('CREATE TABLE IF NOT EXISTS providers (name TEXT, type TEXT, apiKey TEXT, baseUrl TEXT, models TEXT)');

const hermes = require('../plugins/hermes');

const envOf = (config) => Object.fromEntries(hermes.buildEnv(config).map(e => {
  const i = e.indexOf('=');
  return [e.slice(0, i), e.slice(i + 1)];
}));

test('an MCP server gets an Accept header that streamable HTTP accepts', () => {
  // Supabase's MCP server answers 406 without both media types; hermes then
  // retries over SSE, which that server does not offer, and never connects.
  const block = hermes.generateMcpBlock({ MCP_SERVERS: JSON.stringify({ s: { url: 'https://example.com/mcp' } }) });
  assert.match(block, /Accept: "application\/json, text\/event-stream"/);
});

test('an explicit header wins over the default', () => {
  const block = hermes.generateMcpBlock({ MCP_SERVERS: JSON.stringify({ s: { url: 'u', headers: { Accept: 'text/plain' } } }) });
  assert.match(block, /Accept: "text\/plain"/);
});

test('one MCP entry is the same text whether it stands alone or in the block', () => {
  // The reception's entry (lib/reception.js) is written on its own, into the
  // block a guest already has.
  const spec = { url: 'http://agenthotel-backend:8090/reception', headers: { Authorization: 'Bearer k' } };
  const entry = hermes.generateMcpEntry('hotel', spec);
  assert.strictEqual(entry, [
    '  hotel:',
    '    url: "http://agenthotel-backend:8090/reception"',
    '    headers:',
    '      Accept: "application/json, text/event-stream"',
    '      Authorization: "Bearer k"',
    '    enabled: true',
    '    timeout: 120',
    ''
  ].join('\n'));
  assert.strictEqual(hermes.generateMcpBlock({ MCP_SERVERS: JSON.stringify({ hotel: spec }) }), 'mcp_servers:\n' + entry);
  assert.strictEqual(hermes.generateMcpEntry('hotel', {}), null);
  assert.strictEqual(hermes.generateMcpEntry('hotel', null), null);
});

test('malformed MCP_SERVERS costs the tools, not the deploy', () => {
  assert.strictEqual(hermes.generateMcpBlock({ MCP_SERVERS: '{not json' }), null);
  assert.strictEqual(hermes.generateMcpBlock({}), null);
  assert.strictEqual(hermes.generateMcpBlock({ MCP_SERVERS: '{"s":{"headers":{}}}' }), null, 'a url is required');
});

test('a new agent gets the web app, one that says no keeps its answer', () => {
  assert.strictEqual(hermes.buildConfig({ name: 'a', config: {} }).HERMES_WEBAPP, 'true');
  assert.strictEqual(hermes.buildConfig({ name: 'a', config: { HERMES_WEBAPP: 'false' } }).HERMES_WEBAPP, 'false');
});

test('with the web app on, its port takes the root and the dashboard moves to /admin', () => {
  const layout = hermes.routeLayout({ HERMES_WEBAPP: 'true' }, 'a.example.com', 9119);
  assert.deepStrictEqual(layout, { rootPort: 9120, mounts: [{ prefix: '/admin', port: 9119, assetsFromReferer: true }] });
  const block = hermes.generateWebappBlock({ HERMES_WEBAPP: 'true' }, 'a.example.com');
  assert.match(block, /enabled: true/);
  assert.match(block, /host: 0\.0\.0\.0/);
  assert.match(block, /port: 9120/);
  assert.match(block, /public_url: https:\/\/a\.example\.com/);
});

test('an agent from before the web app is left exactly as it was', () => {
  assert.strictEqual(hermes.routeLayout({}, 'a.example.com', 9119), null);
  assert.strictEqual(hermes.generateWebappBlock({}, 'a.example.com'), null);
});

test('turning the web app off writes it off and gives the root back', () => {
  assert.strictEqual(hermes.routeLayout({ HERMES_WEBAPP: 'false' }, 'a.example.com', 9119), null);
  assert.match(hermes.generateWebappBlock({ HERMES_WEBAPP: 'false' }, 'a.example.com'), /enabled: false/);
});

test('with no usable domain the route and the listener agree: neither', () => {
  for (const domain of ['', null, 'localhost', '*.example.com']) {
    assert.strictEqual(hermes.routeLayout({ HERMES_WEBAPP: 'true' }, domain, 9119), null);
    assert.strictEqual(hermes.generateWebappBlock({ HERMES_WEBAPP: 'true' }, domain), null);
  }
});

test('the web app switch stays out of the container environment', () => {
  assert.strictEqual(envOf({ HERMES_WEBAPP: 'true' }).HERMES_WEBAPP, undefined);
});

test('a new agent gets its own dashboard password and signing key', () => {
  const a = hermes.buildConfig({ name: 'a', config: {} });
  const b = hermes.buildConfig({ name: 'b', config: {} });
  assert.notStrictEqual(a.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD, b.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD);
  assert.notStrictEqual(a.HERMES_DASHBOARD_BASIC_AUTH_SECRET, b.HERMES_DASHBOARD_BASIC_AUTH_SECRET);
  assert.ok(Buffer.from(a.HERMES_DASHBOARD_BASIC_AUTH_SECRET, 'base64').length >= 32);
});

test('a signing key too short is refused, with the field the operator meant', () => {
  // Nine characters here stopped hermes registering its auth provider at all,
  // reported as "no auth providers are registered".
  assert.throws(() => hermes.buildEnv({ HERMES_DASHBOARD_BASIC_AUTH_SECRET: 'berga1992' }),
    /too short[\s\S]*HERMES_DASHBOARD_BASIC_AUTH_PASSWORD/);
});

test('an agent created before signing keys existed still starts', () => {
  // No secret at all means hermes generates its own; an empty one means a key of
  // nothing. The first is the old behaviour and must survive.
  const env = envOf({});
  assert.strictEqual(env.HERMES_DASHBOARD_BASIC_AUTH_SECRET, undefined);
  assert.ok(env.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD, 'the fallback password must still be set');
});

test('the dashboard credentials are written exactly once', () => {
  // They were written twice, explicitly and again through the unknown-key
  // pass-through, which also defeated the guard above.
  const config = hermes.buildConfig({ name: 'x', config: {} });
  const env = hermes.buildEnv(config);
  for (const key of ['HERMES_DASHBOARD_BASIC_AUTH_PASSWORD', 'HERMES_DASHBOARD_BASIC_AUTH_SECRET', 'HERMES_DASHBOARD_BASIC_AUTH_USERNAME']) {
    assert.strictEqual(env.filter(e => e.startsWith(key + '=')).length, 1, `${key} appears more than once`);
  }
});

test('the model reaches the container bare, with routing left to config.yaml', () => {
  // A prefixed value makes hermes look up "openai" as a provider name and fail.
  assert.strictEqual(envOf({ HERMES_MODEL: 'openai/gpt-5.6-luna' }).HERMES_MODEL, 'gpt-5.6-luna');
});

// A model named without a prefix. This sent a GLM model running on the
// operator's own hardware to api.openai.com, and hermes — which reads the glm-
// family as Z.ai — asked for a Z.ai key for it.
const PROVIDERS = {
  DGXSPARK_BASE_URL: 'https://glm.example/v1', DGXSPARK_API_KEY: 'sk-spark', DGXSPARK_MODELS: 'glm-5.3-flash',
  OPENAI_BASE_URL: 'https://api.openai.com/v1', OPENAI_API_KEY: 'sk-proj', OPENAI_MODELS: 'gpt-4,gpt-5.6-luna',
};
const providerOf = (model, extra = {}) => {
  const block = hermes.generateConfig({ ...PROVIDERS, ...extra, HERMES_MODEL: model });
  return block ? (/provider: (\S+)/.exec(block) || [])[1] : null;
};

test('a bare model name goes to whichever provider lists it', () => {
  assert.strictEqual(providerOf('glm-5.3-flash'), 'dgxspark');
  const block = hermes.generateConfig({ ...PROVIDERS, HERMES_MODEL: 'glm-5.3-flash' });
  assert.match(block, /base_url: https:\/\/glm\.example\/v1/, 'and to that provider\'s endpoint');
  assert.match(block, /key_env: DGXSPARK_API_KEY/, 'with that provider\'s key');
});

test('a prefix and a listing agree', () => {
  assert.strictEqual(providerOf('dgxspark/glm-5.3-flash'), 'dgxspark');
});

test("a provider's own model still routes to it", () => {
  assert.strictEqual(providerOf('gpt-5.6-luna'), 'openai-api');
});

test('an unknown model keeps the old assumption', () => {
  // Nothing claims it, so the OpenAI-compatible default is as good a guess as
  // any — and the operator gets a "model not found" that names the endpoint.
  assert.strictEqual(providerOf('something-nobody-lists'), 'openai-api');
});

test('two providers listing one id is not guessed at', () => {
  // Ambiguity is the operator's to settle with a prefix.
  assert.strictEqual(providerOf('glm-5.3-flash', { OPENAI_MODELS: 'glm-5.3-flash' }), 'openai-api');
});

// ---- Model ids from proxies, and every own endpoint in the model picker ----
{
  const yaml = require('js-yaml');
  const { splitModel, ownEndpoints } = hermes._internals;
  const keys = { OPENAI_API_KEY: 'sk', OPENROUTER_API_KEY: 'or' };
  const garage = { GARAGEAI_API_KEY: 'g', GARAGEAI_BASE_URL: 'https://llm.example/v1',
    GARAGEAI_MODELS: 'garage/autoversio/deepseek/deepseek-v4.1-flash,deepseek/deepseek-v4.1-flash' };
  const dgx = { DGXSPARK_API_KEY: 'd', DGXSPARK_BASE_URL: 'https://glm.example/v1', DGXSPARK_MODELS: 'glm-5.3-flash' };

  test("a proxy's own id, written without the proxy's name, finds the proxy", () => {
    assert.deepStrictEqual(splitModel('garage/autoversio/deepseek/deepseek-v4.1-flash', { ...keys, ...garage }),
      { providerIn: 'garageai', model: 'garage/autoversio/deepseek/deepseek-v4.1-flash' });
  });

  test("an id that looks like a vendor's goes to the proxy that lists it when there is no such vendor here", () => {
    assert.deepStrictEqual(splitModel('deepseek/deepseek-v4.1-flash', { ...keys, ...garage }),
      { providerIn: 'garageai', model: 'deepseek/deepseek-v4.1-flash' });
  });

  test('a prefix the agent has always wins — every id that worked before still does', () => {
    assert.deepStrictEqual(splitModel('garageai/deepseek/deepseek-v4.1-flash', { ...keys, ...garage }),
      { providerIn: 'garageai', model: 'deepseek/deepseek-v4.1-flash' });
    assert.deepStrictEqual(splitModel('deepseek/deepseek-v4.1-flash', { ...keys, ...garage, DEEPSEEK_API_KEY: 'ds' }),
      { providerIn: 'deepseek', model: 'deepseek-v4.1-flash' }, 'with a DeepSeek key, deepseek/ means DeepSeek');
    assert.deepStrictEqual(splitModel('openai/gpt-6-sol', { ...keys, ...garage }), { providerIn: 'openai', model: 'gpt-6-sol' });
    assert.deepStrictEqual(splitModel('dgxspark/glm-5.3-flash', { ...keys, ...dgx }), { providerIn: 'dgxspark', model: 'glm-5.3-flash' });
  });

  test('a typo with nothing to match stays as written — the page warns, the panel does not guess', () => {
    assert.deepStrictEqual(splitModel('autoversi/autoversio', { ...keys, AUTOVERSIO_API_KEY: 'a', AUTOVERSIO_BASE_URL: 'https://x/v1', AUTOVERSIO_MODELS: 'autoversio' }),
      { providerIn: 'autoversi', model: 'autoversio' });
  });

  test('every own endpoint is in the picker, the default first, even when the default is OpenAI', () => {
    const cfg = { ...keys, ...garage, ...dgx, HERMES_MODEL: 'openai/gpt-6-sol' };
    const parsed = yaml.load(hermes.generateConfig(cfg));
    assert.deepStrictEqual(parsed.model, { provider: 'openai-api', default: 'gpt-6-sol', base_url: 'https://api.openai.com/v1' });
    assert.deepStrictEqual(parsed.custom_providers.map(p => p.name), ['dgxspark', 'garageai']);
    assert.strictEqual(parsed.custom_providers[1].model, 'garage/autoversio/deepseek/deepseek-v4.1-flash');

    const own = yaml.load(hermes.generateConfig({ ...cfg, HERMES_MODEL: 'garageai/deepseek/deepseek-v4.1-flash' }));
    assert.deepStrictEqual(own.model, { provider: 'garageai', default: 'deepseek/deepseek-v4.1-flash' });
    assert.deepStrictEqual(own.custom_providers.map(p => p.name), ['garageai', 'dgxspark']);
    assert.strictEqual(own.custom_providers[0].model, 'deepseek/deepseek-v4.1-flash');
    assert.strictEqual(own.custom_providers[0].key_env, 'GARAGEAI_API_KEY');
  });

  test('a keyless default endpoint is kept, and named as the model id wrote it', () => {
    const ollama = yaml.load(hermes.generateConfig({ ...keys, HERMES_MODEL: 'ollama/llama3.3', OLLAMA_BASE_URL: 'http://10.0.0.5:11434/v1' }));
    assert.deepStrictEqual(ollama.custom_providers.map(p => p.name), ['ollama']);
    const hyphen = yaml.load(hermes.generateConfig({ ...keys, ...dgx, HERMES_MODEL: 'dgx-spark/glm-5.3-flash' }));
    assert.strictEqual(hyphen.model.provider, 'dgx-spark');
    assert.deepStrictEqual(hyphen.custom_providers.map(p => p.name), ['dgx-spark']);
  });

  test('not a model provider: a stray FOO_BASE_URL, or a name hermes uses for its own', () => {
    const names = ownEndpoints({ ...keys, FOO_BASE_URL: 'https://foo.example', OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
      CUSTOM_BASE_URL: 'https://c.example', CUSTOM_API_KEY: 'c', ...dgx }).map(e => e.name);
    assert.deepStrictEqual(names, ['dgxspark']);
  });

  test('model ids with colons and slashes survive the YAML', () => {
    const cfg = { ...keys, HERMES_MODEL: 'openai/gpt-6-sol', UNSLOTH_API_KEY: 'u', UNSLOTH_BASE_URL: 'https://u.example/v1',
      UNSLOTH_MODELS: 'unsloth/Qwen3.8-Flash-Next-GGUF:UD-Q2_K_XL' };
    assert.strictEqual(yaml.load(hermes.generateConfig(cfg)).custom_providers[0].model, 'unsloth/Qwen3.8-Flash-Next-GGUF:UD-Q2_K_XL');
  });
}

test("hermes's own chat is told the provider config.yaml names, not left to guess from the model", () => {
  // mimo-v2.6-flash on a private endpoint: hermes's dashboard read the bare
  // HERMES_MODEL, found it in Xiaomi's catalogue and asked for XIAOMI_API_KEY.
  const own = envOf({
    HERMES_MODEL: 'dgxspark/mimo-v2.6-flash',
    DGXSPARK_API_KEY: 'k', DGXSPARK_BASE_URL: 'https://glm.example/v1', DGXSPARK_MODELS: 'mimo-v2.6-flash'
  });
  assert.strictEqual(own.HERMES_MODEL, 'mimo-v2.6-flash');
  assert.strictEqual(own.HERMES_TUI_PROVIDER, 'dgxspark');
  assert.match(hermes.generateConfig({
    HERMES_MODEL: 'dgxspark/mimo-v2.6-flash', DGXSPARK_BASE_URL: 'https://glm.example/v1', DGXSPARK_MODELS: 'mimo-v2.6-flash'
  }), /provider: dgxspark/);

  assert.strictEqual(envOf({ HERMES_MODEL: 'openrouter/xiaomi/mimo-v2.6-flash', OPENROUTER_API_KEY: 'k' }).HERMES_TUI_PROVIDER, 'openrouter');
  assert.strictEqual(envOf({ HERMES_MODEL: 'openai/gpt-5.6-luna', OPENAI_API_KEY: 'k' }).HERMES_TUI_PROVIDER, 'openai-api');
  // No model block written (an unknown provider with no endpoint): nothing to name.
  assert.strictEqual(envOf({ HERMES_MODEL: 'nowhere/m' }).HERMES_TUI_PROVIDER, undefined);
});

const A2A = { HERMES_A2A_PUBLIC: 'true', A2A_PORT: '9900', A2A_PEER_TOKENS: 'other:' + 'x'.repeat(64) };

test('public A2A puts calls under /a2a and the card at the domain, beside the web app', () => {
  const layout = hermes.routeLayout({ ...A2A, HERMES_WEBAPP: 'true' }, 'a.example.com', 9119);
  assert.strictEqual(layout.rootPort, 9120);
  assert.deepStrictEqual(layout.paths, [{ paths: ['/.well-known/agent-card.json', '/.well-known/agent.json'], port: 9900 }]);
  assert.deepStrictEqual(layout.mounts, [
    { prefix: '/a2a', port: 9900 },
    { prefix: '/admin', port: 9119, assetsFromReferer: true }
  ]);
});

test('public A2A without the web app keeps the dashboard at the root', () => {
  const layout = hermes.routeLayout(A2A, 'a.example.com', 9119);
  assert.strictEqual(layout.rootPort, 9119);
  assert.deepStrictEqual(layout.mounts, [{ prefix: '/a2a', port: 9900 }]);
});

test('no route to A2A unless Hermes would check a token there', () => {
  // Without a token Hermes binds loopback only: a route would only give 502.
  const { A2A_PEER_TOKENS, ...noTokens } = A2A;
  assert.strictEqual(hermes.routeLayout(noTokens, 'a.example.com', 9119), null);
  assert.ok(hermes.routeLayout({ ...noTokens, A2A_BEARER_TOKEN: 'y'.repeat(64) }, 'a.example.com', 9119));
  const { A2A_PORT, ...noPort } = A2A;
  assert.strictEqual(hermes.routeLayout(noPort, 'a.example.com', 9119), null);
  assert.strictEqual(hermes.routeLayout({ ...A2A, HERMES_A2A_PUBLIC: 'false' }, 'a.example.com', 9119), null);
  assert.strictEqual(hermes.routeLayout(A2A, '*.example.com', 9119), null);
});

test('public A2A names its public address, listens beyond loopback and is rate limited', () => {
  const env = envOf({ ...A2A, AGENTHOTEL_DOMAINS: 'a.example.com,b.example.com' });
  assert.strictEqual(env.A2A_PUBLIC_URL, 'https://a.example.com/a2a');
  assert.strictEqual(env.A2A_HOST, '0.0.0.0');
  assert.strictEqual(env.A2A_RATE_LIMIT, '20');
  assert.strictEqual(env.HERMES_A2A_PUBLIC, undefined, 'the switch stays out of the container');
});

test("the operator's own A2A values win over the defaults", () => {
  const env = envOf({ ...A2A, AGENTHOTEL_DOMAINS: 'a.example.com', A2A_PUBLIC_URL: 'https://x.example.org/agent',
    A2A_HOST: '::', A2A_RATE_LIMIT: '5' });
  assert.strictEqual(env.A2A_PUBLIC_URL, 'https://x.example.org/agent');
  assert.strictEqual(env.A2A_HOST, '::');
  assert.strictEqual(env.A2A_RATE_LIMIT, '5');
});

test('A2A inside the hotel only adds nothing to the environment', () => {
  const { HERMES_A2A_PUBLIC, ...inside } = A2A;
  const env = envOf({ ...inside, AGENTHOTEL_DOMAINS: 'a.example.com' });
  assert.strictEqual(env.A2A_PUBLIC_URL, undefined);
  assert.strictEqual(env.A2A_RATE_LIMIT, undefined);
});

test('a config without the screen value is off, and off is said out loud only when chosen', () => {
  assert.strictEqual(hermes.screenOn({}), false);
  assert.strictEqual(hermes.screenOn({ HERMES_SCREEN: 'off' }), false);
  assert.strictEqual(hermes.screenOn({ HERMES_SCREEN: 'on' }), true);
  assert.strictEqual(hermes.generateDesktopBlock({}), null);
  assert.strictEqual(hermes.generateDesktopBlock({ HERMES_SCREEN: 'off' }), 'bot_desktop:\n  auto_start: false\n');
  assert.strictEqual(hermes.generateDesktopBlock({ HERMES_SCREEN: 'on' }), 'bot_desktop:\n  auto_start: true\n  idle_stop_minutes: 15\n');
});

test('the screen install adds the packages once and cua-driver as the hermes user', () => {
  const cmd = hermes.screenInstallCommand();
  assert.match(cmd, /if ! dpkg -s tigervnc-standalone-server .*fonts-noto-color-emoji >\/dev\/null 2>&1; then/);
  assert.match(cmd, /apt-get install -y -qq --no-install-recommends tigervnc-standalone-server .*xfwm4 .*fonts-dejavu-core/);
  assert.match(cmd, /--no-install-recommends .* breeze-icon-theme librsvg2-common fonts-noto-color-emoji >/, 'dock icons and emoji draw');
  assert.match(cmd, /rm -rf \/var\/lib\/apt\/lists/);
  assert.match(cmd, /su -s \/bin\/sh hermes -c .*computer-use install/);
  assert.ok(!/sudo/.test(cmd), 'runs as root through docker exec, not through sudo');
});

test('HERMES_SCREEN is a panel setting, not something the container is given', () => {
  assert.ok(!('HERMES_SCREEN' in envOf({ HERMES_SCREEN: 'on' })));
  const field = hermes.configFields.find(f => f.key === 'HERMES_SCREEN');
  assert.deepStrictEqual(field.options, ['on', 'off']);
  assert.strictEqual(field.default, 'on');
});

test('a new guest gets the screen unless it chose off; an old guest with no value stays off', () => {
  assert.strictEqual(hermes.buildConfig({ name: 'a', config: {} }).HERMES_SCREEN, 'on');
  assert.strictEqual(hermes.buildConfig({ name: 'a', config: { HERMES_SCREEN: 'off' } }).HERMES_SCREEN, 'off');
  assert.strictEqual(hermes.screenOn({}), false);
});
