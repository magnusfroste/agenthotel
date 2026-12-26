// A key per agent at a gateway that is a guest of the hotel.
const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const keys = require('../lib/gatewayKeys');
const { injectProviderEnv, withoutProviderEnv } = require('../lib/providerEnv');

const GW = 'git-app-sluss-1';
const URL_ = `http://agenthotel-${GW}:8080/v1`;
const ADMIN = 'admin-key-of-the-gateway';
const plugin = { name: 'test', providerCredentials: 'required' };
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

// Sluss-lite's key API, as it answers.
function gateway() {
  const g = { live: new Map(), minted: [], calls: [], down: false };
  global.fetch = async (url, opts = {}) => {
    const { method = 'GET' } = opts;
    const path = String(url).replace(`http://agenthotel-${GW}:8080`, '');
    const bearer = opts.headers.Authorization.slice(7);
    g.calls.push(`${method} ${path}`);
    if (g.down) throw new Error('connect ECONNREFUSED');
    const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (path === '/v1/models') return answer([...g.live.values()].includes(bearer) ? 200 : 401, { data: [] });
    if (bearer !== ADMIN) return answer(401, {});
    if (path === '/router/keys/mint') {
      const n = g.minted.length + 1;
      g.minted.push(JSON.parse(opts.body).tenant_id);
      g.live.set(`key_${n}`, `tk_${n}`);
      return answer(201, { key_id: `key_${n}`, key: `tk_${n}` });
    }
    const id = decodeURIComponent(path.split('/').pop());
    return answer(method === 'DELETE' && g.live.delete(id) ? 200 : 404, {});
  };
  return g;
}

function hotel({ linked = true } = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE providers (id TEXT, name TEXT, type TEXT, baseUrl TEXT, apiKey TEXT, models TEXT)');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, type TEXT, agent_id TEXT, message TEXT)');
  db.exec('CREATE TABLE agents (id TEXT, name TEXT, port INTEGER, config TEXT)');
  keys.ensureSchema(db);
  db.prepare('INSERT INTO agents VALUES (?,?,?,?)').run(GW, 'sluss', 8080, JSON.stringify({ SLUSS_EDITION: 'lite', SLUSS_ADMIN_KEY: ADMIN }));
  for (const n of ['bo', 'ada']) db.prepare('INSERT INTO agents VALUES (?,?,?,?)').run(`hermes-${n}`, n, 9119, '{}');
  db.prepare('INSERT INTO providers (id,name,type,baseUrl,apiKey,models,gateway_agent) VALUES (?,?,?,?,?,?,?)')
    .run('p1', 'sluss', 'own', URL_, 'the-panels-key', '["autoversio-auto"]', linked ? GW : null);
  return db;
}
const bo = { id: 'hermes-bo', name: 'bo' };
const ada = { id: 'hermes-ada', name: 'ada' };

test('each agent gets a key of its own, and never the panel\'s', async () => {
  const db = hotel(), g = gateway();
  const a = await injectProviderEnv(db, {}, plugin, bo);
  const b = await injectProviderEnv(db, {}, plugin, ada);
  assert.strictEqual(a.SLUSS_API_KEY, 'tk_1');
  assert.strictEqual(b.SLUSS_API_KEY, 'tk_2');
  assert.deepStrictEqual(g.minted, ['bo', 'ada']);
  assert.strictEqual(a.SLUSS_BASE_URL, URL_);
  assert.strictEqual(a.SLUSS_MODELS, 'autoversio-auto');
  assert.ok(!JSON.stringify([a, b]).includes('the-panels-key'));
  assert.ok(!JSON.stringify([a, b]).includes(ADMIN));
});

test('a provider that is not a gateway still hands over its one key', async () => {
  const db = hotel({ linked: false }), g = gateway();
  assert.strictEqual((await injectProviderEnv(db, {}, plugin, bo)).SLUSS_API_KEY, 'the-panels-key');
  assert.deepStrictEqual(g.calls, []);
});

test('a redeploy keeps the key, also one revoked in the gateway', async () => {
  const db = hotel(), g = gateway();
  const first = await injectProviderEnv(db, {}, plugin, bo);
  g.live.clear();
  assert.strictEqual((await injectProviderEnv(db, first, plugin, bo)).SLUSS_API_KEY, 'tk_1');
  assert.strictEqual(g.minted.length, 1);
});

test('a variable that went missing gets its key back, or a new one if that was revoked', async () => {
  const db = hotel(), g = gateway();
  await injectProviderEnv(db, {}, plugin, bo);
  assert.strictEqual((await injectProviderEnv(db, {}, plugin, bo)).SLUSS_API_KEY, 'tk_1');
  g.live.clear();
  assert.strictEqual((await injectProviderEnv(db, {}, plugin, bo)).SLUSS_API_KEY, 'tk_2');
});

test('a key an operator made by hand stays while it works; a dead one from an export is replaced', async () => {
  const db = hotel(), g = gateway();
  g.live.set('key_hand', 'tk_hand');
  assert.strictEqual((await injectProviderEnv(db, { SLUSS_API_KEY: 'tk_hand', SLUSS_BASE_URL: URL_ }, plugin, bo)).SLUSS_API_KEY, 'tk_hand');
  assert.deepStrictEqual(g.minted, []);
  assert.strictEqual((await injectProviderEnv(db, { SLUSS_API_KEY: 'tk_old', SLUSS_BASE_URL: URL_ }, plugin, ada)).SLUSS_API_KEY, 'tk_1');
});

test('an agent follows the gateway to its new address, but an address elsewhere is left alone', async () => {
  const db = hotel(); gateway();
  const moved = await injectProviderEnv(db, { SLUSS_API_KEY: 'tk_x', SLUSS_BASE_URL: 'http://agenthotel-git-app-sluss-0:8080/v1' }, plugin, bo);
  assert.strictEqual(moved.SLUSS_BASE_URL, URL_);
  assert.strictEqual(moved.SLUSS_API_KEY, 'tk_1');
  const mine = await injectProviderEnv(db, { SLUSS_API_KEY: 'mine', SLUSS_BASE_URL: 'https://sluss.example.se/v1' }, plugin, ada);
  assert.strictEqual(mine.SLUSS_API_KEY, 'mine');
  assert.strictEqual(mine.SLUSS_BASE_URL, 'https://sluss.example.se/v1');
});

test('a gateway that does not answer neither stops the deploy nor gives out the panel\'s key', async () => {
  const db = hotel(), g = gateway();
  g.down = true;
  const env = await injectProviderEnv(db, {}, plugin, bo);
  assert.strictEqual(env.SLUSS_API_KEY, undefined);
  assert.match(db.prepare('SELECT message FROM events').get().message, /bo got no key for sluss: sluss did not answer/);
  g.down = false;
  assert.strictEqual((await injectProviderEnv(db, env, plugin, bo)).SLUSS_API_KEY, 'tk_1');
});

test('the gateway gets no key to itself, and a guest without provider keys none either', async () => {
  const db = hotel(), g = gateway();
  assert.strictEqual((await injectProviderEnv(db, {}, plugin, { id: GW, name: 'sluss' })).SLUSS_API_KEY, undefined);
  assert.strictEqual((await injectProviderEnv(db, {}, { providerCredentials: 'optional' }, bo)).SLUSS_API_KEY, undefined);
  assert.strictEqual((await injectProviderEnv(db, {}, plugin)).SLUSS_API_KEY, undefined);
  assert.deepStrictEqual(g.calls, []);
});

test('two deploys at once make one key', async () => {
  const db = hotel(), g = gateway();
  const [a, b] = await Promise.all([injectProviderEnv(db, {}, plugin, bo), injectProviderEnv(db, {}, plugin, bo)]);
  assert.strictEqual(a.SLUSS_API_KEY, b.SLUSS_API_KEY);
  assert.strictEqual(g.minted.length, 1);
});

test('a deleted agent\'s key is revoked, later if the gateway was down', async () => {
  const db = hotel(), g = gateway();
  await injectProviderEnv(db, {}, plugin, bo);
  await injectProviderEnv(db, {}, plugin, ada);
  await keys.panelKey(db, GW);
  db.prepare("DELETE FROM agents WHERE id = 'hermes-bo'").run();
  g.down = true;
  await keys.release(db, 'hermes-bo');
  assert.strictEqual(g.live.size, 3);
  g.down = false;
  await keys.releaseGone(db);
  assert.deepStrictEqual([...g.live.values()], ['tk_2', 'tk_3']);
});

test('taking the provider out of an agent takes the agent\'s own key', async () => {
  const db = hotel(); gateway();
  const env = await injectProviderEnv(db, { KEEP: '1' }, plugin, bo);
  const row = db.prepare('SELECT * FROM providers').get();
  assert.deepStrictEqual(withoutProviderEnv(env, { ...row, apiKey: keys.injectedKey(db, row, bo.id) }), { KEEP: '1' });
});

test('an error never carries what the gateway answered', async () => {
  const db = hotel();
  global.fetch = async () => ({ ok: false, status: 500, json: async () => ({ key: 'tk_secret' }), text: async () => 'tk_secret' });
  await assert.rejects(keys.panelKey(db, GW), err => /answered 500/.test(err.message) && !err.message.includes('tk_secret'));
});
