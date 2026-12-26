// Shared provider env injection for agent creation (server.js + mcp.js).
//
// Auto-inject API keys from providers, mapped by provider NAME (not type).
// Several providers share the "openai" protocol type, so matching on type
// would make OpenRouter's key clobber OpenAI's. Each canonical provider
// maps to its own env var; custom OpenAI-compatible providers (unknown
// name) fall back to the OPENAI_API_KEY/OPENAI_BASE_URL slots.
const { BUILTIN, slugify, effectiveBaseUrl, builtinFor } = require('./builtinProviders');
const gatewayKeys = require('./gatewayKeys');

// The canonical env slot per built-in provider, derived from the one registry
// so a provider added there is injected here without a second edit.
const PROVIDER_ENV_MAP = Object.fromEntries(Object.entries(BUILTIN).map(([slug, e]) =>
  [slug, { key: e.keyEnv, ...(e.baseUrlEnv ? { baseUrl: e.baseUrlEnv } : {}) }]));

// Returns a new config object with provider env vars and default models
// injected. Never mutates the input.
// The operator's pick for new agents, when it can be honoured.
//
// default_provider only chose the provider; the model under it was still
// whichever passed the probe first, in list order. With gpt-4 listed first
// under OpenAI, every new agent got gpt-4 — the operator had no way to say
// "dgxspark/glm-5.3-flash" short of typing it into each deploy form
// (2026-10-02). A whole id names both, so it is taken as written: no probe,
// because choosing it was the operator's test.
//
// Honoured only when its provider is configured with a key, since an id whose
// prefix names nothing deploys an agent that cannot start. Then the reason is
// returned instead, for the caller to log.
function pinnedDefaultModel(value, providers) {
  const id = String(value || '').trim();
  if (!id) return { model: null, reason: null };
  const at = id.indexOf('/');
  if (at < 1 || at === id.length - 1) {
    return { model: null, reason: `Default model "${id}" is not written as provider/model` };
  }
  const prefix = id.slice(0, at);
  const owner = (providers || []).find(p => slugify(p.name) === prefix && p.apiKey);
  if (!owner) {
    return { model: null, reason: `Default model "${id}" names provider "${prefix}", which has no configured key` };
  }
  return { model: id, reason: null };
}

// `agent` ({ id, name }) is who the config belongs to: a gateway in the hotel
// gives each agent a key of its own (lib/gatewayKeys.js).
async function injectProviderEnv(db, config, plugin, agent = null) {
  const finalConfig = { ...(config || {}) };

  // Agent runtimes need the provider credentials — that is what they are for.
  // Runtimes that host arbitrary images do not: a video renderer or an MCP
  // tool checked in from someone else's repository has no business holding
  // the operator's whole provider wallet. Those declare 'optional' and get
  // nothing unless the guest asks, which keeps the documented case of pointing
  // a generic OpenAI-compatible app at a provider working.
  if (plugin && plugin.providerCredentials === 'optional') {
    const wanted = String(finalConfig.INJECT_PROVIDER_ENV || '').toLowerCase();
    if (wanted !== 'true' && wanted !== '1' && wanted !== 'yes') return finalConfig;
  }

  const providers = db.prepare('SELECT * FROM providers').all();
  // Canonical providers must be handled before custom OpenAI-compatible ones.
  // Both compete for the OPENAI_* slots on a first-writer-wins basis, so with
  // plain table order a custom provider that happened to be created earlier
  // (e.g. DGX1 before OpenAI) would hijack the real OpenAI provider's slots.
  const ordered = [...providers].sort((a, b) => {
    const rank = (p) => (PROVIDER_ENV_MAP[slugify(p.name)] ? 0 : 1);
    return rank(a) - rank(b);
  });
  for (const provider of ordered) {
    const slug = slugify(provider.name);
    // Every provider also gets its own slug-based env vars (e.g. Hetzner →
    // HETZNER_API_KEY / HERTZNER_BASE_URL), so providers that don't map to a
    // canonical slot are still visible inside agents — previously a custom
    // OpenAI-compatible provider silently injected nothing whenever a real
    // OpenAI provider had already claimed the OPENAI_* slots.
    //
    // For a built-in the key is the whole of it. Its address the runtimes
    // know, and its model catalogue they carry themselves — so OPENAI_MODELS
    // was a 141-entry snapshot in every agent's environment that nothing read,
    // and OPENROUTER_BASE_URL a value no runtime looks at (2026-10-03). An own
    // endpoint is the opposite: the address is how the agent finds it, and the
    // list is how a bare model name is traced back to it.
    const slugUpper = slug.toUpperCase();
    const own = !builtinFor(provider.name);
    if (provider.gateway_agent) {
      // The gateway itself is a guest too, and needs no key to its own door.
      if (!agent || agent.id === provider.gateway_agent) continue;
      try {
        const given = await gatewayKeys.envFor(db, provider, agent, finalConfig);
        if (given.baseUrl) finalConfig[`${slugUpper}_BASE_URL`] = given.baseUrl;
        if (given.apiKey) finalConfig[`${slugUpper}_API_KEY`] = given.apiKey;
      } catch (err) {
        // The deploy goes on: the agent may use another provider, and the next
        // redeploy asks again. The panel's key is not a substitute.
        const msg = `${agent.name} got no key for ${provider.name}: ${err.message}. Redeploy it once the gateway answers`;
        console.warn(`[ProviderEnv] ${msg}`);
        try {
          db.prepare('INSERT INTO events (type, agent_id, message) VALUES (?, ?, ?)').run('provider.key', agent.id, msg);
        } catch (_) { /* event log is best-effort */ }
      }
    }
    if (slugUpper) {
      if (!provider.gateway_agent && !finalConfig[`${slugUpper}_API_KEY`] && provider.apiKey) {
        finalConfig[`${slugUpper}_API_KEY`] = provider.apiKey;
      }
      if (own && !finalConfig[`${slugUpper}_BASE_URL`] && effectiveBaseUrl(provider)) {
        finalConfig[`${slugUpper}_BASE_URL`] = effectiveBaseUrl(provider);
      }
      // The model list is the provider's, not the operator's: it is always
      // refreshed, never only filled in. Kept as first injected, an agent went
      // on with the endpoint's list from the day it was created — garageai
      // later served "garageai/auto", the agent's list did not have it, so
      // HERMES_MODEL garageai/auto was read as model "auto", which the endpoint
      // refused, on camera (hermes-research, take 25, 2026-10-18).
      if (own && provider.models) {
        try {
          const list = JSON.parse(provider.models);
          if (Array.isArray(list) && list.length) finalConfig[`${slugUpper}_MODELS`] = list.join(',');
        } catch (_) {}
      }
    }
    const mapping = PROVIDER_ENV_MAP[slug];
    if (mapping) {
      if (!finalConfig[mapping.key] && provider.apiKey) finalConfig[mapping.key] = provider.apiKey;
      // OPENAI_BASE_URL is an override slot. The built-in's address is what
      // the runtimes use when it is absent, so writing it says nothing.
    } else if (provider.type === 'openai' && provider.apiKey) {
      // Custom OpenAI-compatible provider (e.g. self-hosted vLLM, DGX1).
      // Use the OPENAI slots only if a real OpenAI provider hasn't claimed them.
      if (!finalConfig.OPENAI_API_KEY) finalConfig.OPENAI_API_KEY = provider.apiKey;
      if (!finalConfig.OPENAI_BASE_URL && effectiveBaseUrl(provider)) finalConfig.OPENAI_BASE_URL = effectiveBaseUrl(provider);
    }
  }

  // Set default model if not specified. Hermes needs a model that accepts
  // reasoning.effort; gpt-5.4 works, whereas gpt-4o rejects it.
  // Which model to default to is a question only the runtime and the
  // operator's provider can answer together: the runtime knows what it sends,
  // the provider knows what it has. A hardcoded literal guesses at both and
  // was wrong on this account twice over — first naming a model that did not
  // exist, then one that existed but was too old for the request shape.
  //
  // So the runtime declares its requirements (plugin.modelRequirements) and
  // lib/modelSelect.js probes the operator's configured models with exactly
  // those parameters, caching each verdict. Runtimes with no declaration
  // (odysseus, docker-app, compose) never reach this and are unaffected.
  const modelKey = plugin && plugin.modelConfigKey;
  if (modelKey && !finalConfig[modelKey]) {
    let pinned = '';
    try {
      pinned = db.prepare("SELECT value FROM settings WHERE key = 'default_model'").get()?.value || '';
    } catch (_) { /* settings table not ready: choose automatically */ }
    const { model, reason } = pinnedDefaultModel(pinned, providers);
    if (model) finalConfig[modelKey] = model;
    if (reason) {
      // Falling back is never silent: the operator chose a model on purpose.
      console.warn(`[ProviderEnv] ${reason} — choosing automatically`);
      try {
        db.prepare('INSERT INTO events (type, agent_id, message) VALUES (?, ?, ?)')
          .run('provider.fallback', null, `${reason} — choosing automatically`);
      } catch (_) { /* event log is best-effort */ }
    }
  }
  if (modelKey && !finalConfig[modelKey]) {
    const { selectModel } = require('./modelSelect');

    // Every configured provider is a candidate, not just the two hosted ones
    // that used to be hardcoded here. Pointing a whole fleet at a private,
    // self-hosted endpoint is the point of the product, and an operator whose
    // only provider was a private OpenAI-compatible box got no model selected
    // at all — the runtime then fell back to a literal like gpt-5.4 that such
    // an endpoint has never heard of.
    //
    // Order is deliberate and backward compatible: an explicitly chosen
    // default_provider wins, then the canonical hosted ones so existing
    // installs behave exactly as before, then anything else configured. Set
    // default_provider to a private endpoint to make it the fleet default.
    const preferred = (() => {
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key = 'default_provider'").get();
        return (row && row.value || '').toLowerCase();
      } catch (_) { return ''; }
    })();

    const rank = (name) => {
      const n = (name || '').toLowerCase();
      if (preferred && n === preferred) return 0;
      if (n === 'openai') return 1;
      if (n === 'openrouter') return 2;
      return 3;
    };

    const candidates = providers
      .filter(p => p.apiKey && (p.models || '').trim() && (p.models || '').trim() !== '[]')
      .sort((a, b) => rank(a.name) - rank(b.name) || (a.name || '').localeCompare(b.name || ''));

    for (const row of candidates) {
      // The prefix is the provider's own name, which is also how the runtimes
      // resolve it. Model ids that themselves contain a slash are fine: the
      // runtimes split on the FIRST one, so "unsloth/unsloth/Qwen3.8-GGUF"
      // resolves to provider "unsloth", model "unsloth/Qwen3.8-GGUF".
      const prefix = slugify(row.name) || (row.name || '').toLowerCase();
      let chosen = null;
      try {
        chosen = await selectModel(db, row, plugin.name || modelKey, plugin.modelRequirements, plugin.minContextTokens, plugin.fallbackModel);
      } catch (err) {
        console.warn(`[ProviderEnv] Model selection failed for ${row.name}: ${err.message}`);
      }
      if (chosen) {
        finalConfig[modelKey] = `${prefix}/${chosen}`;
        // Falling through from a named default_provider to a different one is
        // never a detail. Someone who points the fleet at private hardware does
        // it so the traffic stays there; quietly routing it to a hosted API
        // instead is the one failure they must not discover later. Say it.
        if (preferred && (row.name || '').toLowerCase() !== preferred) {
          const msg = `Default provider "${preferred}" could not serve a model — using ${row.name} instead`;
          console.warn(`[ProviderEnv] ${msg}`);
          try {
            db.prepare('INSERT INTO events (type, agent_id, message) VALUES (?, ?, ?)')
              .run('provider.fallback', null, msg);
          } catch (_) { /* event log is best-effort */ }
        }
        break;
      }
      console.warn(`[ProviderEnv] No ${row.name} model satisfied ${plugin.name || modelKey}`);
    }

    // Nothing configured passed: keep the runtime's literal so a deploy still
    // produces a usable config rather than an agent with no model at all.
    if (!finalConfig[modelKey] && plugin.fallbackModel) {
      const host = candidates.length ? slugify(candidates[0].name) : 'openai';
      finalConfig[modelKey] = `${host}/${plugin.fallbackModel}`;
    }
  }

  return finalConfig;
}

// Rows a built-in used to leave in an agent's config and nothing reads:
// <SLUG>_MODELS always, and <SLUG>_BASE_URL when it is just the provider's
// own address. A base URL that differs is an operator's proxy and stays.
// Returns the keys to drop; the caller decides what to do about them.
function builtinLeftovers(config) {
  const out = [];
  for (const [key, value] of Object.entries(config || {})) {
    const m = /^([A-Z0-9]+)_(MODELS|BASE_URL)$/.exec(key);
    if (!m) continue;
    const entry = BUILTIN[m[1].toLowerCase()];
    if (!entry) continue;
    if (m[2] === 'MODELS') out.push(key);
    else if (String(value || '').trim().replace(/\/+$/, '') === entry.baseUrl) out.push(key);
  }
  return out;
}

// The env vars a provider put into an agent, taken out again — for when the
// provider is renamed or deleted. Injection only ever adds, so renaming "api"
// to "garageai" left API_API_KEY / API_BASE_URL / API_MODELS in every agent
// for good, beside the new GARAGEAI_* ones, and Hermes listed both (2026-10-16).
// Only values that are still what the panel injected are removed: a key the
// operator typed into an agent by hand under the same name stays.
function withoutProviderEnv(config, provider) {
  const out = { ...(config || {}) };
  const slugUpper = slugify(provider && provider.name).toUpperCase();
  if (!slugUpper) return out;
  let models = null;
  try {
    const list = JSON.parse(provider.models || '[]');
    if (Array.isArray(list) && list.length) models = list.join(',');
  } catch (_) {}
  const injected = {
    [`${slugUpper}_API_KEY`]: provider.apiKey || null,
    [`${slugUpper}_BASE_URL`]: effectiveBaseUrl(provider) || null,
    [`${slugUpper}_MODELS`]: models
  };
  for (const [key, value] of Object.entries(injected)) {
    if (value != null && out[key] === value) delete out[key];
  }
  // The model list is refreshed after injection, so it rarely still matches;
  // once its address is gone it describes an endpoint the agent no longer has.
  const modelsKey = `${slugUpper}_MODELS`;
  if (modelsKey in out && !(`${slugUpper}_BASE_URL` in out) && (config || {})[`${slugUpper}_BASE_URL`] !== undefined) delete out[modelsKey];
  return out;
}

module.exports = { injectProviderEnv, pinnedDefaultModel, builtinLeftovers, withoutProviderEnv, PROVIDER_ENV_MAP };
