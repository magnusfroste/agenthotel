// A key per guest at an LLM gateway that runs as a guest of this hotel.
//
// A provider's key used to be one key, copied into every agent: the provider
// saw one customer, a leaked key opened the account, and turning one agent off
// meant changing the key for all of them. With Sluss-lite in the hotel the
// provider keys can stay in the gateway and each agent holds a key of its own,
// made for it here at deploy and revoked when it is deleted (2026-12-26).
//
// A provider row whose gateway_agent names a guest is such a gateway. Its own
// apiKey is the panel's key, used to list and test models, and is never handed
// to an agent. The gateway's admin key is read from that guest's settings when
// it is needed and stored nowhere else.
//
// The key given to an agent is kept as it is, like a reception key: the panel
// writes it into the agent's environment again when it has gone missing.

const { slugify, effectiveBaseUrl } = require('./builtinProviders');

const TIMEOUT = 8000;
// The panel's own row in gateway_keys; an agent id is never this.
const PANEL = 'panel';
// What the key is made out to in the gateway for the panel itself. Agent names
// take no underscore, so no agent can share it.
const PANEL_TENANT = 'agenthotel_panel';

function ensureSchema(db) {
  const columns = db.prepare('PRAGMA table_info(providers)').all().map(c => c.name);
  if (!columns.includes('gateway_agent')) db.exec('ALTER TABLE providers ADD COLUMN gateway_agent TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_keys (
      agent_id TEXT NOT NULL,
      gateway_agent TEXT NOT NULL,
      key_id TEXT NOT NULL,
      key TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (agent_id, gateway_agent)
    )
  `);
}

function configOf(agent) {
  if (agent && agent.config && typeof agent.config === 'object') return agent.config;
  try { return JSON.parse((agent && agent.config) || '{}') || {}; } catch (e) { return {}; }
}

// Judged by what it holds rather than what it is called, as SkillHub is.
function isGateway(agent) {
  const config = configOf(agent);
  return String(config.SLUSS_EDITION || '').toLowerCase() === 'lite' && Boolean(config.SLUSS_ADMIN_KEY);
}

function originOf(agent) {
  return `http://agenthotel-${agent.id}:${agent.port || 8080}`;
}

function gatewayGuest(db, id) {
  const guest = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  if (!guest) throw new Error('the gateway is no longer a guest here');
  if (!isGateway(guest)) throw new Error(`${guest.name} is not running as a gateway`);
  return guest;
}

// Never puts the answer's text in an error: a gateway's reply to a mint is the
// key itself.
async function call(guest, method, path, { key, body, fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(originOf(guest) + path, {
      method,
      headers: { Authorization: `Bearer ${key || configOf(guest).SLUSS_ADMIN_KEY}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT)
    });
  } catch (err) {
    throw new Error(`${guest.name} did not answer`);
  }
  return res;
}

async function mint(db, gatewayId, tenant, fetchImpl) {
  const guest = gatewayGuest(db, gatewayId);
  const res = await call(guest, 'POST', '/router/keys/mint', { body: { tenant_id: tenant }, fetchImpl });
  if (!res.ok) throw new Error(`${guest.name} answered ${res.status} when asked for a key`);
  const made = await res.json().catch(() => ({}));
  if (!made.key || !made.key_id) throw new Error(`${guest.name} answered without a key`);
  return made;
}

function record(db, agentId, gatewayId) {
  return db.prepare('SELECT * FROM gateway_keys WHERE agent_id = ? AND gateway_agent = ?').get(agentId, gatewayId) || null;
}

// true, false, or null when the gateway could not say.
async function stillOpens(db, gatewayId, key, fetchImpl) {
  try {
    const res = await call(gatewayGuest(db, gatewayId), 'GET', '/v1/models', { key, fetchImpl });
    if (res.ok) return true;
    return res.status === 401 ? false : null;
  } catch (err) { return null; }
}

// Two deploys of one agent can ask at once; they get one key, not two.
const asking = new Map();

function keyFor(db, gatewayId, holder, tenant, fetchImpl) {
  const id = `${holder}\n${gatewayId}`;
  if (asking.has(id)) return asking.get(id);
  const work = (async () => {
    const had = record(db, holder, gatewayId);
    // Kept unless the gateway says the key is dead; not answering is not that.
    if (had && await stillOpens(db, gatewayId, had.key, fetchImpl) !== false) return had.key;
    const made = await mint(db, gatewayId, tenant, fetchImpl);
    db.prepare('INSERT OR REPLACE INTO gateway_keys (agent_id, gateway_agent, key_id, key) VALUES (?, ?, ?, ?)')
      .run(holder, gatewayId, made.key_id, made.key);
    return made.key;
  })().finally(() => asking.delete(id));
  asking.set(id, work);
  return work;
}

// The panel's own key, for listing and testing models.
const panelKey = (db, gatewayId, fetchImpl) => keyFor(db, gatewayId, PANEL, PANEL_TENANT, fetchImpl);

// What one agent's environment should say about one gateway. Returns the two
// values to set, either of them undefined to leave what is there.
//
// A key the agent has is left alone when the panel made it: revoked on the
// gateway's Keys page it stays revoked, and a redeploy does not undo that.
// Removing the variable is how an operator asks for a new one. A key the panel
// did not make is an operator's and stays too, unless the gateway refuses it:
// that is a guest imported from an export, whose key went with the old guest.
async function envFor(db, provider, agent, config, fetchImpl) {
  const slug = slugify(provider.name).toUpperCase();
  const url = effectiveBaseUrl(provider);
  const hasUrl = String(config[`${slug}_BASE_URL`] || '').trim().replace(/\/+$/, '');
  const hasKey = config[`${slug}_API_KEY`];
  // An address elsewhere is the operator's own choice, key and all.
  if (hasUrl && hasUrl !== url && !/^http:\/\/agenthotel-/.test(hasUrl)) return {};
  if (hasKey && (!hasUrl || hasUrl === url)) {
    if (record(db, agent.id, provider.gateway_agent)) return {};
    if (await stillOpens(db, provider.gateway_agent, hasKey, fetchImpl) !== false) return {};
  }
  return { baseUrl: url, apiKey: await keyFor(db, provider.gateway_agent, agent.id, agent.name, fetchImpl) };
}

// Revoke what an agent held. A gateway that does not answer keeps its row, and
// releaseGone tries again; one that is no longer here has nothing to revoke.
async function release(db, agentId, { gatewayId = null, fetchImpl } = {}) {
  let revoked = 0;
  for (const row of db.prepare('SELECT * FROM gateway_keys WHERE agent_id = ?').all(agentId)) {
    if (gatewayId && row.gateway_agent !== gatewayId) continue;
    let guest = null;
    try { guest = gatewayGuest(db, row.gateway_agent); } catch (e) { /* gone: so are its keys */ }
    if (guest) {
      try {
        const res = await call(guest, 'DELETE', `/router/keys/${encodeURIComponent(row.key_id)}`, { fetchImpl });
        if (!res.ok && res.status !== 404) throw new Error(`${guest.name} answered ${res.status}`);
        revoked++;
      } catch (err) {
        console.warn(`[Gateway] The key of ${agentId} is not revoked yet: ${err.message}`);
        continue;
      }
    }
    db.prepare('DELETE FROM gateway_keys WHERE agent_id = ? AND gateway_agent = ?').run(row.agent_id, row.gateway_agent);
  }
  return revoked;
}

// Keys of agents that are gone, whose gateway did not answer when they left.
async function releaseGone(db, fetchImpl) {
  const gone = db.prepare('SELECT DISTINCT agent_id FROM gateway_keys WHERE agent_id != ? AND agent_id NOT IN (SELECT id FROM agents)').all(PANEL);
  for (const { agent_id } of gone) await release(db, agent_id, { fetchImpl });
}

// The key the panel put into this agent for this provider, for taking it out
// again when the provider is renamed or deleted.
function injectedKey(db, provider, agentId) {
  if (!provider.gateway_agent) return provider.apiKey;
  const row = record(db, agentId, provider.gateway_agent);
  return row ? row.key : null;
}

module.exports = { ensureSchema, isGateway, originOf, panelKey, envFor, release, releaseGone, injectedKey, PANEL };
