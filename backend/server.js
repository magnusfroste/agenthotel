require('dotenv').config();
const express = require('express');
const cors = require('cors');
const expressWs = require('express-ws');
const Database = require('better-sqlite3');
const Docker = require('dockerode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { packContext } = require('./lib/buildContext');
const archiver = require('archiver');
const { PassThrough } = require('stream');
const { pipeline } = require('stream/promises');
// Node tries each address of a name for 250 ms before moving to the next
// (happy eyeballs). In this container IPv6 fails at once, and on a Contabo host
// about one IPv4 connect in three to Cloudflare took ~300 ms (2026-10-29): two
// slow IPv4 attempts and the whole request died in 0.5 s with ETIMEDOUT and an
// empty message. Pulling an agent from a hotel behind Cloudflare failed three
// times in a row that way, on a ticket that was fine. A second per address
// still moves past a dead one quickly.
require('net').setDefaultAutoSelectFamilyAttemptTimeout(1000);
const { injectProviderEnv } = require('./lib/providerEnv');
const gatewayKeys = require('./lib/gatewayKeys');
const { execInAgent, execAndWait } = require('./lib/agentExec');
const { containerNameFor } = require('./lib/containerFor');
const { demuxDockerBuffer } = require('./lib/demux');
const { openExportZip } = require('./lib/exportZip');
const { domainProblem } = require('./lib/domainName');
const guestDomain = require('./lib/guestDomain');
const { createDomainCheck } = require('./lib/domainCheck');
const { timeZoneProblem } = require('./lib/timeZone');
const containerRuntime = require('./lib/containerRuntime');
const { resolvePidsLimit, parsePids, MIN_PIDS } = require('./lib/pidsLimit');
const volumeTar = require('./lib/volumeTar');
const netbirdPublish = require('./lib/netbirdPublish');
const { sendNotification, anyChannelConfigured } = require('./lib/notify');
const { listTemplates, getTemplate, saveTemplate, deleteTemplate, materializeDeploy } = require('./lib/templates');
const { caddyFetch, caddySet } = require('./lib/caddyAdmin');
const httpsRedirect = require('./lib/httpsRedirect');
const { buildGuestRoute, routeUpstream } = require('./lib/guestRoute');
const onDemandTls = require('./lib/onDemandTls');
const { evaluateHealth } = require('./lib/agentHealth');
const deploys = require('./lib/deploysInFlight');
const { execFile, execFileSync, spawn } = require('child_process');

const app = express();
expressWs(app);
app.use(cors());
// Generous body limit: instance import files embed agent configs (incl.
// docker-compose files) and can be sizeable.
app.use(express.json({ limit: '10mb' }));

const { clientIp, hit: rateHit, reset: rateReset, refreshProxies } = require('./lib/rateLimit');
// Which peers are Caddy and the tunnel, so their forwarding headers — and only
// theirs — are believed. Containers get new addresses when recreated.
refreshProxies().catch(() => {});
setInterval(() => refreshProxies().catch(() => {}), 60 * 1000).unref();


// Ten failures in fifteen minutes, per address. A person who has forgotten which
// password they chose gets several tries; a script gets nowhere. Deliberately not
// configurable: an installation that turns this down is one nobody meant to.
const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function rateLimitSetting(key, fallback) {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row?.value ?? fallback;
  } catch (err) {
    return fallback; // settings table not ready yet (first boot)
  }
}

// Caddy asks here before it gets a certificate for a name under a guest's
// wildcard (lib/onDemandTls.js). Outside /api on purpose: the panel's public
// route forwards only /api/* and /mcp to this process, so the one way in is
// Caddy's own loopback server. 200 means yes, anything else means no.
app.get(onDemandTls.ASK_PATH, async (req, res) => {
  const host = String(req.query.domain || '');
  try {
    const guests = [];
    for (const agent of db.prepare("SELECT id, domain, port, runtime, config FROM agents WHERE domain IS NOT NULL AND domain != ''").all()) {
      let config = {};
      try { config = JSON.parse(agent.config || '{}'); } catch (e) { continue; }
      const wildcards = parseDomainAliases(config, agent.domain).filter(h => h.startsWith('*.'));
      if (wildcards.length) guests.push({ ...agent, config, wildcards });
    }
    const guest = onDemandTls.guestForHost(host, guests);
    if (!guest) return res.status(403).end();
    const plugin = runtimes[guest.runtime];
    let container = `agenthotel-${guest.id}`;
    let port = guest.port || plugin?.defaultPort;
    if (composeManaged(guest.runtime) && typeof plugin?.routeTarget === 'function') {
      const target = plugin.routeTarget(guest.id, guest.config);
      if (!target) return res.status(403).end();
      container = target.container;
      port = target.port;
    }
    const serves = await onDemandTls.guestServes(host, container, port);
    if (serves) console.log(`[TLS] On-demand certificate allowed for ${host} (${guest.id})`);
    res.status(serves ? 200 : 403).end();
  } catch (err) {
    console.error(`[TLS] Ask for ${host} failed: ${err.message}`);
    res.status(403).end();
  }
});

// The general ceiling. Counted per address across the API, skipping the login
// route, which has its own and stricter rule below.
app.use('/api', (req, res, next) => {
  if (rateLimitSetting('rate_limit_enabled', 'true') !== 'true') return next();
  // Only the login route is exempt, and only because its own rule is stricter.
  // /setup is an unauthenticated write and belongs under the ceiling like the rest.
  if (req.path === '/login') return next();
  const limit = parseInt(rateLimitSetting('rate_limit_requests', '600')) || 600;
  const result = rateHit('api', clientIp(req), limit, 60 * 1000);
  if (result.allowed) return next();
  res.set('Retry-After', String(result.retryAfter));
  res.status(429).json({ error: `Too many requests — try again in ${result.retryAfter}s` });
});

const docker = new Docker({ socketPath: '/var/run/docker.sock' });
const db = new Database(process.env.DB_PATH || '/data/agenthotel.db');
// WAL: readers (UI polling, MCP) don't block behind writers (uptime checks,
// event logging) — matters once many agents share the database.
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    runtime TEXT NOT NULL,
    domain TEXT UNIQUE,
    image TEXT NOT NULL,
    port INTEGER NOT NULL,
    status TEXT DEFAULT 'creating',
    config TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    baseUrl TEXT,
    apiKey TEXT,
    models TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
gatewayKeys.ensureSchema(db);
const sessions = require('./lib/sessions');
const acpBridge = require('./lib/acpBridge');
// Every deploy's row and full log (lib/deployLog.js). A deploy a restart cut
// off is closed as interrupted before anything new is queued.
const deployLog = require('./lib/deployLog').createDeployLog(db, path.dirname(process.env.DB_PATH || '/data/agenthotel.db'));
deployLog.teeConsole();
const transfers = require('./lib/transfers');
transfers.init(db);
const { fetchToFile } = require('./lib/fetchToFile');
const importJobs = new Map(); // import-from jobs, by id
// Uploaded imports and exports running now, by a random key: with the pulls
// in importJobs, the moves an upgrade must not cut off (lib/upgradeGuard.js).
const movesInFlight = new Map();
function trackMove(move) {
  const key = crypto.randomBytes(6).toString('hex');
  movesInFlight.set(key, { ...move, startedAt: Date.now() });
  return () => movesInFlight.delete(key);
}
function movesRunning() {
  const pulls = [...importJobs.values()].filter(j => !j.finishedAt)
    .map(j => ({ kind: 'pull', from: j.from, bytes: j.bytes, total: j.total, startedAt: j.startedAt }));
  return [...pulls, ...movesInFlight.values()];
}
{ const n = deployLog.interruptStale(); if (n) console.log(`[Deploys] ${n} deploy(s) interrupted by the restart marked as such`); }
sessions.init(db);
// Expired sessions cost nothing but rows; sweep hourly.
setInterval(() => { try { sessions.purgeExpired(db); } catch (e) {} }, 60 * 60 * 1000).unref?.();

// Rate limiting was a setting nothing read: every panel carries
// rate_limit_enabled = 'false' from a default written before the code existed.
// Nobody chose it, so it is turned on once at startup rather than left off on
// every installation that already exists. Turning it off afterwards is a real
// choice, and that one is kept.
try {
  const migrated = db.prepare("SELECT value FROM settings WHERE key = 'rate_limit_migrated'").get();
  if (!migrated) {
    db.prepare("INSERT INTO settings (key, value) VALUES ('rate_limit_migrated', '1')").run();
    const before = db.prepare("SELECT value FROM settings WHERE key = 'rate_limit_enabled'").get()?.value;
    db.prepare("UPDATE settings SET value = 'true' WHERE key = 'rate_limit_enabled' AND value = 'false'").run();
    db.prepare("UPDATE settings SET value = '600' WHERE key = 'rate_limit_requests' AND value = '100'").run();
    if (before === 'false') console.log('[Security] Rate limiting enabled (the setting existed but nothing read it)');
  }
} catch (err) {
  console.error('[Security] Could not enable rate limiting:', err.message);
}


db.exec(`
  CREATE TABLE IF NOT EXISTS cleanup_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    executed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    success INTEGER NOT NULL,
    containers_deleted INTEGER DEFAULT 0,
    images_deleted INTEGER DEFAULT 0,
    networks_deleted INTEGER DEFAULT 0,
    volumes_deleted INTEGER DEFAULT 0,
    space_reclaimed INTEGER DEFAULT 0,
    error TEXT
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts DATETIME DEFAULT CURRENT_TIMESTAMP,
    type TEXT NOT NULL,
    agent_id TEXT,
    message TEXT
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS uptime_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    checked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    ok INTEGER NOT NULL,
    status_code INTEGER,
    latency_ms INTEGER
  )
`);
// The dashboard sums the last day of probes for every guest at once; without
// this it read the whole week's table (2026-11-24).
db.exec('CREATE INDEX IF NOT EXISTS idx_uptime_checks_time ON uptime_checks(checked_at, agent_id, ok)');

// Lightweight activity log, shown in the System page "Recent Activity" card.
// agent_id may outlive the agent row (deleted agents) — query with LEFT JOIN.
function logEvent(type, agentId, message) {
  try {
    db.prepare('INSERT INTO events (type, agent_id, message) VALUES (?, ?, ?)')
      .run(type, agentId || null, message);
  } catch (err) {
    console.error('Failed to log event:', err.message);
  }
}

// Rows from before built-ins had fixed addresses: whatever URL they stored,
// requests now go to the provider's own. Saying so once in the event log is
// owed to anyone who had pointed "OpenAI" at a proxy — rename it to keep that.
try {
  for (const p of db.prepare('SELECT id, name, baseUrl FROM providers').all()) {
    const entry = require('./lib/builtinProviders').builtinFor(p.name);
    if (!entry) continue;
    const stored = String(p.baseUrl || '').trim().replace(/\/+$/, '');
    if (stored && stored !== entry.baseUrl) {
      logEvent('providers.builtin', null, `${p.name} is a built-in provider and now uses ${entry.baseUrl} (was ${stored}). Add it under another name to keep a custom address.`);
    }
    db.prepare("UPDATE providers SET baseUrl = ?, type = 'builtin' WHERE id = ?").run(entry.baseUrl, p.id);
  }
} catch (err) {
  console.error('[Providers] Could not normalise built-in providers:', err.message);
}

// Agents deployed before built-ins handed over only their key still carry
// OPENAI_MODELS and friends in their config — rows nothing reads, shown on the
// Environment tab as if they meant something. Drop them once. The running
// container keeps its environment until the next redeploy, which is fine: the
// values were never used there either.
try {
  const { builtinLeftovers } = require('./lib/providerEnv');
  for (const a of db.prepare('SELECT id, name, config FROM agents').all()) {
    const config = JSON.parse(a.config || '{}');
    const gone = builtinLeftovers(config);
    if (!gone.length) continue;
    for (const k of gone) delete config[k];
    db.prepare('UPDATE agents SET config = ? WHERE id = ?').run(JSON.stringify(config), a.id);
    logEvent('providers.cleanup', a.id, `${a.name}: removed ${gone.join(', ')} — values a built-in provider no longer hands out, and nothing read`);
  }
} catch (err) {
  console.error('[Providers] Could not remove built-in leftovers:', err.message);
}

// A Hermes agent created before per-agent passwords serves its dashboard — a
// chat with an agent that runs shell commands — on a public domain, behind
// admin / agenthotel: a password printed in this repository. Give each one
// its own, in its config where Credentials shows it. The running container
// keeps the old one until its next redeploy, and the event log says so,
// because restarting someone's agents unasked is not the panel's call.
try {
  const stale = db.prepare("SELECT id, name, config FROM agents WHERE runtime = 'hermes'").all()
    .filter(a => {
      const c = JSON.parse(a.config || '{}');
      return !c.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD && !c.HERMES_DASHBOARD_PASSWORD;
    });
  for (const a of stale) {
    const c = JSON.parse(a.config || '{}');
    c.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD = crypto.randomBytes(12).toString('base64url');
    db.prepare('UPDATE agents SET config = ? WHERE id = ?').run(JSON.stringify(c), a.id);
    logEvent('security.password', a.id, `${a.name}: its dashboard used the default password. A new one is under Credentials — redeploy the agent to apply it.`);
    console.log(`[Security] ${a.name}: generated a dashboard password to replace the default; redeploy to apply`);
  }
} catch (err) {
  console.error('[Security] Could not replace default dashboard passwords:', err.message);
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
}

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function isSetup() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_email');
  return !!row;
}

function requireAuth(req, res, next) {
  const headerToken = req.headers.authorization?.replace('Bearer ', '');
  const queryToken = req.query?.token;
  const token = headerToken || queryToken;
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  // The static panel token (API and MCP clients) or a live browser session.
  if (!sessions.verify(db, token)) return res.status(401).json({ error: 'Invalid or expired token' });
  req.authToken = token;
  next();
}

// Host command execution: the backend runs with pid: host + CAP_SYS_ADMIN
// (see docker-compose.yml) so it can nsenter into PID 1's namespaces and run
// commands on the VPS host. This adds no real privilege — the mounted
// /var/run/docker.sock already grants host-root equivalence.
// Checked once and cached; falls back to container-local exec when unavailable.
let hostExecChecked = null;
function hostExecAvailable() {
  if (hostExecChecked === null) {
    try {
      execFileSync('nsenter', ['-t', '1', '-m', 'true'], { stdio: 'ignore' });
      hostExecChecked = true;
    } catch (err) {
      hostExecChecked = false;
    }
    console.log(`[Host Exec] nsenter into host namespaces ${hostExecChecked ? 'available' : 'NOT available — console commands will run inside the container'}`);
  }
  return hostExecChecked;
}

// nsenter arguments that drop a command into PID 1's namespaces, i.e. onto the
// host. Everything after these is the command to run.
// -C matters as much as the rest: without the host's cgroup namespace, a
// process lands in the host's mount namespace while still belonging to the
// PANEL container's cgroup. It can then see /sys/fs/cgroup but not move out of
// it, so `docker compose up -d` recreating the backend kills the very script
// performing the upgrade — which is exactly how an upgrade died half-way,
// leaving the old container stopped and the new one merely Created.
const HOST_NS_ARGS = ['-t', '1', '-m', '-u', '-i', '-n', '-p', '-C', '--'];

// Single-quote a value for safe interpolation into a /bin/sh command string.
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Login shell to use on the host: bash if present, sh otherwise. Cached.
let hostShellChecked = null;
function hostShell() {
  if (hostShellChecked === null) {
    try {
      execFileSync('nsenter', ['-t', '1', '-m', '--', '/bin/sh', '-c', 'test -x /bin/bash'], { stdio: 'ignore' });
      hostShellChecked = '/bin/bash';
    } catch (err) {
      hostShellChecked = '/bin/sh';
    }
  }
  return hostShellChecked;
}

const setupCode = require('./lib/setupCode');
const SETUP_CODE_FILE = path.join(path.dirname(process.env.DB_PATH || '/data/agenthotel.db'), 'setup-code');

app.get('/api/setup', (req, res) => {
  res.json({ configured: isSetup(), codeRequired: !isSetup() });
});

app.post('/api/setup', (req, res) => {
  if (isSetup()) return res.status(400).json({ error: 'Already configured' });
  // The code has ~98 bits and cannot be guessed, but a wall costs nothing and
  // keeps a scanner from spending the night trying.
  const ip = clientIp(req);
  const attempt = rateHit('setup', ip, LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS);
  if (!attempt.allowed) {
    res.set('Retry-After', String(attempt.retryAfter));
    return res.status(429).json({ error: `Too many attempts — try again in ${Math.ceil(attempt.retryAfter / 60)} min` });
  }
  const { email, password } = req.body;
  if (!setupCode.matches(db, req.body?.setupCode)) {
    return res.status(403).json({ error: 'Wrong setup code. Run `agenthotel setup-code` on the server to see it.' });
  }
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);
  const token = generateToken();

  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin_email', email);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin_password_hash', hash);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin_password_salt', salt);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('auth_token', token);
  setupCode.clear(db, SETUP_CODE_FILE);
  rateReset('setup', ip);
  logEvent('auth.setup', null, `Admin account created from ${ip}`);

  res.json({ token, email });
});

app.post('/api/login', (req, res) => {
  if (!isSetup()) return res.status(400).json({ error: 'Not configured yet' });
  const ip = clientIp(req);

  // Counted on failure only, so an open tab refreshing its session never walks
  // into the wall. The window does not extend on a blocked attempt either —
  // otherwise an attacker keeping the pressure on would lock the owner out
  // indefinitely, which is the attack rather than the defence.
  const seen = rateHit('login-check', ip, LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS);
  if (!seen.allowed) {
    res.set('Retry-After', String(seen.retryAfter));
    return res.status(429).json({ error: `Too many failed attempts — try again in ${Math.ceil(seen.retryAfter / 60)} min` });
  }
  rateReset('login-check', ip);

  const { email, password } = req.body;
  const storedEmail = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_email');
  const storedHash = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_password_hash');
  const storedSalt = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_password_salt');

  const fail = () => {
    const state = rateHit('login', ip, LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS);
    // Say it once, when the wall goes up — an operator locked out of their own
    // panel should be told why, and a burst of failures from an address nobody
    // recognises is worth seeing in the log even when it fails.
    if (!state.allowed) {
      const msg = `Login blocked for ${ip} after ${LOGIN_MAX_FAILURES} failed attempts`;
      logEvent('auth.blocked', null, msg);
      sendNotification(db, `AgentHotel: ${msg}`).catch(() => {});
      res.set('Retry-After', String(state.retryAfter));
      return res.status(429).json({ error: `Too many failed attempts — try again in ${Math.ceil(state.retryAfter / 60)} min` });
    }
    return res.status(401).json({ error: 'Invalid credentials' });
  };

  // Hash whatever was sent even when the address is wrong, so the two answers
  // take the same time and the panel does not say which half was right.
  const hash = hashPassword(password || '', storedSalt?.value || '');
  if (!storedEmail || storedEmail.value !== email) return fail();
  if (hash !== storedHash.value) return fail();

  rateReset('login', ip);
  // A session of its own, not the panel's static token. The static one stays
  // for API and MCP clients and is shown under System, never handed out here.
  const token = sessions.create(db);
  // The address, not just the account: there is one admin, so the email alone
  // said who could have logged in, never from where.
  logEvent('auth.login', null, `Login: ${email} from ${ip}`);
  res.json({ token, email, expiresInMinutes: Math.round(sessions.timeoutMs(db) / 60000) });
});

app.post('/api/logout', requireAuth, (req, res) => {
  sessions.revoke(db, req.authToken);
  res.json({ ok: true });
});

app.get('/api/settings', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const settings = {};
  for (const row of rows) {
    // The tunnel and NetBird credentials have their own endpoints, which show
    // only the last four characters; this list is not where they are read.
    if (!['admin_password_hash', 'admin_password_salt', 'auth_token', 'cloudflare_tunnel_token', 'netbird_setup_key', 'netbird_api_token', 'backup_s3_secret_key'].includes(row.key)) {
      settings[row.key] = row.value;
    }
  }
  
  // Default values for new settings
  if (!settings.caddy_email) settings.caddy_email = '';
  if (!settings.default_network) settings.default_network = 'agenthotel_agenthotel';
  // On by default. The panel is root on its host and reachable from the internet
  // the moment it has a domain; a protection that must be discovered and enabled
  // protects the installations that needed it least.
  if (!settings.rate_limit_enabled) settings.rate_limit_enabled = 'true';
  // Open unless the operator closes it (lib/reception.js).
  if (!settings.reception_enabled) settings.reception_enabled = 'true';
  if (!settings.house_rules) settings.house_rules = '';
  // Generous, because the dashboard polls: stats every 5s per open agent tab,
  // uptime and the fleet list on top. This is a runaway-script ceiling, not the
  // brute-force defence — that one is on the login route and is much stricter.
  if (!settings.rate_limit_requests) settings.rate_limit_requests = '600';
  if (!settings.session_timeout) settings.session_timeout = '60';
  if (!settings.default_memory_limit) settings.default_memory_limit = '';
  if (!settings.default_cpu_limit) settings.default_cpu_limit = '';
  if (!settings[containerRuntime.SETTING_KEY]) settings[containerRuntime.SETTING_KEY] = '';
  if (!settings.theme) settings.theme = 'dark';
  if (!settings.language) settings.language = 'sv';
  // '' = each browser shows times where it is (frontend/src/lib/time.js).
  if (!settings.timezone) settings.timezone = '';
  if (!settings[guestDomain.SETTING_KEY]) settings[guestDomain.SETTING_KEY] = '';
  
  res.json(settings);
});

app.put('/api/settings', requireAuth, async (req, res) => {
  try {
    const badPanelDomain = domainProblem(req.body?.panel_domain);
    if (badPanelDomain) return res.status(400).json({ error: badPanelDomain });
    const badZone = timeZoneProblem(req.body?.timezone);
    if (badZone) return res.status(400).json({ error: badZone });
    const badRules = receptionLib.houseRulesProblem(req.body?.house_rules);
    if (badRules) return res.status(400).json({ error: badRules });
    // When the rules last changed is the panel's to say: guests are shown it,
    // so it must be the day the text changed, not whatever a client sent.
    if (req.body && 'house_rules_updated' in req.body) delete req.body.house_rules_updated;
    const rulesBefore = (getSetting('house_rules') || '').trim();
    if (req.body && guestDomain.SETTING_KEY in req.body) {
      const badGuestDomain = guestDomain.guestDomainProblem(req.body[guestDomain.SETTING_KEY]);
      if (badGuestDomain) return res.status(400).json({ error: badGuestDomain });
      req.body[guestDomain.SETTING_KEY] = guestDomain.normalizeGuestDomain(req.body[guestDomain.SETTING_KEY]);
    }
    // The hotel's default runtime applies to every guest's next deploy, so one
    // Docker does not have would fail them all: refuse it here instead.
    if (req.body && containerRuntime.SETTING_KEY in req.body) {
      try { await containerRuntime.assertRuntimeUsable(docker, req.body[containerRuntime.SETTING_KEY]); }
      catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
    }
    let domainChanged = false;
    let newDomain = null;
    let oldDomain = null;
    let caddyEmailChanged = false;
    let aliasesChanged = false;

    for (const [key, value] of Object.entries(req.body)) {
      if (['admin_email', 'admin_password_hash', 'admin_password_salt', 'auth_token'].includes(key)) continue;
      
      if (key === 'panel_domain') {
        const existing = db.prepare('SELECT value FROM settings WHERE key = ?').get('panel_domain');
        oldDomain = existing?.value || null;
        newDomain = value || null;
        if (oldDomain !== newDomain) domainChanged = true;
      }

      if (key === 'caddy_email') {
        caddyEmailChanged = true;
      }

      if (key === 'panel_domain_aliases') {
        const existing = db.prepare('SELECT value FROM settings WHERE key = ?').get('panel_domain_aliases');
        if ((existing?.value || '') !== (value || '')) aliasesChanged = true;
      }

      const existing = db.prepare('SELECT key FROM settings WHERE key = ?').get(key);
      if (existing) {
        db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(value, key);
      } else {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value);
      }
    }

    if (req.body && 'house_rules' in req.body) {
      const rulesNow = String(req.body.house_rules || '').trim();
      if (rulesNow !== rulesBefore) {
        putSetting('house_rules_updated', new Date().toISOString());
        logEvent('settings.house_rules', null, rulesNow
          ? `House rules ${rulesBefore ? 'changed' : 'written'} (${rulesNow.length} characters): guests read them at their next hotel_guide`
          : 'House rules removed');
      }
    }

    if (!domainChanged && aliasesChanged) {
      const current = db.prepare("SELECT value FROM settings WHERE key = 'panel_domain'").get()?.value;
      if (current) await updatePanelCaddyRoute(current, current);
    }
    if (domainChanged) {
      await updatePanelCaddyRoute(oldDomain, newDomain);
    }

    if (caddyEmailChanged) {
      await updateCaddyEmail();
    }

    res.json({ updated: true });
  } catch (err) {
    console.error('Settings update error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Shared by the manual endpoint and the daily job so the two can't drift.
//
// Build cache is normally the biggest reclaimable chunk on a panel host —
// building template images leaves gigabytes behind. pruneBuilder() without
// filters removes only *unused* cache, so layers still backing recent builds
// survive and a later rebuild stays fast.
async function pruneDocker() {
  const results = {};

  // Never the guests. An unfiltered prune removes every stopped container,
  // and an agent you stopped on purpose is a stopped container: it vanished
  // overnight and came back as "failed: container not found", with its volumes
  // intact but its identity gone. The label filter excludes anything carrying
  // agenthotel.agent, so only the panel's own leftovers are reclaimed.
  // Docker spells exclusion as its own filter key: label! with the value to
  // exclude. Writing label: ['agenthotel.agent!=true'] instead looks right and
  // matches nothing, which quietly prunes no containers at all.
  const containersPrune = await docker.pruneContainers({
    filters: { 'label!': ['agenthotel.agent=true'] }
  });
  results.containers = containersPrune.ContainersDeleted || [];
  results.containersSpaceReclaimed = containersPrune.SpaceReclaimed || 0;

  // Untagged images younger than a week stay. With Docker's containerd image
  // store (Docker 29), the classic builder's layer cache *is* those untagged
  // intermediate images, and pruning them every night meant every rebuild of a
  // Git App started from scratch — reel-studio re-downloaded Chromium on each
  // redeploy despite a Dockerfile ordered for caching (2026-10-14).
  // --cache-from, the obvious alternative, fails on that store. An image a
  // rebuild replaced is still removed at once by lib/replacedImages.js; this
  // only lets recent build cache live until it is a week old.
  const imagesPrune = await docker.pruneImages({ filters: { until: ['168h'] } });
  results.images = imagesPrune.ImagesDeleted || [];
  results.imagesSpaceReclaimed = imagesPrune.SpaceReclaimed || 0;

  const networksPrune = await docker.pruneNetworks();
  results.networks = networksPrune.NetworksDeleted || [];

  // A builder that refuses to prune must not sink the whole cleanup — the
  // container/image reclaim above is already done and worth reporting.
  results.buildCacheDeleted = 0;
  results.buildCacheSpaceReclaimed = 0;
  try {
    const builderPrune = await docker.pruneBuilder();
    results.buildCacheDeleted = (builderPrune.CachesDeleted || []).length;
    results.buildCacheSpaceReclaimed = builderPrune.SpaceReclaimed || 0;
  } catch (err) {
    console.error('[Cleanup] Build cache prune failed:', err.message);
    results.buildCacheError = err.message;
  }

  // What deleted agents left behind before deleting cleaned up after itself:
  // their own images and checkouts. Only ids shaped like an agent's that have
  // no row — see lib/orphans.js for why that shape is the safety.
  results.orphanImages = [];
  results.orphanImagesSpaceReclaimed = 0;
  try {
    const { orphanImageTags, orphanBuildDirs } = require('./lib/orphans');
    const agentIds = db.prepare('SELECT id FROM agents').all().map(a => a.id);
    const images = await docker.listImages();
    const tags = images.flatMap(i => i.RepoTags || []);
    for (const tag of orphanImageTags(tags, agentIds)) {
      const size = (images.find(i => (i.RepoTags || []).includes(tag)) || {}).Size || 0;
      try {
        await docker.getImage(tag).remove();
        results.orphanImages.push(tag);
        results.orphanImagesSpaceReclaimed += size;
      } catch (e) { /* in use or already gone: leave it */ }
    }
    const buildRoot = process.env.AGENTHOTEL_BUILD_ROOT || '/data/builds';
    let dirs = [];
    try { dirs = fs.readdirSync(buildRoot); } catch (e) { /* no builds yet */ }
    results.orphanCheckouts = orphanBuildDirs(dirs, agentIds);
    for (const dir of results.orphanCheckouts) {
      try { fs.rmSync(path.join(buildRoot, dir), { recursive: true, force: true }); } catch (e) {}
    }
  } catch (err) {
    console.error('[Cleanup] Orphan sweep failed:', err.message);
  }

  // NOTE: volumes are never pruned here — pruneVolumes() would destroy the
  // named volumes of stopped agents. Agent volumes are removed explicitly
  // when the agent is deleted (DELETE /api/agents/:id).
  results.volumes = [];
  results.volumesSpaceReclaimed = 0;

  results.totalSpaceReclaimed = results.containersSpaceReclaimed +
                                results.imagesSpaceReclaimed +
                                results.buildCacheSpaceReclaimed +
                                results.orphanImagesSpaceReclaimed;
  return results;
}

app.post('/api/docker/prune', requireAuth, async (req, res) => {
  try {
    const results = await pruneDocker();
    const totalReclaimed = results.totalSpaceReclaimed;

    // Log to database
    db.prepare(`
      INSERT INTO cleanup_logs (success, containers_deleted, images_deleted, networks_deleted, volumes_deleted, space_reclaimed)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      1,
      results.containers.length,
      results.images.length,
      results.networks.length,
      0,
      totalReclaimed
    );

    logEvent('docker.cleanup', null, `Manual cleanup reclaimed ${(totalReclaimed / 1024 / 1024).toFixed(2)} MB`);

    res.json({
      success: true,
      results,
      totalSpaceReclaimed: totalReclaimed,
      totalSpaceReclaimedMB: (totalReclaimed / 1024 / 1024).toFixed(2)
    });
  } catch (err) {
    console.error('Docker prune error:', err);
    
    // Log error to database
    db.prepare(`
      INSERT INTO cleanup_logs (success, error)
      VALUES (?, ?)
    `).run(0, err.message);
    
    res.status(500).json({ error: err.message });
  }
});

// Orphaned AgentHotel volumes: named volumes created for agents that no
// longer exist in the DB (e.g. old test agents) and that no container
// mounts. Volumes belonging to existing agents — running or stopped — are
// never flagged, and neither are the panel's own volumes.
async function listOrphanedVolumes() {
  const { Volumes } = await docker.listVolumes();
  const containers = await docker.listContainers({ all: true });
  const inUse = new Set();
  for (const c of containers) {
    for (const m of c.Mounts || []) {
      if (m.Type === 'volume') inUse.add(m.Name);
    }
  }
  const agentIds = db.prepare('SELECT id FROM agents').all().map(r => r.id);
  const belongsToAgent = (name) =>
    agentIds.some(id => name.startsWith(`agenthotel-${id}-`) || name.startsWith(`agenthotel-${id}_`));

  // Anonymous volumes (Docker's 64-hex names) are the ones that actually
  // accumulate — one per redeploy of any image declaring a VOLUME we did not
  // map. They are never user-named, and inUse already excludes anything
  // attached to a container (running or stopped), so an unattached one is
  // genuinely stranded. Deliberately NOT widened to arbitrary named volumes:
  // those belong to other applications on this host and must never be offered
  // for deletion here.
  const isAnonymous = (name) => /^[0-9a-f]{64}$/.test(name);

  return (Volumes || [])
    .filter(v => (v.Name.startsWith('agenthotel-') || isAnonymous(v.Name)) && !inUse.has(v.Name) && !belongsToAgent(v.Name))
    .map(v => ({ name: v.Name, createdAt: v.CreatedAt || null, driver: v.Driver }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Where the disk goes, per agent (lib/diskUsage.js). `docker system df`
// measures every volume, which takes seconds on a full disk, so the answer
// is kept for two minutes unless ?refresh=1.
let diskReport = null;
async function buildDiskReport({ refresh = false } = {}) {
  if (!refresh && diskReport && Date.now() - diskReport.at < 2 * 60 * 1000) return diskReport.value;
  const { diskByAgent } = require('./lib/diskUsage');
  const { collectHostMetrics } = require('./lib/observability');
  const agents = db.prepare('SELECT id, name, runtime, config FROM agents').all();
  const projects = {};
  for (const a of agents) {
    if (!composeManaged(a.runtime)) continue;
    let config = {};
    try { config = JSON.parse(a.config || '{}'); } catch (_) {}
    // Docker stores compose project names lower-cased.
    projects[a.id] = String(config.COMPOSE_PROJECT || `agenthotel-${a.id}`).toLowerCase();
  }
  const [df, host] = await Promise.all([docker.df(), collectHostMetrics()]);
  const value = { ...diskByAgent(df, agents, projects), host: host.disk, measuredAt: new Date().toISOString() };
  diskReport = { at: Date.now(), value };
  return value;
}

app.get('/api/system/disk', requireAuth, async (req, res) => {
  try {
    res.json(await buildDiskReport({ refresh: req.query.refresh === '1' }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/docker/orphaned-volumes', requireAuth, async (req, res) => {
  try {
    res.json(await listOrphanedVolumes());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/docker/volumes/:name', requireAuth, async (req, res) => {
  try {
    // Re-validate server-side — never delete a volume that isn't orphaned.
    const orphaned = await listOrphanedVolumes();
    if (!orphaned.some(v => v.name === req.params.name)) {
      return res.status(400).json({ error: 'Volume is not orphaned — refusing to delete' });
    }
    await docker.getVolume(req.params.name).remove();
    logEvent('volume.delete', null, `Deleted orphaned volume ${req.params.name}`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docker/prune-volumes', requireAuth, async (req, res) => {
  try {
    const orphaned = await listOrphanedVolumes();
    const failed = [];
    let deleted = 0;
    for (const v of orphaned) {
      try {
        await docker.getVolume(v.name).remove();
        deleted++;
      } catch (err) {
        failed.push({ name: v.name, error: err.message });
      }
    }
    if (deleted) logEvent('volume.prune', null, `Deleted ${deleted} orphaned volume(s)`);
    res.json({ success: failed.length === 0, deleted, failed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/docker/cleanup-history', requireAuth, (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 10;
    const logs = db.prepare(`
      SELECT * FROM cleanup_logs 
      ORDER BY executed_at DESC 
      LIMIT ?
    `).all(limit);
    
    res.json(logs.map(log => ({
      ...log,
      success: log.success === 1,
      space_reclaimed_mb: (log.space_reclaimed / 1024 / 1024).toFixed(2)
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Scheduled daily cleanup (runs every 24 hours)
async function runScheduledCleanup() {
  try {
    console.log('[Cleanup] Running scheduled Docker cleanup...');

    const results = await pruneDocker();
    const totalReclaimed = results.totalSpaceReclaimed;

    db.prepare(`
      INSERT INTO cleanup_logs (success, containers_deleted, images_deleted, networks_deleted, volumes_deleted, space_reclaimed)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      1,
      results.containers.length,
      results.images.length,
      results.networks.length,
      results.volumes.length,
      totalReclaimed
    );

    logEvent('docker.cleanup', null, `Scheduled cleanup reclaimed ${(totalReclaimed / 1024 / 1024).toFixed(2)} MB`);

    // Events grow unbounded otherwise — keep 30 days of history.
    const pruned = db.prepare("DELETE FROM events WHERE ts < datetime('now', '-30 days')").run();
    if (pruned.changes > 0) console.log(`[Cleanup] Pruned ${pruned.changes} old event(s)`);

    console.log(`[Cleanup] Success: Reclaimed ${(totalReclaimed / 1024 / 1024).toFixed(2)} MB`);
  } catch (err) {
    console.error('[Cleanup] Error:', err.message);
    db.prepare(`
      INSERT INTO cleanup_logs (success, error)
      VALUES (?, ?)
    `).run(0, err.message);
  }
}

// Schedule cleanup to run every 24 hours
setInterval(runScheduledCleanup, 24 * 60 * 60 * 1000);
console.log('[Cleanup] Scheduled daily Docker cleanup enabled');

// One-time migration for the mcp_enabled setting.
//
// The first version of this looked for /app/mcp/config.json to decide whether
// MCP had been enabled. That file lives in the image, not a volume, so it is
// destroyed by the very rebuild that runs this migration — the check could
// never succeed, and upgrading silently switched MCP off for people who were
// using it.
//
// The honest rule: before this change the endpoint was always on, so an install
// that already has an admin account keeps it on. Only a fresh install starts
// off, where opting in is the safer default for a surface that creates and
// deletes agents.
try {
  const existing = db.prepare("SELECT value FROM settings WHERE key = 'mcp_enabled'").get();
  if (!existing) {
    const configured = db.prepare("SELECT value FROM settings WHERE key = 'admin_password_hash'").get();
    const on = Boolean(configured);
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('mcp_enabled', on ? 'true' : 'false');
    console.log(on
      ? '[MCP] Endpoint enabled (existing install — it was always on before this version)'
      : '[MCP] Endpoint disabled — enable it on the System page');
  }
} catch (err) {
  console.error('[MCP] Could not initialise mcp_enabled:', err.message);
}

// Run a command inside a container and resolve with the captured stdout/stderr.
// Used to introspect other containers (e.g. read Caddy's managed certificates).
async function execCapture(containerName, cmd) {
  const container = docker.getContainer(containerName);
  const info = await container.inspect().catch(() => null);
  if (!info || !info.State.Running) throw new Error(`container ${containerName} not running`);
  const exec = await container.exec({
    AttachStdout: true, AttachStderr: true, Tty: false, Cmd: cmd
  });
  const stream = await exec.start({ Tty: false });
  return await new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => {
      // Demux docker stream frames (8-byte header: [type,0,0,0,len...]) when not a TTY.
      const raw = demuxDockerBuffer(Buffer.concat(chunks));
      resolve(raw.toString('utf8'));
    });
    stream.on('error', reject);
  });
}

function readProcStat() {
  const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
  const vals = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = vals[3] + (vals[4] || 0);
  const total = vals.reduce((a, b) => a + b, 0);
  return { idle, total };
}

app.get('/api/system/stats', requireAuth, async (req, res) => {
  try {
    const { execSync } = require('child_process');
    
    const t1 = readProcStat();
    await new Promise(r => setTimeout(r, 300));
    const t2 = readProcStat();
    const idleDelta = t2.idle - t1.idle;
    const totalDelta = t2.total - t1.total;
    const cpuPct = totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 1000) / 10 : 0;

    const memData = fs.readFileSync('/proc/meminfo', 'utf8');
    const getKB = key => parseInt(memData.match(new RegExp(key + ':\\s+(\\d+)'))?.[1] || 0) * 1024;
    const memTotal = getKB('MemTotal');
    const memUsed = memTotal - getKB('MemAvailable');

    let diskUsed = 0, diskTotal = 1;
    try {
      const dfLine = execSync('df -B1 / 2>/dev/null | tail -1').toString().trim().split(/\s+/);
      diskTotal = parseInt(dfLine[1]) || 1;
      diskUsed = parseInt(dfLine[2]) || 0;
    } catch {}

    let cpuCores = 1;
    let cpuFreq = 0;
    let cpuLoad = [0, 0, 0];
    try {
      const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8');
      cpuCores = (cpuinfo.match(/processor\s*:/g) || []).length || 1;
      const freqMatch = cpuinfo.match(/cpu MHz\s*:\s*(\d+)/);
      cpuFreq = freqMatch ? parseInt(freqMatch[1]) : 0;
      const loadavg = fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
      cpuLoad = [parseFloat(loadavg[0]), parseFloat(loadavg[1]), parseFloat(loadavg[2])];
    } catch {}

    let network = {};
    try {
      const netData = fs.readFileSync('/proc/net/dev', 'utf8');
      const lines = netData.split('\n').slice(2);
      for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 10 && parts[0] !== 'lo:') {
          const iface = parts[0].replace(':', '');
          const rx = parseInt(parts[1]) || 0;
          const tx = parseInt(parts[9]) || 0;
          if (rx > 0 || tx > 0) {
            network[iface] = {
              rx: formatBytes(rx),
              tx: formatBytes(tx)
            };
          }
        }
      }
    } catch {}

    res.json({
      cpu: { pct: cpuPct, cores: cpuCores, frequency: cpuFreq, load: cpuLoad },
      mem: { used: memUsed, total: memTotal, pct: Math.round(memUsed / memTotal * 100) },
      disk: { used: diskUsed, total: diskTotal, pct: Math.round(diskUsed / diskTotal * 100) },
      network
    });
  } catch (err) {
    console.error('System stats error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Who is using the CPU and the memory, per guest (lib/activity.js): live,
// with a few minutes of history, while the Fleet's Activity view is open;
// and one point a minute for the last hour, kept in memory all the time.
let panelProjectName;
async function panelProject() {
  if (panelProjectName !== undefined) return panelProjectName;
  try {
    const info = await docker.getContainer(os.hostname()).inspect();
    panelProjectName = (info.Config?.Labels || {})['com.docker.compose.project'] || null;
  } catch (_) {
    panelProjectName = null;
  }
  return panelProjectName;
}

const activity = require('./lib/activity').createActivity({
  docker,
  context: async () => {
    const rows = db.prepare('SELECT id, name, runtime, template, config, status FROM agents').all();
    const agents = new Map(rows.map(a => [a.id, a]));
    const projects = new Map();
    for (const a of rows) {
      if (!composeManaged(a.runtime)) continue;
      let config = {};
      try { config = JSON.parse(a.config || '{}'); } catch (_) {}
      // Docker stores compose project names lower-cased.
      projects.set(String(config.COMPOSE_PROJECT || `agenthotel-${a.id}`).toLowerCase(), a);
    }
    const meta = Object.fromEntries(listTemplates(runtimes).map(t => [t.id, { category: t.category }]));
    const building = rows.filter(a => deploys.isInFlight(a.status)).map(a => ({ id: a.id, name: a.name }));
    return { agents, projects, meta, building, panelProject: await panelProject() };
  }
});

activity.start();

app.get('/api/system/activity', requireAuth, async (req, res) => {
  try {
    const snap = req.query.range === 'hour' ? activity.hourSnapshot() : await activity.snapshot();
    // Only what the view draws: never a guest's config.
    res.json({
      ...snap,
      items: (snap.items || []).map(({ key, name, kind, agentId, cores, mem, limit, containers, gone, history }) =>
        ({ key, name, kind, agentId, cores, mem, limit, containers, gone: Boolean(gone), history }))
    });
  } catch (err) {
    console.error('Activity error:', err);
    res.status(500).json({ error: err.message });
  }
});

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

// What the host can still offer a new agent. "Allocated" sums the configured
// limits of every existing agent (defaults applied), which can legitimately
// exceed physical RAM — limits are ceilings, not reservations — so the UI
// gets both views: worst-case allocation and what is actually free right now.
app.get('/api/system/capacity', requireAuth, (req, res) => {
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const kb = (key) => parseInt(meminfo.match(new RegExp(key + ':\\s+(\\d+)'))?.[1] || 0) * 1024;
    const memTotal = kb('MemTotal');
    const memAvailable = kb('MemAvailable');
    // Without swap, overcommitted limits stop meaning "slow under pressure" and
    // start meaning "the kernel kills an agent". The UI has to be able to say so.
    const swapTotal = kb('SwapTotal');
    const cores = (fs.readFileSync('/proc/cpuinfo', 'utf8').match(/^processor\s*:/gm) || []).length || 1;

    const defaultMemMB = parseInt(process.env.DEFAULT_AGENT_MEM_MB) || 1024;
    const defaultCpu = parseFloat(process.env.DEFAULT_AGENT_CPU) || 1;

    let allocatedMemMB = 0;
    let allocatedCpus = 0;
    const agents = db.prepare("SELECT id, name, runtime, config FROM agents WHERE runtime != 'compose'").all();
    for (const a of agents) {
      let cfg = {};
      try { cfg = JSON.parse(a.config || '{}'); } catch (_) {}
      // Mirror deployAgent exactly: a runtime can declare a memory floor it
      // needs just to boot, and the larger of that and the host default wins.
      // Reading only MEMORY_LIMIT_MB made this under-report by the floor —
      // openclaw counted as 1024 while actually getting 2048, so the
      // overbooking guard reported room that did not exist.
      const runtimeFloorMB = parseInt(runtimes[a.runtime]?.defaultMemoryMB) || 0;
      allocatedMemMB += parseInt(cfg.MEMORY_LIMIT_MB) || Math.max(runtimeFloorMB, defaultMemMB);
      allocatedCpus += parseFloat(cfg.CPU_LIMIT) || defaultCpu;
    }

    res.json({
      memory: {
        totalMB: Math.round(memTotal / 1024 / 1024),
        availableMB: Math.round(memAvailable / 1024 / 1024),
        allocatedToAgentsMB: allocatedMemMB,
        defaultAgentMB: defaultMemMB,
        swapTotalMB: Math.round(swapTotal / 1024 / 1024),
        overcommitted: allocatedMemMB > Math.round(memTotal / 1024 / 1024)
      },
      cpu: { cores, allocatedToAgents: allocatedCpus, defaultAgentCpus: defaultCpu },
      agentCount: agents.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Build the panel route: host-matched when a panel domain is configured,
// otherwise the original catch-all (no matcher) so the panel stays reachable.
// Sent with every panel response, page and API alike. The panel had none: any
// site could frame it and steer a logged-in operator's clicks — on a page with
// a root console (security sweep, 2026-09-30). HSTS is left out on purpose: a
// panel reached by plain IP, as every fresh install is, must keep working.
const PANEL_SECURITY_HEADERS = {
  'X-Frame-Options': ['DENY'],
  'Content-Security-Policy': ["frame-ancestors 'none'"],
  'X-Content-Type-Options': ['nosniff'],
  'Referrer-Policy': ['same-origin']
};

// How Caddy reaches the backend: the socket when there is one (see listen()).
const BACKEND_DIAL = process.env.BACKEND_SOCKET ? `unix/${process.env.BACKEND_SOCKET}` : 'backend:8080';

// Every hostname the panel answers on: its domain, plus any aliases — for
// instance the name NetBird's reverse proxy publishes it under, which keeps
// the panel reachable on its own domain too. Same hostname rules as a
// guest's DOMAIN_ALIASES, minus wildcards.
function panelHostnames(primary) {
  if (!primary) return [];
  const raw = db.prepare("SELECT value FROM settings WHERE key = 'panel_domain_aliases'").get()?.value || '';
  const hosts = [primary];
  for (const part of String(raw).split(/[,\s]+/)) {
    const host = part.trim().toLowerCase().replace(/\.$/, '');
    if (host && !hosts.includes(host) && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) hosts.push(host);
  }
  return hosts;
}

function buildPanelRoute(domain) {
  const route = {
    '@id': 'panel-route',
    handle: [{
      handler: 'headers',
      response: { set: PANEL_SECURITY_HEADERS }
    }, {
      handler: 'subroute',
      routes: [
        {
          match: [{ path: ['/api/*'] }],
          handle: [{
            handler: 'reverse_proxy',
            upstreams: [{ dial: BACKEND_DIAL }]
          }]
        },
        {
          match: [{ path: ['/mcp'] }],
          handle: [{
            handler: 'reverse_proxy',
            upstreams: [{ dial: BACKEND_DIAL }]
          }]
        },
        {
          handle: [{
            handler: 'reverse_proxy',
            upstreams: [{ dial: 'frontend:80' }]
          }]
        }
      ]
    }]
  };
  if (domain) route.match = [{ host: panelHostnames(domain) }];
  return route;
}

async function updatePanelCaddyRoute(oldDomain, newDomain) {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  const fetch = require('node-fetch');

  // Always remove the existing route first — POSTing another route with the
  // same @id 'panel-route' would leave a duplicate id in Caddy's config.
  try {
    await caddyFetch(`${caddyApiUrl}/id/panel-route`, { method: 'DELETE' });
  } catch (e) { /* ignore — route may not exist */ }

  // Recreate the route: host-matched for the new domain, or the catch-all
  // when the domain was cleared.
  const res = await caddyFetch(`${caddyApiUrl}/config/apps/http/servers/srv0/routes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildPanelRoute(newDomain))
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Failed to update Caddy panel route: ${err}`);
  }

  if (newDomain) {
    // Check if TLS policy already exists for this domain
    const existingPoliciesRes = await caddyFetch(`${caddyApiUrl}/config/apps/tls/automation/policies`);
    if (existingPoliciesRes.ok) {
      const existingPolicies = await existingPoliciesRes.json();
      const policyExists = existingPolicies.some(policy => 
        policy.subjects && policy.subjects.includes(newDomain)
      );
      
      if (!policyExists) {
        const tlsRes = await caddyFetch(`${caddyApiUrl}/config/apps/tls/automation/policies`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subjects: [newDomain],
            issuers: [{ module: 'acme', ca: 'https://acme-v02.api.letsencrypt.org/directory' }]
          })
        });

        if (!tlsRes.ok) {
          const err = await tlsRes.text();
          console.error('Failed to update Caddy TLS policy:', err);
        }
      }
    }
  }
}

async function updateCaddyEmail() {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  const fetch = require('node-fetch');
  
  const emailRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('caddy_email');
  const email = emailRow?.value;
  
  if (!email) return;
  
  try {
    // Remove previously added global (subject-less) policies with a different
    // contact email — POST appends, so old ones would otherwise accumulate.
    const listRes = await caddyFetch(`${caddyApiUrl}/config/apps/tls/automation/policies`);
    if (listRes.ok) {
      const policies = await listRes.json();
      for (let i = (policies || []).length - 1; i >= 0; i--) {
        const p = policies[i];
        if (p && !p.subjects) {
          const contact = p.issuers?.[0]?.contact || [];
          if (!contact.includes(`mailto:${email}`)) {
            await caddyFetch(`${caddyApiUrl}/config/apps/tls/automation/policies/${i}`, { method: 'DELETE' })
              .catch(() => {});
          }
        }
      }
    }

    const res = await caddyFetch(`${caddyApiUrl}/config/apps/tls/automation/policies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issuers: [{
          module: 'acme',
          ca: 'https://acme-v02.api.letsencrypt.org/directory',
          contact: [`mailto:${email}`]
        }]
      })
    });
    
    if (!res.ok) {
      const err = await res.text();
      console.error('Failed to update Caddy email:', err);
    }
  } catch (err) {
    console.error('Failed to update Caddy email:', err);
  }
}

const runtimes = {
  hermes: require('./plugins/hermes'),
  openclaw: require('./plugins/openclaw'),
  odysseus: require('./plugins/odysseus'),
  'docker-app': require('./plugins/docker-app'),
  'git-app': require('./plugins/git-app'),
  'git-compose': require('./plugins/git-compose'),
  compose: require('./plugins/compose')
};

// A runtime that brings up its own containers (a compose stack) rather than
// one container the panel creates. Asking the plugin beats matching the
// runtime's name: a second compose-shaped runtime would silently miss every
// one of these branches.
const composeManaged = (runtime) => !!runtimes[runtime]?.composeManaged;

const { createMcpServer } = require('./mcp');
// enqueueDeploy and redeployAgent are function declarations further down, so
// they are hoisted: MCP deploys share the REST queue and the REST redeploy.
const mcpServer = createMcpServer(db, docker, runtimes, deployAgent, removeAgentRoutes, { pruneDocker, removeAgentVolumes, ensureAgentImage, enqueueDeploy, redeployAgent, deployLog, issueTransfer, startImportFrom, importJobs, attachComposeRoute, serverAddress });

app.post('/mcp', mcpServer.requireMcpAuth, mcpServer.handleMcpRequest);

app.get('/api/agents', requireAuth, (req, res) => {
  // List view: deliberately no config — it holds API keys and compose files,
  // and this endpoint is polled every few seconds by the sidebar/dashboard.
  // The detail endpoint below serves config when it's actually needed.
  const agents = db.prepare('SELECT id, name, runtime, template, domain, image, port, status, health, created_at, updated_at FROM agents ORDER BY created_at DESC').all();
  const events = attention.lastEvents(db.prepare(`
    SELECT agent_id, type, MAX(ts) AS ts FROM events
    WHERE agent_id IS NOT NULL AND type IN (${attentionEventTypes.map(() => '?').join(',')})
    GROUP BY agent_id, type
  `).all(...attentionEventTypes));
  const meta = guestKindMeta();
  res.json(agents.map(a => {
    const summary = modelErrors.summarize(modelErrorState.get(a.id)?.errors || []);
    const pids = pidsState.get(a.id)?.usage || null;
    const cron = cronState.get(a.id)?.summary || { count: 0 };
    return {
      ...a,
      kind: require('./lib/activity').kindOf(a, meta),
      modelErrors: summary,
      pids,
      cronFailing: cron,
      // What the sidebar lists, and why (lib/attention.js); null when nothing.
      attention: attention.assess(a, {
        lastLifecycle: events.lifecycle[a.id] || null,
        lastProblemAt: events.problem[a.id] || null,
        uptimeDown: uptimeState.get(a.id)?.up === false,
        modelErrors: summary,
        pids,
        cron
      })
    };
  }));
});

// The dashboard's numbers over time (lib/fleetOverview.js): events per day
// for the last week and each guest's uptime over the last day and week.
let overviewCache = { at: 0, value: null };
app.get('/api/system/overview', requireAuth, (req, res) => {
  if (overviewCache.value && Date.now() - overviewCache.at < 60 * 1000) return res.json(overviewCache.value);
  try {
    const overview = require('./lib/fleetOverview');
    const types = Object.values(overview.DAY_COLUMNS).flat();
    const dayRows = db.prepare(`
      SELECT date(ts) AS day, type, COUNT(*) AS n FROM events
      WHERE ts >= datetime('now', '-7 days') AND type IN (${types.map(() => '?').join(',')})
      GROUP BY day, type
    `).all(...types);
    // The last day only: a week is most of the table (175 000 probes on
    // 2026-11-24) and took 0.4 s with the event loop blocked, index or not.
    const uptime24h = overview.uptimeByAgent(db.prepare(`
      SELECT agent_id, COUNT(*) AS total, SUM(ok) AS ok FROM uptime_checks
      WHERE checked_at >= datetime('now', '-1 day') GROUP BY agent_id
    `).all());
    overviewCache = { at: Date.now(), value: { days: overview.byDay(dayRows), uptime24h } };
    res.json(overviewCache.value);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const attention = require('./lib/attention');
const attentionEventTypes = [...attention.STOP_EVENTS, ...attention.RUN_EVENTS, ...attention.PROBLEM_EVENTS];

// The template library's categories, which say whether a guest is an agent, a
// tool or an app (lib/activity.js kindOf). Read from disk, so kept a minute:
// the list endpoint is polled every five seconds.
let guestKindCache = { at: 0, meta: {} };
function guestKindMeta() {
  if (Date.now() - guestKindCache.at > 60 * 1000) {
    try {
      guestKindCache = { at: Date.now(), meta: Object.fromEntries(listTemplates(runtimes).map(t => [t.id, { category: t.category }])) };
    } catch (_) { guestKindCache.at = Date.now(); }
  }
  return guestKindCache.meta;
}

// The replies that failed at the model in the last week, newest first, for
// the agent page. `checked` is false until the first read after a restart.
app.get('/api/agents/:id/model-errors', requireAuth, (req, res) => {
  const state = modelErrorState.get(req.params.id);
  const week = Date.now() - 7 * 24 * 3600 * 1000;
  const errors = (state?.errors || []).filter(e => e.at > week).reverse().slice(0, 20)
    .map(e => ({ ...e, advice: modelErrors.ADVICE[e.kind] }));
  res.json({ checked: Boolean(state), summary: modelErrors.summarize(state?.errors || []), errors });
});

// Template-declared actions: things an operator does to a running guest that
// the runtime knows about and the panel does not. Listing evaluates each
// action's read-only status command so a button can say whether there is
// anything to do; running one executes the declared command in the container.
app.get('/api/agents/:id/actions', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT id, runtime, status FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const plugin = runtimes[agent.runtime];
    const declared = (plugin && plugin.actions) || [];
    if (!declared.length) return res.json({ actions: [] });

    const running = agent.status === 'running';
    const actions = [];
    for (const a of declared) {
      const entry = { id: a.id, label: a.label, hint: a.hint || null, available: running, status: null };
      // A status command is a convenience, never a reason to fail the list —
      // an agent mid-boot simply has nothing to report yet.
      if (running && a.status) {
        try {
          const out = await execInAgent(docker, agent.id, a.status, {
            timeoutMs: 15000, user: plugin.terminalUser,
            container: containerNameFor(runtimes, agent)
          });
          try { entry.status = JSON.parse((out.output || '').trim().split('\n').pop()); }
          catch (e) { entry.status = null; }
        } catch (e) { entry.status = null; }
      }
      actions.push(entry);
    }
    res.json({ actions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/agents/:id/actions/:actionId', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT id, name, runtime, status FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const plugin = runtimes[agent.runtime];
    const action = ((plugin && plugin.actions) || []).find(a => a.id === req.params.actionId);
    if (!action) return res.status(404).json({ error: 'Unknown action' });
    if (agent.status !== 'running') return res.status(409).json({ error: 'Agent is not running' });

    const result = await execInAgent(docker, agent.id, action.run, {
      timeoutMs: action.timeoutMs || 60000, user: plugin.terminalUser,
      container: containerNameFor(runtimes, agent)
    });
    logEvent('agent.action', agent.id, `Ran action "${action.id}" on ${agent.name}`);
    res.json({
      id: action.id,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      output: (result.output || '').slice(-4000)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The agent's deploys, newest first (lib/deployLog.js), and one deploy's log
// from a byte offset on — the Deployments tab polls it to follow a running
// deploy without fetching what it already has.
app.get('/api/agents/:id/deployments', requireAuth, (req, res) => {
  res.json({ deployments: deployLog.list(req.params.id) });
});

app.get('/api/agents/:id/deployments/:deployId/log', requireAuth, (req, res) => {
  const log = deployLog.read(req.params.deployId, req.query.offset);
  if (!log || log.deployment.agent_id !== req.params.id) return res.status(404).json({ error: 'No such deployment' });
  res.json(log);
});

app.get('/api/agents/:id/build-log', requireAuth, (req, res) => {
  const p = buildProgress.get(req.params.id);
  if (!p) return res.json({ active: false });
  res.json({
    active: !p.done,
    startedAt: p.startedAt,
    elapsedSeconds: Math.round((Date.now() - p.startedAt) / 1000),
    image: p.image,
    step: p.step, total: p.total,
    line: p.line,
    pullPercent: p.pullPercent,
    done: p.done, error: p.error,
    lines: p.lines.slice(-40)
  });
});

// Which agents could be updated, for the markers on the Fleet cards and in the
// sidebar (lib/agentUpdates.js). Cached a quarter of an hour; ?refresh=1 asks
// again. Registered before /api/agents/:id so "updates" is not taken for an id.
app.get('/api/agents/updates', requireAuth, async (req, res) => {
  try {
    res.json(await require('./lib/agentUpdates').collect(
      { db, docker, runtimes, runtimeImage: require('./lib/runtimeImage'), containerNameFor },
      { refresh: req.query.refresh === '1' }
    ));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/agents/:id', requireAuth, (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const config = JSON.parse(agent.config || '{}');
  // A runtime that builds from source can say what it built. Without this the
  // panel showed a Git App guest as a bare container: no repository, no
  // commit, nothing to tell you which version is serving traffic.
  let source = null;
  const plugin = runtimes[agent.runtime];
  if (plugin && typeof plugin.describeSource === 'function') {
    try { source = plugin.describeSource(agent.id, config); }
    catch (err) { source = { error: err.message }; }
  }
  // The panel splits what it shows by the group a field declares: where the
  // code comes from belongs with the source, not in a list of environment
  // variables. Sending the declaration rather than a list of key names keeps
  // that decision with the plugin that owns the field.
  res.json({ ...agent, config, source, configFields: plugin?.configFields || [], canSelfTest: typeof plugin?.selfTest === 'function', cronFailing: cronState.get(agent.id)?.summary || { count: 0 }, hasRuntimeImage: Boolean(plugin && typeof plugin.prepareBuild !== 'function' && require('./lib/runtimeImage').baseImageFor(agent.runtime)) });
});

// Per-service export: the agent's full configuration as a
// downloadable zip. With ?data=1 the persistent volume data is included as
// volumes/*.tar entries (requires a stopped agent). The
// container image is never included — it is rebuilt from the runtime
// template (or pulled) on redeploy.

// Discover our own container's image and /data mount once — the image runs
// the helper containers that tar/untar agent volumes, and the /data mount
// stages import zips for them.
let selfInfoCache = null;
async function getSelfInfo() {
  if (selfInfoCache) return selfInfoCache;
  const info = await docker.getContainer(os.hostname()).inspect();
  const dataMount = info.Mounts.find(m => m.Destination === '/data');
  if (!dataMount) throw new Error('Backend /data mount not found');
  selfInfoCache = {
    image: info.Config.Image,
    // Helper containers mount this read-only to reach staged files.
    dataMountSource: dataMount.Type === 'volume' ? dataMount.Name : dataMount.Source
  };
  return selfInfoCache;
}

// Named volumes belonging to an agent: agenthotel-<id>-<path> for regular
// runtimes, <composeProject>_<volume> (default project agenthotel-<id>) for
// compose agents.
async function listAgentVolumes(agent) {
  const prefixes = [`agenthotel-${agent.id}-`, `agenthotel-${agent.id}_`];
  if (composeManaged(agent.runtime)) {
    try {
      const cfg = JSON.parse(agent.config || '{}');
      if (cfg.COMPOSE_PROJECT && /^[a-zA-Z0-9_-]+$/.test(cfg.COMPOSE_PROJECT)) {
        prefixes.push(`${cfg.COMPOSE_PROJECT}_`);
      }
    } catch { /* ignore unparseable config */ }
  }
  const { Volumes } = await docker.listVolumes();
  return (Volumes || [])
    .map(v => v.Name)
    .filter(name => prefixes.some(p => name.startsWith(p)));
}

// Tar a Docker volume to a temp file in the panel's data volume, written by a
// throwaway container based on our own image (lib/volumeTar.js says why it
// is never read from the container's output). Returns the file path.
async function tarVolumeToFile(volumeName) {
  return volumeTar.tarVolumeToFile(docker, await getSelfInfo(), volumeName);
}

// Runs a shell script in a throwaway container of our own image and returns
// the census it prints (lib/volumeCensus.js). Text only, so the TTY that
// lib/volumeTar.js warns about can do no harm here.
const volumeCensus = require('./lib/volumeCensus');
async function runCensus(script, binds) {
  const { image } = await getSelfInfo();
  let output = '';
  const out = new PassThrough();
  out.on('data', d => { output += d.toString(); });
  const [result] = await docker.run(image, ['sh', '-c', script], out, { Tty: true, HostConfig: { Binds: binds, AutoRemove: true } });
  const census = volumeCensus.lastCensus(output);
  if (result.StatusCode !== 0 || !census) throw new Error(`census failed (exit ${result.StatusCode}): ${output.trim().slice(-200)}`);
  return census;
}
const censusOfVolume = vol => runCensus(volumeCensus.directoryScript('/vol'), [`${vol}:/vol:ro`]);

// Write an agent's export zip — agent.json, a README and, with includeData,
// a tar of each of its volumes — to out (an HTTP response). Data needs the
// agent stopped, for a consistent copy.
// beforeWrite runs once nothing can fail early any more, so a caller can set
// its headers then. Shared by the Export button and a transfer ticket's pull.
// The export runs as a move for as long as it writes (lib/upgradeGuard.js).
async function writeAgentExport(agent, includeData, out, options) {
  const done = trackMove({ kind: 'export', name: agent.name, to: options?.to || null });
  try {
    return await writeAgentExportNow(agent, includeData, out, options);
  } finally {
    done();
  }
}

async function writeAgentExportNow(agent, includeData, out, { beforeWrite = null } = {}) {
  let volumeNames = [];
  if (includeData) {
    const containers = await docker.listContainers({ all: false });
    const containerName = `agenthotel-${agent.id}`;
    const running = containers.some(c => (c.Names || []).some(n => n.replace(/^\//, '') === containerName));
    if (running) {
      const err = new Error('Stop the agent before exporting its data');
      err.status = 400;
      throw err;
    }
    volumeNames = await listAgentVolumes(agent);
  }

  const manifest = {
    app: 'agenthotel-agent',
    version: 1,
    exportedAt: new Date().toISOString(),
    includesVolumes: volumeNames.length > 0,
    agent: {
      id: agent.id,
      name: agent.name,
      runtime: agent.runtime,
      domain: agent.domain,
      image: agent.image,
      port: agent.port,
      config: JSON.parse(agent.config || '{}')
    }
  };
  // Tar each volume to disk first (bounded memory) and check the archive
  // holds what the volume holds, before a byte is sent: a copy that does not
  // match is an error the caller sees, not a zip that looks complete.
  const tmpFiles = [];
  const cleanup = () => tmpFiles.splice(0).forEach(f => fs.unlink(f, () => {}));
  const census = {};
  try {
    const { dataMountSource } = await getSelfInfo();
    for (const vol of volumeNames) {
      const tmp = await tarVolumeToFile(vol);
      tmpFiles.push(tmp);
      const source = await censusOfVolume(vol);
      const archived = await runCensus(volumeCensus.archiveScript(tmp.replace(/^\/data/, '/staging')), [`${dataMountSource}:/staging:ro`]);
      volumeCensus.assertSame(vol, source, archived, 'in the export archive');
      census[vol] = source;
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  if (beforeWrite) beforeWrite(manifest);
  out.on('finish', cleanup);
  out.on('close', cleanup);

  const archive = archiver('zip', { zlib: { level: 1 } });
  archive.on('error', (err) => out.destroy(err));
  archive.pipe(out);

  archive.append(JSON.stringify(manifest, null, 2), { name: 'agent.json' });
    archive.append(
`AgentHotel service export: ${agent.name}
Exported: ${manifest.exportedAt}
Volume data included: ${volumeNames.length > 0 ? `yes (${volumeNames.length} volume(s))` : 'no'}

Import this zip on any AgentHotel instance (Dashboard > Import Agent, or
POST /api/agents/import). The agent is created in stopped state — redeploy
it to build/pull the image and start the container.

NOTE: agent.json contains environment variables and API keys in plain text.
Store this file safely.
`, { name: 'README.txt' });

  volumeNames.forEach((vol, i) => archive.file(tmpFiles[i], { name: `volumes/${vol}.tar` }));
  // What each volume held, so the importing hotel can check what it unpacked.
  if (volumeNames.length) archive.append(JSON.stringify(census, null, 2), { name: 'volumes/census.json' });

  await archive.finalize();
  return { volumes: volumeNames.length };
}

app.get('/api/agents/:id/export', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    await writeAgentExport(agent, req.query.data === '1', res, {
      beforeWrite: () => {
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${agent.name}.zip"`);
      }
    });
  } catch (err) {
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
    else res.end();
  }
});

// ---- Backups (lib/backups.js) ---------------------------------------------
// Every guest's memory, every night: agent.json and a .tar.gz per volume,
// taken while its containers are paused, kept on the host and, with a bucket
// configured, in S3. A restore puts a backup back into the guest's own
// volumes and starts it again.
const backups = require('./lib/backups');
const backupState = { running: false, current: null };
// The run in progress, written after each guest (lib/backups.js resumable).
const BACKUP_RUN_KEY = 'backup_run';
// Backups waiting to be copied to S3, and what became of those that were
// (lib/backups.js, the upload queue). The queue does not hold an upgrade back.
const BACKUP_UPLOADS_KEY = 'backup_uploads';
const BACKUP_UPLOADED_KEY = 'backup_uploaded';
const uploadState = { running: false, current: null };

function getSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
}
function putSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// ---- The reception (lib/reception.js) ----
// The one MCP endpoint guests are given: what the hotel has, and a way to use
// it without holding any place's token.
//
// It has a listener of its own, on the network guests share. The panel's API
// is deliberately not on that network (see BACKEND_SOCKET below), and that
// stays so: this server answers POST /reception and nothing else, and never
// reaches the Express app. A guest that finds the port finds three tools that
// want a room key.
const receptionLib = require('./lib/reception');
const RECEPTION_PORT = parseInt(process.env.RECEPTION_PORT) || 8090;
// By container name, not the compose service name `backend`: a guest's own
// stack on the same network may have a service called that.
const RECEPTION_URL = process.env.RECEPTION_URL || `http://agenthotel-backend:${RECEPTION_PORT}/reception`;

// A room key per guest, in a table of its own. Not in the guest's config: that
// is exported, copied to a clone and shown in the panel, and a key in it would
// follow. Kept in the clear, because it is written into the guest's MCP
// settings again at every redeploy.
db.exec(`
  CREATE TABLE IF NOT EXISTS reception_keys (
    agent_id TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
// Keys of guests that have checked out, or whose check-in never finished.
db.prepare('DELETE FROM reception_keys WHERE agent_id NOT IN (SELECT id FROM agents)').run();

function hasRoomKey(agentId) {
  return !!db.prepare('SELECT 1 FROM reception_keys WHERE agent_id = ?').get(agentId);
}
function roomKey(agentId) {
  const row = db.prepare('SELECT key FROM reception_keys WHERE agent_id = ?').get(agentId);
  if (row) return row.key;
  const key = receptionLib.newRoomKey();
  db.prepare('INSERT INTO reception_keys (agent_id, key) VALUES (?, ?)').run(agentId, key);
  return key;
}
function receptionOn() {
  return getSetting('reception_enabled') !== 'false';
}

// Where a guest listens, as the panel itself routes to it.
function receptionTarget(agent) {
  const plugin = runtimes[agent.runtime];
  if (composeManaged(agent.runtime) && typeof plugin?.routeTarget === 'function') {
    try { return plugin.routeTarget(agent.id, JSON.parse(agent.config || '{}')) || null; } catch (e) { return null; }
  }
  return { container: `agenthotel-${agent.id}`, port: agent.port || plugin?.defaultPort };
}

const receptionUses = receptionLib.createUseLog((guest, message) => logEvent('reception.use', guest.id, message));
const reception = receptionLib.createReception({
  enabled: receptionOn,
  keys: () => db.prepare('SELECT agent_id, key FROM reception_keys').all(),
  agents: () => db.prepare('SELECT * FROM agents').all(),
  templateOf: id => { try { return getTemplate(id, runtimes); } catch (e) { return null; } },
  targetOf: receptionTarget,
  logUse: receptionUses.add,
  hotelName: () => getSetting('panel_domain') || 'AgentHotel',
  houseRules
});

// The operator's house rules, as guests get them, or null when there are none.
function houseRules() {
  const text = (getSetting('house_rules') || '').trim();
  return text ? { text, updated: getSetting('house_rules_updated') || null } : null;
}

// What a guest's runtime writes into its MCP settings: the reception, with this
// guest's key. With the reception closed, an instruction to take the entry back
// from a guest that was given one. null when there is nothing to do.
function receptionEntryFor(agentId, plugin) {
  if (typeof plugin?.generateMcpEntry !== 'function') return null;
  const name = receptionLib.SERVER_NAME;
  if (!receptionOn()) return hasRoomKey(agentId) ? { name, mark: RECEPTION_URL, entry: '' } : null;
  return {
    name, mark: RECEPTION_URL,
    entry: plugin.generateMcpEntry(name, { url: RECEPTION_URL, headers: { Authorization: `Bearer ${roomKey(agentId)}` } })
  };
}
const backupSettings = () => backups.readSettings(getSetting);

// Running containers that mount any of these volumes: what has to hold still
// while they are copied. Found by volume rather than by name, so a compose
// stack's containers are paused too.
async function containersUsing(volumes) {
  const ids = new Set();
  for (const v of volumes) {
    for (const c of await docker.listContainers({ filters: { volume: [v], status: ['running'] } })) ids.add(c.Id);
  }
  return [...ids];
}

// Guests whose containers a backup has paused right now, by agent id. The
// uptime monitor leaves them alone: a paused guest cannot answer, and the
// three it took longest to copy were reported down and back up every night.
const pausedForBackup = new Set();

// One guest's backup into /data/backups/<name>/<stamp>/. The helper container
// writes the tar straight into the panel's data volume, so nothing passes
// through this process's memory.
async function backupAgent(agent, backupStamp) {
  const { image, dataMountSource } = await getSelfInfo();
  const volumes = await listAgentVolumes(agent);
  const rel = path.posix.join('backups', agent.name, backupStamp);
  const dir = path.join('/data', rel);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const manifest = {
      app: 'agenthotel-agent', version: 1, kind: 'backup', takenAt: new Date().toISOString(), volumes,
      agent: {
        id: agent.id, name: agent.name, runtime: agent.runtime, template: agent.template || null,
        domain: agent.domain, image: agent.image, port: agent.port, config: JSON.parse(agent.config || '{}')
      }
    };
    // agent.json carries the guest's environment, keys included.
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    const census = {};
    const paused = await containersUsing(volumes);
    if (paused.length) pausedForBackup.add(agent.id);
    // How long the guest could not answer, and what of that was the copy and
    // what the check: measured because "the seconds the tar takes" turned out
    // to be minutes for the larger guests (2026-11-24).
    const pausedAt = Date.now();
    let tarMs = 0;
    let verifyMs = 0;
    // Paused, only what needs the volume to hold still: a plain tar (a copy
    // at disk speed) and the volume's census. Compressing it is done after
    // the guest is running again. It used to be done paused: ada's 4.8 GB
    // went through gzip for over eight minutes with the guest frozen, every
    // night (2026-11-24).
    for (const id of paused) await docker.getContainer(id).pause().catch(() => {});
    try {
      for (const vol of volumes) {
        const t0 = Date.now();
        const [result] = await docker.run(image, ['tar', 'cf', `/staging/${rel}/${vol}.tar`, '-C', '/vol', '.'], new PassThrough(), {
          Tty: true, HostConfig: { Binds: [`${vol}:/vol:ro`, `${dataMountSource}:/staging`], AutoRemove: true }
        });
        tarMs += Date.now() - t0;
        if (result.StatusCode !== 0) throw new Error(`tar of ${vol} failed (exit ${result.StatusCode})`);
        // Still paused, so the volume is as it was when it was copied.
        const t1 = Date.now();
        census[vol] = await censusOfVolume(vol);
        verifyMs += Date.now() - t1;
      }
    } finally {
      for (const id of paused) {
        await docker.getContainer(id).unpause().catch(err => console.error(`[Backup] Could not unpause ${id.slice(0, 12)}: ${err.message}`));
      }
      pausedForBackup.delete(agent.id);
    }
    const pausedMs = paused.length ? Date.now() - pausedAt : 0;
    // Running again. Compressed to the .tar.gz a restore reads, and the
    // backup counts only if that archive holds the same files and bytes as
    // the volume had while it was paused.
    for (const vol of volumes) {
      const t0 = Date.now();
      const [result] = await docker.run(image, ['gzip', '-f', `/staging/${rel}/${vol}.tar`], new PassThrough(), {
        Tty: true, HostConfig: { Binds: [`${dataMountSource}:/staging`], AutoRemove: true }
      });
      tarMs += Date.now() - t0;
      if (result.StatusCode !== 0) throw new Error(`gzip of ${vol} failed (exit ${result.StatusCode})`);
      const t1 = Date.now();
      const archived = await runCensus(volumeCensus.archiveScript(`/staging/${rel}/${vol}.tar.gz`, { gzip: true }), [`${dataMountSource}:/staging:ro`]);
      verifyMs += Date.now() - t1;
      volumeCensus.assertSame(vol, census[vol], archived, 'in the backup');
    }
    // Verified: what each volume held, for the card and for a restore to check.
    manifest.census = census;
    manifest.verifiedAt = new Date().toISOString();
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    const sec = ms => Math.round(ms / 1000);
    return { dir, volumes: volumes.length, paused: paused.length, pausedSeconds: sec(pausedMs), tarSeconds: sec(tarMs), verifySeconds: sec(verifyMs) };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function dirBytes(dir) {
  return fs.readdirSync(dir).reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0);
}

// Backs up every guest, keeps the newest few on the host and, with S3, more
// in the bucket. One run at a time; a guest mid-deploy is skipped this time.
async function runBackups(trigger = 'schedule') {
  if (backupState.running) return null;
  backupState.running = true;
  // A run the backend was restarted in the middle of is finished, not begun
  // again (lib/backups.js resumable).
  const pending = backups.resumable(getSetting(BACKUP_RUN_KEY));
  const started = pending ? Date.parse(pending.startedAt) : Date.now();
  const st = pending ? pending.stamp : backups.stamp(new Date(started));
  if (pending) trigger = pending.trigger || trigger;
  const settings = backupSettings();
  const results = pending ? pending.results : [];
  const done = new Set(results.map(r => r.name));
  const saveProgress = () => putSetting(BACKUP_RUN_KEY, JSON.stringify({ stamp: st, startedAt: new Date(started).toISOString(), trigger, results }));
  if (pending) console.log(`[Backup] Resuming the run of ${st}: ${done.size} guest(s) already done`);
  saveProgress();
  try {
    const agents = db.prepare('SELECT * FROM agents ORDER BY name').all();
    for (const [i, agent] of agents.entries()) {
      if (done.has(agent.name)) continue;
      // "ada, 5 of 18": an upgrade refused because of it says how far along it is.
      backupState.current = `${agent.name}, ${i + 1} of ${agents.length}`;
      const r = { name: agent.name, ok: false };
      try {
        if (deployQueue.has(agent.id)) throw new Error('skipped: a deploy is running');
        const b = await backupAgent(agent, st);
        Object.assign(r, { ok: true, volumes: b.volumes, bytes: dirBytes(b.dir), pausedSeconds: b.pausedSeconds, tarSeconds: b.tarSeconds, verifySeconds: b.verifySeconds });
        if (settings.s3Configured) {
          queueUpload(agent.name, st);
          r.s3 = 'queued';
        }
        const spare = [st, ...backups.queuedStamps(getSetting(BACKUP_UPLOADS_KEY), agent.name)];
        for (const old of backups.localToRemove(backups.listLocal(agent.name), settings.keepLocal, spare)) {
          fs.rmSync(path.join(backups.BACKUP_ROOT, agent.name, old), { recursive: true, force: true });
        }
      } catch (err) { r.error = err.message; }
      console.log(`[Backup] ${agent.name}: ${r.ok ? `${r.volumes} volume(s), ${Math.round((r.bytes || 0) / 1048576)} MB, paused ${r.pausedSeconds} s, tar and gzip ${r.tarSeconds} s, check ${r.verifySeconds} s${r.s3 ? ', queued for S3' : ''}` : r.error}`);
      results.push(r);
      saveProgress();
    }
  } finally {
    backupState.running = false;
    backupState.current = null;
  }
  results.sort((a, b) => a.name.localeCompare(b.name));
  const summary = { at: new Date(started).toISOString(), trigger, stamp: st, seconds: Math.round((Date.now() - started) / 1000), s3: settings.s3Configured, resumed: Boolean(pending), results };
  putSetting('backup_last_run', summary.at);
  putSetting('backup_last_result', JSON.stringify(summary));
  db.prepare('DELETE FROM settings WHERE key = ?').run(BACKUP_RUN_KEY);
  const bad = results.filter(r => !r.ok);
  const okCount = results.filter(r => r.ok).length;
  logEvent('backup.run', null, `Backed up ${okCount} of ${results.length} guest(s) on this host${settings.s3Configured ? ', each queued for S3' : ''}${bad.length ? `; problems: ${bad.map(r => `${r.name}: ${r.error}`).join('; ')}` : ''}`);
  if (bad.length) sendNotification(db, `AgentHotel: backup problems: ${bad.map(r => `${r.name}: ${r.error}`).join('; ')}`).catch(() => {});
  if (settings.s3Configured) reportUploads(st);
  return summary;
}

function queueUpload(name, st) {
  putSetting(BACKUP_UPLOADS_KEY, JSON.stringify(backups.queueAdd(getSetting(BACKUP_UPLOADS_KEY), { name, stamp: st })));
  drainUploads().catch(err => console.error('[Backup] Upload queue failed:', err.message));
}

// One upload's outcome: off the queue, into the record, and once a stamp has
// nothing left waiting, one event (and a notification for any that failed).
function finishUpload(item, result) {
  putSetting(BACKUP_UPLOADS_KEY, JSON.stringify(backups.queueRemove(getSetting(BACKUP_UPLOADS_KEY), item)));
  const record = backups.recordUpload(getSetting(BACKUP_UPLOADED_KEY), item.stamp, item.name, { ...result, at: new Date().toISOString() });
  putSetting(BACKUP_UPLOADED_KEY, JSON.stringify(record));
  console.log(`[Backup] ${item.name}: S3 ${result.s3}${result.seconds != null ? ` in ${result.seconds} s` : ''}${result.skipped ? ` (${result.skipped} file(s) already there)` : ''}`);
  reportUploads(item.stamp);
}

// Once a run is over and nothing of its stamp is left waiting: one event for
// its uploads, and a notification for any that failed. Called by the last
// upload, or by the run's end when the uploads kept up with it.
function reportUploads(st) {
  if (backupState.running) return;
  if (backups.parseQueue(getSetting(BACKUP_UPLOADS_KEY)).some(x => x.stamp === st)) return;
  let record = {};
  try { record = JSON.parse(getSetting(BACKUP_UPLOADED_KEY) || '{}'); } catch (_) {}
  const all = Object.entries(record[st] || {});
  if (!all.length) return;
  const failed = all.filter(([, r]) => r.s3 !== 'uploaded');
  const minutes = Math.round((Date.now() - Date.parse(st.replace(/T(\d\d)-(\d\d)-(\d\d)Z$/, 'T$1:$2:$3Z'))) / 60000);
  logEvent('backup.upload', null, `Copied ${all.length - failed.length} of ${all.length} backup(s) of ${st} to S3, done ${minutes} min after the run began${failed.length ? `; problems: ${failed.map(([n, r]) => `${n}: ${r.s3}`).join('; ')}` : ''}`);
  if (failed.length) sendNotification(db, `AgentHotel: S3 upload problems: ${failed.map(([n, r]) => `${n}: ${r.s3}`).join('; ')}`).catch(() => {});
}

// Works through the upload queue, one backup at a time, until nothing in it
// is ready. Started when a backup is queued, at start-up (a restart carries
// on) and every ten minutes (for retries).
async function drainUploads() {
  if (uploadState.running) return;
  const settings = backupSettings();
  if (!settings.s3Configured) return;
  uploadState.running = true;
  try {
    for (;;) {
      const item = backups.nextUpload(getSetting(BACKUP_UPLOADS_KEY));
      if (!item) break;
      const dir = path.join(backups.BACKUP_ROOT, item.name, item.stamp);
      if (!fs.existsSync(dir)) { finishUpload(item, { s3: 'failed: the copy on this host is gone' }); continue; }
      const started = Date.now();
      uploadState.current = { name: item.name, stamp: item.stamp, done: 0, total: dirBytes(dir), startedAt: new Date(started).toISOString() };
      try {
        const up = await backups.uploadBackup(settings.s3, item.name, item.stamp, dir, {
          onProgress: (done, total) => { uploadState.current = { ...uploadState.current, done, total }; }
        });
        await backups.pruneRemote(settings.s3, item.name, settings.keepRemote);
        finishUpload(item, { s3: 'uploaded', seconds: Math.round((Date.now() - started) / 1000), skipped: up.skipped });
      } catch (err) {
        const { queue, gaveUp } = backups.afterFailure(getSetting(BACKUP_UPLOADS_KEY), item, err.message);
        if (gaveUp) finishUpload(item, { s3: `failed: ${err.message}`, seconds: Math.round((Date.now() - started) / 1000) });
        else {
          putSetting(BACKUP_UPLOADS_KEY, JSON.stringify(queue));
          console.log(`[Backup] ${item.name}: S3 upload failed (${err.message}), trying again later`);
        }
      }
    }
  } finally {
    uploadState.running = false;
    uploadState.current = null;
  }
}

function checkBackupSchedule() {
  drainUploads().catch(err => console.error('[Backup] Upload queue failed:', err.message));
  const s = backupSettings();
  if (!s.enabled || backupState.running) return;
  // Due tonight, or a run (tonight's or one started from the panel) that a
  // restart cut short.
  if (!backups.isDue(new Date(), getSetting('backup_last_run'), s.hour)
    && !backups.resumable(getSetting(BACKUP_RUN_KEY))) return;
  runBackups('schedule').catch(err => console.error('[Backup] Run failed:', err.message));
}

// Settings for the Backups card. The S3 secret never leaves the server; the
// card sees whether one is stored and its last four characters.
function backupSettingsView() {
  const s = backupSettings();
  const secret = getSetting(backups.SECRET_KEY) || '';
  return {
    enabled: s.enabled, hour: s.hour, keepLocal: s.keepLocal, keepRemote: s.keepRemote,
    s3: { endpoint: s.s3.endpoint, region: getSetting('backup_s3_region') || '', bucket: s.s3.bucket, accessKey: s.s3.accessKey, prefix: s.s3.prefix, secretSet: Boolean(secret), secretLast4: secret ? secret.slice(-4) : '' },
    s3Configured: s.s3Configured
  };
}

app.get('/api/backups', requireAuth, (req, res) => {
  // Every guest that has backups, including ones since deleted: that is when
  // a backup is wanted most.
  const names = new Set(db.prepare('SELECT name FROM agents').all().map(a => a.name));
  try { for (const n of fs.readdirSync(backups.BACKUP_ROOT)) names.add(n); } catch (_) {}
  const agentsByName = Object.fromEntries(db.prepare('SELECT id, name FROM agents').all().map(a => [a.name, a.id]));
  let last = null;
  try { last = JSON.parse(getSetting('backup_last_result') || 'null'); } catch (_) {}
  const queue = backups.parseQueue(getSetting(BACKUP_UPLOADS_KEY));
  last = backups.withUploads(last, getSetting(BACKUP_UPLOADED_KEY), queue);
  res.json({
    settings: backupSettingsView(),
    running: backupState.running, current: backupState.current, last,
    uploads: {
      current: uploadState.current,
      waiting: queue.filter(x => !uploadState.current || x.name !== uploadState.current.name || x.stamp !== uploadState.current.stamp)
        .map(x => ({ name: x.name, stamp: x.stamp, attempts: x.attempts || 0, error: x.error || null, notBefore: x.notBefore || null }))
    },
    guests: [...names].sort().map(name => ({ name, agentId: agentsByName[name] || null, backups: backups.listLocal(name) }))
  });
});

app.put('/api/backups/settings', requireAuth, (req, res) => {
  const body = req.body || {};
  const map = {
    enabled: v => putSetting('backup_enabled', v ? 'true' : 'false'),
    hour: v => putSetting('backup_hour', String(parseInt(v, 10))),
    keepLocal: v => putSetting('backup_keep_local', String(parseInt(v, 10))),
    keepRemote: v => putSetting('backup_keep_remote', String(parseInt(v, 10))),
  };
  for (const [k, fn] of Object.entries(map)) if (body[k] !== undefined) fn(body[k]);
  const s3 = body.s3 || {};
  for (const k of ['endpoint', 'region', 'bucket', 'accessKey', 'prefix']) {
    if (s3[k] !== undefined) putSetting(`backup_s3_${k === 'accessKey' ? 'access_key' : k}`, String(s3[k]).trim());
  }
  // An empty secret keeps the stored one; clearSecret removes it.
  if (s3.secretKey) putSetting(backups.SECRET_KEY, String(s3.secretKey).trim());
  if (s3.clearSecret) putSetting(backups.SECRET_KEY, '');
  res.json(backupSettingsView());
});

// Tries the bucket with what is on the form, the stored secret filling in
// for an empty one, before anything is saved.
app.post('/api/backups/test', requireAuth, async (req, res) => {
  const s = backupSettings().s3;
  const f = req.body?.s3 || {};
  const c = {
    endpoint: (f.endpoint ?? s.endpoint).trim(), region: (f.region ?? s.region).trim() || 'auto', bucket: (f.bucket ?? s.bucket).trim(),
    accessKey: (f.accessKey ?? s.accessKey).trim(), secretKey: (f.secretKey || s.secretKey || '').trim(), prefix: (f.prefix ?? s.prefix).trim()
  };
  if (!c.endpoint || !c.bucket || !c.accessKey || !c.secretKey) return res.status(400).json({ error: 'Endpoint, bucket, access key and secret key are all needed' });
  try { res.json(await backups.testS3(c)); }
  catch (err) { res.status(400).json({ error: `${err.name || 'Error'}: ${err.message}` }); }
});

app.post('/api/backups/run', requireAuth, (req, res) => {
  if (backupState.running) return res.status(409).json({ error: `A backup is already running (${backupState.current || 'starting'})` });
  runBackups('panel').catch(err => console.error('[Backup] Run failed:', err.message));
  res.status(202).json({ started: true });
});

// Puts a backup back into the guest it was taken from: a backup of how it is
// now first (so a restore can be undone), then stop, replace each volume's
// contents, start. Lasts as long as that takes.
app.post('/api/agents/:id/restore', requireAuth, async (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const st = String(req.body?.stamp || '');
  if (!backups.STAMP_RE.test(st)) return res.status(400).json({ error: 'No such backup' });
  const rel = path.posix.join('backups', agent.name, st);
  const dir = path.join('/data', rel);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'agent.json'), 'utf8')); }
  catch (_) { return res.status(404).json({ error: 'No such backup' }); }
  if (manifest.agent?.id !== agent.id) {
    return res.status(409).json({ error: `This backup is of an earlier guest named ${agent.name} (${manifest.agent?.id}). Its volumes belong to that one; import it as a new guest instead.` });
  }
  if (deployQueue.has(agent.id) || backupState.running) return res.status(409).json({ error: 'Wait for the running deploy or backup to finish' });
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.tar.gz'));
  try {
    const before = await backupAgent(agent, backups.stamp());
    logEvent('agent.restore', agent.id, `Before restoring ${agent.name}, its current state was backed up as ${path.basename(before.dir)}`);
    if (composeManaged(agent.runtime)) {
      await runtimes[agent.runtime].stop(agent.id, JSON.parse(agent.config || '{}'));
    } else {
      await docker.getContainer(`agenthotel-${agent.id}`).stop().catch(() => {});
    }
    db.prepare("UPDATE agents SET status = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(agent.id);
    const { image, dataMountSource } = await getSelfInfo();
    for (const f of files) {
      const vol = f.slice(0, -'.tar.gz'.length);
      await docker.createVolume({ Name: vol });
      const [result] = await docker.run(image, ['sh', '-c', `find /vol -mindepth 1 -delete && tar xzf "/staging/${rel}/${f}" -C /vol`], new PassThrough(), {
        Tty: true, HostConfig: { Binds: [`${vol}:/vol`, `${dataMountSource}:/staging:ro`], AutoRemove: true }
      });
      if (result.StatusCode !== 0) throw new Error(`restore of ${vol} failed (exit ${result.StatusCode})`);
      // The guest is not started on a copy that does not match its backup;
      // the backup of how it was a moment ago is there to go back to.
      if (manifest.census && manifest.census[vol]) {
        volumeCensus.assertSame(vol, manifest.census[vol], await censusOfVolume(vol), `after restoring it (the state before is backed up as ${path.basename(before.dir)})`);
      }
    }
    await startAgentRuntime(agent);
    db.prepare("UPDATE agents SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(agent.id);
    logEvent('agent.restore', agent.id, `Restored ${agent.name} from the backup of ${st} (${files.length} volume(s))`);
    res.json({ restored: true, volumes: files.length, before: path.basename(before.dir) });
  } catch (err) {
    logEvent('agent.restore', agent.id, `Restore of ${agent.name} from ${st} failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/agents', requireAuth, async (req, res) => {
  let createdId = null;
  try {
    const { name, domain, quickStart } = req.body;
    const badDomain = domainProblem(domain);
    if (badDomain) return res.status(400).json({ error: badDomain });
    let image = req.body.image;
    let port = req.body.port;

    // A template is a recipe, not a runtime: deploying one fills in the form a
    // person would otherwise have filled in, then creates an ordinary agent on
    // the runtime it names. Until this existed the library listed templates
    // that could not be deployed at all — the button led to "Unknown runtime".
    let runtime = req.body.runtime;
    let config = req.body.config;
    let templateId = null;
    if (!runtimes[runtime]) {
      const template = getTemplate(runtime, runtimes);
      if (!template || !template.deploy) {
        return res.status(400).json({ error: `Unknown runtime: ${runtime}` });
      }
      try {
        // The two things the panel knows and the template cannot: where this
        // guest will answer, and what it is called. A stack that names its
        // containers after the agent can be deployed twice on one host.
        const filled = materializeDeploy(template.deploy, { ...(config || {}), DOMAIN: domain || '', AGENT_NAME: name });
        templateId = template.id;
        runtime = filled.runtime;
        config = filled.config;
        if (!image && filled.image) image = filled.image;
        if (!port && filled.port) port = filled.port;
      } catch (err) {
        return res.status(400).json({ error: `Template ${template.name}: ${err.message}` });
      }
    }

    const plugin = runtimes[runtime];
    if (!plugin) return res.status(400).json({ error: `Unknown runtime: ${runtime}` });

    // The name flows into container/volume names — keep it strict.
    if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      return res.status(400).json({ error: 'Invalid name: use lowercase letters, digits and hyphens, starting with a letter or digit' });
    }

    // Compose deploy would crash on writeFileSync(undefined) without a compose file.
    if (runtime === 'compose' && !(config && config.COMPOSE_FILE)) {
      return res.status(400).json({ error: 'COMPOSE_FILE is required for compose agents' });
    }

    const id = `${runtime}-${name}-${Date.now()}`;
    createdId = id;

    // Auto-inject provider API keys + default models (shared with mcp.js).
    const finalConfig = await injectProviderEnv(db, config, plugin, { id, name });

    const agentConfig = plugin.buildConfig({ name, domain, image, port, config: finalConfig });

    db.prepare(`
      INSERT INTO agents (id, name, runtime, domain, image, port, config, status, template)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'creating', ?)
    `).run(id, name, runtime, domain, image || plugin.defaultImage, port || plugin.defaultPort, JSON.stringify(agentConfig), templateId);

    // Handle compose runtime separately
    if (composeManaged(runtime)) {
      await enqueueDeploy(() => plugin.deploy(id, name, agentConfig, plugin), id, { kind: 'create', trigger: 'panel', config: agentConfig });
      await attachComposeRoute({ id }, plugin, agentConfig, domain);
    } else {
      await enqueueDeploy(() => deployAgent(id, name, runtime, domain, image || plugin.defaultImage, port || plugin.defaultPort, agentConfig, plugin), id, { kind: 'create', trigger: 'panel', config: agentConfig }, { heavy: !(await deployIsLight(runtime, plugin)) });
    }

    db.prepare("UPDATE agents SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
    logEvent('agent.create', id, `Created agent ${name}`);
    res.json({ id, name, status: 'running' });
  } catch (err) {
    console.error('Create agent error:', err);
    // Delete only the row this request created — never pattern-match, that
    // wiped other agents' rows.
    if (createdId) {
      db.prepare('DELETE FROM agents WHERE id = ?').run(createdId);
      await gatewayKeys.release(db, createdId).catch(() => {});
    }
    res.status(500).json({ error: err.message });
  }
});

// Moving an agent to another hotel (lib/transfers.js). This hotel issues a
// one-time URL; the other hotel fetches the agent's export from it, server to
// server, with POST /api/agents/import-from.
function hotelBaseUrl(req) {
  const panel = db.prepare("SELECT value FROM settings WHERE key = 'panel_domain'").get()?.value;
  if (panel) return `https://${panel}`;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

async function agentContainerRunning(agent) {
  try {
    const info = await docker.getContainer(containerNameFor(runtimes, agent)).inspect();
    return !!info.State.Running;
  } catch (_) { return false; }
}

// Issue a ticket. With data, the agent must be stopped by the time the other
// hotel pulls: stopOnPull (the default for a move) stops it then, so it keeps
// serving until the last moment and never runs in two hotels at once.
async function issueTransfer(agentId, { includeData = true, stopOnPull = true, base }) {
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);
  if (!agent) throw importError(404, 'Agent not found');
  if (includeData && !stopOnPull && await agentContainerRunning(agent)) {
    throw importError(400, 'With its data, the agent must be stopped — stop it, or let the pull stop it (stopOnPull)');
  }
  const { token, expiresAt } = transfers.issue(db, agent.id, { includeData, stopOnPull });
  logEvent('agent.transfer', agent.id, `Transfer ticket issued for ${agent.name}${includeData ? ' with its data' : ' (config only)'}, valid until ${new Date(expiresAt).toISOString()}`);
  return { url: transfers.ticketUrl(base, token), expiresAt: new Date(expiresAt).toISOString(), includeData, stopOnPull, agent: agent.name };
}

app.post('/api/agents/:id/transfer', requireAuth, async (req, res) => {
  try {
    res.json(await issueTransfer(req.params.id, {
      includeData: req.body?.includeData !== false,
      stopOnPull: req.body?.stopOnPull !== false,
      base: hotelBaseUrl(req)
    }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// The pull. No login: the ticket is the credential — one use, one hour.
// Throttled per address, so tickets cannot be guessed at speed.
app.get('/api/transfer/:token', async (req, res) => {
  const ip = clientIp(req);
  const seen = rateHit('transfer', ip, 30, 15 * 60 * 1000);
  if (!seen.allowed) {
    res.set('Retry-After', String(seen.retryAfter));
    return res.status(429).json({ error: 'Too many transfer requests — try again later' });
  }
  const claimed = transfers.claim(db, req.params.token, { by: ip });
  if (claimed.error) {
    const message = { unknown: 'No such transfer ticket', expired: 'This transfer ticket has expired — issue a new one', used: 'This transfer ticket was already used — issue a new one' }[claimed.error];
    return res.status(claimed.error === 'unknown' ? 404 : 410).json({ error: message });
  }
  const ticket = claimed.ticket;
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(ticket.agent_id);
  if (!agent) return res.status(404).json({ error: 'The agent on this ticket no longer exists' });
  try {
    if (ticket.include_data && ticket.stop_on_pull && await agentContainerRunning(agent)) {
      try { await docker.getContainer(containerNameFor(runtimes, agent)).stop(); } catch (e) { /* already stopping */ }
      db.prepare("UPDATE agents SET status = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(agent.id);
      logEvent('agent.transfer', agent.id, `${agent.name} stopped for its move to another hotel`);
    }
    await writeAgentExport(agent, !!ticket.include_data, res, {
      to: ip,
      beforeWrite: () => {
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${agent.name}.zip"`);
      }
    });
    const stoppedHere = ticket.include_data && ticket.stop_on_pull;
    logEvent('agent.transfer', agent.id, `${agent.name} was pulled by another hotel (${ip})${ticket.include_data ? ' with its data' : ', config only'}. ${stoppedHere ? 'It stays here, stopped, until you delete it' : 'It still runs here'}`);
  } catch (err) {
    logEvent('agent.transfer', agent.id, `Transfer of ${agent.name} failed: ${err.message}`);
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
    else res.end();
  }
});

// Pulling an agent from another hotel takes as long as its data takes to
// travel, so it runs in the background and is followed by polling (importJobs,
// declared with the transfer module near the top).

function startImportFrom(rawUrl) {
  const url = transfers.parseTicketUrl(rawUrl);
  const id = crypto.randomBytes(8).toString('hex');
  const from = new URL(url).host;
  const job = { id, status: 'downloading', from, bytes: 0, total: null, startedAt: Date.now(), finishedAt: null, agent: null, error: null };
  importJobs.set(id, job);
  for (const [key, old] of importJobs) if (old.finishedAt && Date.now() - old.finishedAt > 60 * 60 * 1000) importJobs.delete(key);
  const tmpZip = path.join(os.tmpdir(), `transfer-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.zip`);
  (async () => {
    try {
      await fetchToFile(url, tmpZip, { onProgress: (bytes, total) => { job.bytes = bytes; job.total = total; } });
      job.status = 'importing';
      job.agent = await importAgentZip(tmpZip, { source: `the hotel at ${from}` });
      job.status = 'done';
    } catch (err) {
      job.status = 'failed';
      job.error = err.message;
      logEvent('agent.import', null, `Import from the hotel at ${from} failed: ${err.message}`);
    } finally {
      job.finishedAt = Date.now();
      fs.unlink(tmpZip, () => {});
    }
  })();
  return job;
}

app.post('/api/agents/import-from', requireAuth, (req, res) => {
  try {
    res.status(202).json(startImportFrom(req.body?.url));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/agents/import-from/:job', requireAuth, (req, res) => {
  const job = importJobs.get(req.params.job);
  if (!job) return res.status(404).json({ error: 'No such import' });
  res.json(job);
});

// Import an agent from an export zip on disk — an upload, or a pull from
// another hotel (lib/transfers.js). The agent is created stopped; volumes/*.tar
// entries are restored into fresh volumes named for the new agent id. Any
// failure takes the row and the volumes it created with it. `source` names
// where it came from, for the event log.
function importError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function importAgentZip(tmpZip, { source = 'zip' } = {}) {
  let stagedZip = null;
  let importedId = null;
  let a = null;
  let zip = null;
  const createdVolumes = [];
  try {
    let manifest;
    try {
      zip = await openExportZip(tmpZip);
      const text = await zip.readText('agent.json');
      if (text === null) throw new Error('agent.json not found in zip');
      manifest = JSON.parse(text);
    } catch (err) {
      throw importError(400, 'Not a valid AgentHotel service zip: ' + err.message);
    }

    if (manifest.app !== 'agenthotel-agent' || !manifest.agent) {
      throw importError(400, 'Not a valid AgentHotel service zip');
    }

    a = manifest.agent;
    if (!a.name || !/^[a-z0-9][a-z0-9-]*$/.test(a.name)) {
      throw importError(400, 'Invalid agent name in export file');
    }
    const plugin = runtimes[a.runtime];
    if (!plugin) {
      throw importError(400, `Unknown runtime in export file: ${a.runtime}`);
    }

    // Refuse to clobber anything that already exists on this instance.
    if (db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name)) {
      throw importError(409, `Agent "${a.name}" already exists — delete or rename it first`);
    }
    const badDomain = domainProblem(a.domain);
    if (badDomain) throw importError(400, `The export's domain cannot be used here: ${badDomain}`);
    if (a.domain && db.prepare('SELECT id FROM agents WHERE domain = ?').get(a.domain)) {
      throw importError(409, `Domain "${a.domain}" is already used by another agent`);
    }

    const id = `${a.runtime}-${a.name}-${Date.now()}`;
    db.prepare(`
      INSERT INTO agents (id, name, runtime, domain, image, port, config, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'stopped')
    `).run(id, a.name, a.runtime, a.domain || null,
      a.image || plugin.defaultImage, a.port || plugin.defaultPort,
      JSON.stringify(a.config || {}));
    // From here on a failure must take the row and every volume it created
    // with it. An import that died half way used to leave an agent that could
    // not be started and a name that could not be reused (review, 2026-09-19).
    importedId = id;

    // Restore volume data, if the export included any. Volume entries carry
    // the OLD agent id in their name — remap to the new id's naming scheme.
    const volumeEntries = zip.names
      .filter(n => n.startsWith('volumes/') && n.endsWith('.tar'));
    let volumesRestored = 0;
    if (volumeEntries.length > 0) {
      if (!a.id) {
        logEvent('agent.import', id, `Imported agent ${a.name} WITHOUT volume data (export lacks source id)`);
      } else {
        const { image, dataMountSource } = await getSelfInfo();
        stagedZip = `/data/imports/${id}.zip`;
        fs.mkdirSync(path.dirname(stagedZip), { recursive: true });
        fs.copyFileSync(tmpZip, stagedZip);

        // What each volume held when it was exported (exports since
        // 2026-10-29). An older export carries none and is unpacked unchecked.
        let census = null;
        try { census = JSON.parse((await zip.readText('volumes/census.json')) || 'null'); } catch (_) { census = null; }
        if (!census) console.log(`[Import] ${a.name}: the export carries no census (an older hotel); its volumes are unpacked without a check`);
        const customProject = composeManaged(a.runtime) && a.config && a.config.COMPOSE_PROJECT;
        const oldPrefixes = [`agenthotel-${a.id}-`, `agenthotel-${a.id}_`];
        if (customProject) oldPrefixes.push(`${a.config.COMPOSE_PROJECT}_`);
        for (const entryName of volumeEntries) {
          const oldVol = path.basename(entryName, '.tar');
          const prefix = oldPrefixes.find(p => oldVol.startsWith(p));
          if (!prefix) continue; // not one of this agent's volumes — skip
          const suffix = oldVol.slice(prefix.length);
          // Match the naming the next deploy will use: custom compose
          // projects keep their project prefix, everything else gets the
          // new agent id.
          const newVol = (prefix === `${a.config?.COMPOSE_PROJECT}_` && customProject)
            ? `${a.config.COMPOSE_PROJECT}_${suffix}`
            : `agenthotel-${id}${prefix.endsWith('_') ? '_' : '-'}${suffix}`;
          await docker.createVolume({ Name: newVol });
          createdVolumes.push(newVol);
          const [result] = await docker.run(image,
            ['node', '/app/lib/restore-volume.js', stagedZip.replace(/^\/data/, '/staging'), entryName, '/vol'],
            new PassThrough(), {
              Tty: true,
              HostConfig: { Binds: [`${dataMountSource}:/staging:ro`, `${newVol}:/vol`], AutoRemove: true }
            });
          if (result.StatusCode !== 0) {
            throw new Error(`restore of volume ${newVol} failed with exit code ${result.StatusCode}`);
          }
          // A broken archive can unpack with exit 0; the census says whether
          // everything arrived, and a mismatch rolls the whole import back.
          if (census && census[oldVol]) {
            volumeCensus.assertSame(oldVol, census[oldVol], await censusOfVolume(newVol), 'after unpacking it here');
          }
          volumesRestored++;
        }
      }
    }

    logEvent('agent.import', id, `Imported agent ${a.name} from ${source}${volumesRestored ? ` (${volumesRestored} volume(s) restored)` : ''}`);
    return { id, name: a.name, domain: a.domain || null, status: 'stopped', volumesRestored };
  } catch (err) {
    if (importedId) {
      try { db.prepare('DELETE FROM agents WHERE id = ?').run(importedId); } catch (e) {}
      for (const name of createdVolumes) {
        try { await docker.getVolume(name).remove(); } catch (e) {}
      }
      logEvent('agent.import', importedId, `Import of ${a?.name || importedId} failed and was rolled back: ${err.message}`);
    }
    throw err;
  } finally {
    if (zip) zip.close();
    if (stagedZip) fs.unlink(stagedZip, () => {});
  }
}

// Per-service import: accepts the zip produced by GET /api/agents/:id/export
// as a raw body (streamed to disk — volume data can make these large).
app.post('/api/agents/import', requireAuth, async (req, res) => {
  const tmpZip = path.join(os.tmpdir(), `import-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.zip`);
  const done = trackMove({ kind: 'upload' });
  try {
    await pipeline(req, fs.createWriteStream(tmpZip));
    res.json(await importAgentZip(tmpZip));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    done();
    fs.unlink(tmpZip, () => {});
  }
});

// The deploy queue (lib/deployScheduler.js says how it decides): a deploy that
// may build or pull an image runs alone, since concurrent builds can saturate
// the host and take the panel itself down with it; one whose image is already
// there runs beside up to DEPLOY_CONCURRENCY - 1 others (default 3; 1 puts
// every deploy back in single file). One agent's deploys never overlap.
//
// deployQueue holds each agent's place while its deploy waits or runs, so the
// health sweep can tell a deploy waiting its turn behind a long build from one
// that is stuck (lib/deploysInFlight.js).
const deployScheduler = require('./lib/deployScheduler').createDeployScheduler({
  limit: Math.max(1, parseInt(process.env.DEPLOY_CONCURRENCY, 10) || require('./lib/deployScheduler').DEFAULT_LIMIT)
});
const deployQueue = deployScheduler.entries;
// meta { kind, trigger, config } names the deploy in its log; config's secret
// values are masked out of it. heavy: false only when the caller knows the
// deploy builds nothing (deployIsLight); unsaid, a deploy is heavy.
function enqueueDeploy(work, agentId = null, meta = {}, { heavy = true } = {}) {
  const logId = agentId ? deployLog.queued(agentId, meta) : null;
  const ahead = deployScheduler.size();
  if (logId && ahead > 0) deployLog.line(`${ahead} deploy(s) running or waiting; this one ${heavy ? 'may build, so it runs alone' : 'builds nothing and may run beside others'}`, agentId);
  // The update markers (lib/agentUpdates.js) describe what was deployed; a
  // finished deploy makes them stale, so the next look recomputes.
  const { done } = deployScheduler.enqueue(
    () => (logId ? deployLog.run(logId, agentId, work) : work()),
    { key: agentId, heavy, onLeave: () => require('./lib/agentUpdates').invalidate() }
  );
  return done;
}

// Whether a deploy of this runtime builds and pulls nothing: its image is
// built from the shared template and is already here, and nobody asked for a
// rebuild. Everything else counts as heavy: a compose stack (it may build its
// own images), a runtime that prepares its own build (Git App rebuilds on
// every deploy), a docker-app (it pulls), a template whose image is missing.
async function deployIsLight(runtime, plugin, { rebuildImage = false } = {}) {
  if (rebuildImage || !plugin || composeManaged(runtime)) return false;
  if (runtime === 'docker-app' || typeof plugin.prepareBuild === 'function') return false;
  if (!fs.existsSync(path.join('/templates', runtime, 'Dockerfile'))) return false;
  try { await docker.getImage(`${runtime}-agenthotel:latest`).inspect(); return true; }
  catch (e) { return false; }
}

// Build progress, per agent, while an image is being built. Docker streams
// every step and every pulled layer; the panel used to keep that only to show
// a tail on failure, so a 20-minute build read as a card saying "creating"
// and a create request that a proxy cut off with an HTML error page. The
// entry lives in memory (like the upgrade log) and is read by
// GET /api/agents/:id/build-log while the card is in creating/redeploying.
const buildProgress = new Map();

// Images a rebuild left dangling, removed once the agent's new container is
// healthy and no container uses them — see lib/replacedImages.js.
const replacedImages = require('./lib/replacedImages').createReplacedImages(docker);

// Called once a new container is up. An agent whose build replaced an image
// waits for its new container to settle healthy first; any other deploy can
// sweep at once, since it may have moved the last container off an image an
// earlier rebuild of a shared template replaced.
//
// Only what was retired up to now is this deploy's to release: a later
// redeploy of the same agent may already be building, and the image it
// replaces stays until that deploy's own container has proved healthy.
function sweepReplacedImages(agent, plugin) {
  const { waitUntilSettled } = require('./lib/replacedImages');
  const fetch = require('node-fetch');
  const upTo = replacedImages.mark();
  const ready = replacedImages.holds(agent.id, upTo)
    ? waitUntilSettled(async () => {
        const r = await evaluateHealth(docker, fetch, agent, plugin);
        return r.healthy && !r.starting;
      })
    : Promise.resolve(true);
  ready.then(healthy => {
    if (!healthy) {
      console.warn(`[Images] ${agent.name || agent.id} did not settle healthy; keeping the image its build replaced`);
      return;
    }
    replacedImages.release(agent.id, upTo);
    return replacedImages.sweep();
  }).catch(err => console.warn(`[Images] Cleanup after deploying ${agent.id} failed: ${err.message}`));
}

function noteBuildEvent(id, o) {
  const p = buildProgress.get(id);
  if (!p) return;
  if (o.stream) {
    const line = String(o.stream).trim();
    if (!line) return;
    const m = /^Step (\d+)\/(\d+)\s*:\s*(.*)$/.exec(line);
    if (m) { p.step = parseInt(m[1]); p.total = parseInt(m[2]); p.line = m[3].trim(); }
    else p.line = line.slice(0, 160);
    deployLog.line(line, id);
    p.lines.push(line.slice(0, 200));
    if (p.lines.length > 60) p.lines.shift();
    return;
  }
  // Pull events arrive per layer with current/total bytes. Aggregating them
  // is what turns "Downloading" into a number the operator can watch move.
  if (o.status && o.id && o.progressDetail && o.progressDetail.total) {
    p.pulls[o.id] = { current: o.progressDetail.current || 0, total: o.progressDetail.total };
    const cur = Object.values(p.pulls).reduce((a, x) => a + x.current, 0);
    const tot = Object.values(p.pulls).reduce((a, x) => a + x.total, 0);
    p.pullPercent = tot ? Math.min(100, Math.round((cur / tot) * 100)) : null;
    p.line = `${o.status} base image ${p.pullPercent}%`;
    // Every 10%, not every chunk: a pull reports thousands of them.
    const decile = Math.floor((p.pullPercent || 0) / 10);
    if (decile > (p.loggedDecile ?? -1)) { p.loggedDecile = decile; deployLog.line(`Pulling base image: ${p.pullPercent}%`, id); }
  } else if (o.status && !o.id) {
    p.line = String(o.status).slice(0, 160);
    deployLog.line(p.line, id);
  } else if (o.error) {
    deployLog.line(`ERROR: ${o.error}`, id);
  }
}

// Build (or confirm) the image an agent will run, touching no container.
//
// Split out of deployAgent so a redeploy can build first and swap second. It
// used to build in place, after the old container was already gone: an
// OpenClaw rebuild took the guest down for the full twenty minutes, and a Git
// App guest — which rebuilds on every redeploy — went down for its build every
// time. The old container can keep serving until the new image exists.
async function ensureAgentImage(id, name, runtime, image, config, plugin, { rebuildImage = false, alreadyBuilt = false, onSource = null } = {}) {
  const baseImage = `${runtime}-agenthotel:latest`;
  let imageToRun = image;
  // Build args a runtime wants stamped into the image (git-app: the commit).
  let buildArgs = null;
  // Paths inside the context that are never packed (git-app: its .git).
  let buildExclude = [];

  // A runtime may supply its own build context instead of using the shared
  // template directory — Git App clones a repository and builds that. Such an
  // image is tagged per agent, because two Git App guests are two different
  // repositories and cannot share one image the way agents of a runtime share
  // their template's.
  let buildContext = path.join('/templates', runtime);
  let buildTag = baseImage;
  let buildDockerfile = 'Dockerfile';
  let forceRebuild = rebuildImage;
  if (typeof plugin.prepareBuild === 'function') {
    const prepared = await plugin.prepareBuild(id, config);
    buildContext = prepared.contextDir;
    buildTag = prepared.imageTag;
    if (prepared.dockerfile) buildDockerfile = prepared.dockerfile;
    // A runtime that always rebuilds (Git App fetches its ref every deploy)
    // says so here. It must not override a caller that has just built the
    // image itself, or the work happens twice — once before the container is
    // torn down and once after.
    if (prepared.rebuild && !alreadyBuilt) forceRebuild = true;
    if (prepared.buildArgs) buildArgs = prepared.buildArgs;
    if (prepared.exclude) buildExclude = prepared.exclude;
    if (prepared.commit) console.log(`Building ${name} from commit ${prepared.commit}`);
    if (prepared.commit) deployLog.setCommit(id, prepared.commitFull || prepared.commit);
    if (prepared.commit && onSource) onSource(prepared.commit);
  }

  let dockerfilePath = null;
  if (runtime !== 'docker-app') {
    dockerfilePath = path.join(buildContext, buildDockerfile);
    if (fs.existsSync(dockerfilePath)) {
      // The template image is normally built once and reused, so editing a
      // template has no effect until someone asks for a rebuild. Rebuilding
      // re-tags baseImage; containers already running keep their old image id
      // (it just becomes dangling), so this is safe with a live fleet.
      let needsBuild = true;
      if (alreadyBuilt) forceRebuild = false;
      if (!forceRebuild) {
        try {
          await docker.getImage(buildTag).inspect();
          console.log(`Using existing image: ${buildTag}`);
          imageToRun = buildTag;
          needsBuild = false;
        } catch (e) {
          // Image doesn't exist — fall through and build it.
        }
      }
      if (needsBuild) {
        console.log(`${forceRebuild ? 'Rebuilding' : 'Building'} image: ${buildTag}`);
        buildProgress.set(id, { startedAt: Date.now(), image: buildTag, step: 0, total: 0, line: 'Preparing build context', lines: [], pulls: {}, pullPercent: null, done: false, error: null });
        // What the tag points at now. Once the build retags it, that image is
        // dangling, and it is removed after the new container proves healthy.
        const previousImageId = await docker.getImage(buildTag).inspect().then(i => i.Id, () => null);
        const tarStream = packContext(buildContext, { exclude: buildExclude });
        // forcerm: remove intermediate containers even when the build fails or is
        // cut off — an upgrade that killed a build mid-RUN left a ~1.5 GB one.
        const stream = await docker.buildImage(tarStream, { t: buildTag, pull: true, dockerfile: buildDockerfile, forcerm: true, ...(buildArgs ? { buildargs: buildArgs } : {}) });
        let buildOutput;
        try {
          buildOutput = await new Promise((resolve, reject) => {
            docker.modem.followProgress(stream, (err, output) => err ? reject(err) : resolve(output), o => noteBuildEvent(id, o));
          });
        } catch (err) {
          const p = buildProgress.get(id);
          if (p) { p.done = true; p.finishedAt = Date.now(); p.error = err.message; p.line = `Build failed: ${err.message}`.slice(0, 200); }
          throw err;
        }
        // A failed RUN arrives as an error entry in the output, not as a
        // rejection — and when the tag already existed, the old image still
        // answers to it, so the check below passed and the agent came back
        // on the previous build with the deploy marked succeeded. A Hermes
        // rebuild that ran out of disk at apt-get looked exactly like an
        // upgrade that worked (agenthotel.example.com, 2026-10-17).
        const failed = (buildOutput || []).find(o => o && (o.error || o.errorDetail));
        if (failed) {
          const message = String(failed.error || failed.errorDetail?.message || 'build step failed').trim();
          const tail = (buildOutput || [])
            .map(o => o.stream || o.error || '')
            .join('').trim().split('\n').slice(-12).join('\n');
          const p = buildProgress.get(id);
          if (p) { p.done = true; p.finishedAt = Date.now(); p.error = message; p.line = `Build failed: ${message}`.slice(0, 200); }
          throw new Error(`Image build failed: ${message}\n${tail}`);
        }
        // Build failures can slip through followProgress without an error
        // (seen with buildkit: stream ends, no image tagged, deploy later
        // dies with a confusing "No such image"). Verify the image exists
        // and surface the tail of the build log if it doesn't.
        let builtImageId = null;
        try {
          builtImageId = (await docker.getImage(buildTag).inspect()).Id;
        } catch (e) {
          const tail = (buildOutput || [])
            .map(o => o.stream || o.error || o.status || '')
            .join('').trim().split('\n').slice(-15).join('\n');
          const p = buildProgress.get(id);
          if (p) { p.done = true; p.finishedAt = Date.now(); p.error = 'Image build did not produce an image'; p.line = p.error; }
          throw new Error(`Image build did not produce ${buildTag}. Build log tail:\n${tail}`);
        }
        { const p = buildProgress.get(id); if (p) { p.done = true; p.finishedAt = Date.now(); p.line = 'Image built — starting container'; } }
        // Retires what the tag pointed at before, and whatever this panel last
        // built under it — a build that overlapped this one read the same
        // "before". An unchanged build reproduces the same id; then nothing
        // was replaced.
        replacedImages.rebuilt({ tag: buildTag, agentId: id, previousImageId, builtImageId });
        imageToRun = buildTag;
      }
    }
  }
  return { imageToRun, dockerfilePath };
}

async function deployAgent(id, name, runtime, domain, image, port, config, plugin, { rebuildImage = false, alreadyBuilt = false } = {}) {
  const containerName = `agenthotel-${id}`;

  // Optional memory cap (MB) — guards the host against a single agent
  // OOMing the whole fleet. Stripped from config so it doesn't leak into
  // the container's environment.
  // Resource guardrails: every agent gets a CPU/memory ceiling and lower
  // scheduling priority than the panel, so a runaway agent can never starve
  // the panel or freeze the host (panel containers run with high cpu-shares
  // and a negative oom_score_adj — see docker-compose.yml). Defaults come
  // from host-wide env vars; per-agent overrides live in the agent config
  // (MEMORY_LIMIT_MB / CPU_LIMIT / PIDS_LIMIT). Set a very high value to opt out.
  const { MEMORY_LIMIT_MB, CPU_LIMIT, PIDS_LIMIT, [containerRuntime.CONFIG_KEY]: _containerRuntime, ...envConfig } = config;
  // The runtime the guest runs under (lib/containerRuntime.js). Checked before
  // the image is built, so a guest that asked for one this host lacks fails at
  // once and clearly rather than at createContainer.
  const isolation = guestRuntime(config);
  await containerRuntime.assertRuntimeUsable(docker, isolation.name);
  // Tell the guest which hostnames it answers to. A container cannot discover
  // this — it sees a Host header per request and never learns the set — so a
  // guest that serves several sites cannot tell a domain routed here with
  // nothing behind it from one that was never configured. Both look fine from
  // the outside, which is what makes that failure hard to catch.
  {
    const hosts = [domain, ...parseDomainAliases(config, domain)].filter(Boolean);
    if (hosts.length) envConfig.AGENTHOTEL_DOMAINS = hosts.join(',');
  }
  // A runtime may need more than the host default just to finish booting.
  // OpenClaw npm-installs its codex plugin on first start; at 1024 MB that
  // install is OOM-killed (~700 MB RSS on top of the gateway), startup
  // migrations never complete, the gateway refuses to report ready, and the
  // agent 502s forever. It failed 100% of the time out of the box. So a plugin
  // can declare a floor, and we take the larger of that and the host default —
  // a generous DEFAULT_AGENT_MEM_MB still wins, a frugal one cannot drop a
  // runtime below what it needs to start. An explicit per-agent
  // MEMORY_LIMIT_MB always overrides both.
  const runtimeFloorMB = parseInt(plugin.defaultMemoryMB) || 0;
  const hostDefaultMB = parseInt(process.env.DEFAULT_AGENT_MEM_MB) || 1024;
  const memLimitMB = parseInt(MEMORY_LIMIT_MB) || Math.max(runtimeFloorMB, hostDefaultMB);
  const cpuLimit = parseFloat(CPU_LIMIT) || parseFloat(process.env.DEFAULT_AGENT_CPU) || 1;
  const pidsLimit = resolvePidsLimit(PIDS_LIMIT, process.env.DEFAULT_AGENT_PIDS);

  // The image is built before anything is torn down — by the caller when it
  // wants the old container to keep serving meanwhile, and here otherwise. A
  // caller that pre-built passes rebuildImage false, so this finds the fresh
  // image and starts it.
  const built = await ensureAgentImage(id, name, runtime, image, config, plugin, { rebuildImage, alreadyBuilt });
  let imageToRun = built.imageToRun;
  const dockerfilePath = built.dockerfilePath;
  let volumes = [];

  if (runtime !== 'docker-app' && dockerfilePath) {
    if (fs.existsSync(dockerfilePath)) {
      const dockerfileContent = fs.readFileSync(dockerfilePath, 'utf8');
      const volumeMatches = dockerfileContent.match(/^VOLUME\s+(.+)$/gm);
      if (volumeMatches) {
        volumeMatches.forEach(match => {
          const volumeSpec = match.replace(/^VOLUME\s+/, '').replace(/[\[\]"]/g, '').trim();
          const volumePaths = volumeSpec.split(/[\s,]+/).filter(p => p && p.startsWith('/'));
          volumePaths.forEach(volumePath => {
            const safeName = volumePath.replace(/\//g, '-').replace(/^-/, '').replace(/[^a-zA-Z0-9_.-]/g, '');
            if (safeName) {
              volumes.push(`agenthotel-${id}-${safeName}:${volumePath}`);
            }
          });
        });
      }
    }
  }
  
  if (config.volumes && Array.isArray(config.volumes)) {
    // Again at deploy, because a config saved before the check existed would
    // otherwise still mount whatever it named.
    require('./lib/volumes').assertSafeVolumes(config.volumes);
    config.volumes.forEach(vol => {
      if (typeof vol === 'string' && vol.includes(':')) {
        if (vol.startsWith('/')) {
          // Absolute host path (docker-app VOLUMES) — bind mount as-is,
          // preserving any :ro/:rw suffix.
          volumes.push(vol);
        } else {
          const [hostPath, containerPath] = vol.split(':');
          if (hostPath && containerPath) {
            volumes.push(`agenthotel-${id}-${hostPath}:${containerPath}`);
          }
        }
      }
    });
  }
  
  // Docker creates a volume for every VOLUME the IMAGE declares — including
  // ones inherited from the base image, which never appear in the template's
  // own Dockerfile text. Those got no -v mapping, so Docker minted an
  // anonymous volume per container. The consequences were severe and silent:
  // the state lived somewhere the panel did not manage, a redeploy swapped in
  // a fresh empty volume and stranded the old one, exports omitted it
  // entirely, and the leak was invisible because the orphan view only matches
  // the agenthotel- prefix. hermes keeps ALL of its state in /opt/data,
  // declared by nousresearch/hermes-agent and absent from our Dockerfile.
  // Ask the image what it actually declares instead of guessing from text.
  try {
    const imageInfo = await docker.getImage(imageToRun).inspect();
    const declared = Object.keys((imageInfo && imageInfo.Config && imageInfo.Config.Volumes) || {});
    const mapped = new Set(volumes.map(v => v.split(':')[1]).filter(Boolean));
    for (const volumePath of declared) {
      if (!volumePath.startsWith('/') || mapped.has(volumePath)) continue;
      const safeName = volumePath.replace(/\//g, '-').replace(/^-/, '').replace(/[^a-zA-Z0-9_.-]/g, '');
      if (!safeName) continue;
      volumes.push(`agenthotel-${id}-${safeName}:${volumePath}`);
      console.log(`[Deploy] Naming inherited image volume ${volumePath} for ${id}`);
    }
  } catch (err) {
    // Not inspectable (e.g. a docker-app image not pulled yet on first deploy)
    // — fall back to the Dockerfile-derived list rather than failing the deploy.
    console.warn(`[Deploy] Could not read declared volumes from ${imageToRun}: ${err.message}`);
  }

  if (volumes.length === 0) {
    volumes = [`agenthotel-${id}-data:/data`];
  }
  
  const envVars = plugin.buildEnv(envConfig);
  const containerConfig = {
    name: containerName,
    Image: imageToRun,
    Env: envVars,
    ExposedPorts: { [`${port}/tcp`]: {} },
    HostConfig: {
      // No PortBindings: agents are reached via the internal docker network +
      // Caddy. Publishing a random public host port would bypass Caddy.
      RestartPolicy: { Name: 'unless-stopped' },
      // Cap json-file logs — a chatty agent would otherwise fill the disk
      // over time. Applies to newly created containers (i.e. on redeploy).
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      Memory: memLimitMB * 1024 * 1024,
      NanoCpus: Math.round(cpuLimit * 1e9),
      // Lose the CPU contention battle against the panel (which runs at
      // 2048 shares), get OOM-killed before it, and never fork-bomb the host.
      CpuShares: 256,
      PidsLimit: pidsLimit,
      OomScoreAdj: 500,
      Binds: volumes
    },
    Labels: {
      'agenthotel.agent': 'true',
      'agenthotel.id': id,
      'agenthotel.runtime': runtime,
      'agenthotel.name': name
    }
  };

  if (isolation.name) {
    containerConfig.HostConfig.Runtime = isolation.name;
    containerConfig.Labels['agenthotel.container-runtime'] = isolation.name;
  }

  if (runtime === 'hermes') {
    containerConfig.Cmd = ['gateway', 'run'];
  }

  if (domain) {
    containerConfig.Labels['agenthotel.domain'] = domain;
  }

  const networkRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('default_network');
  const networkName = networkRow?.value || 'agenthotel_agenthotel';

  const container = await docker.createContainer(containerConfig);
  try {
    await container.start();

    const network = docker.getNetwork(networkName);
    await network.connect({ Container: containerName });

    const layout = routeLayoutOf(plugin, config, domain, port);
    if (domain) {
      await addCaddyRoute(domain, containerName, port, layout);
    }
    for (const alias of agentAliases(config, domain)) {
      await addCaddyRoute(alias, containerName, port, layout);
    }
  } catch (err) {
    // Roll back a partially deployed container so a retry doesn't collide
    // with the leftover container name.
    try { await container.remove({ force: true }); } catch (e) {}
    throw err;
  }

  // In the background: the deploy is done, and a failed cleanup is logged,
  // never thrown.
  sweepReplacedImages({ id, name, port, config: JSON.stringify(config) }, plugin);

  // Hermes needs its model: block in /opt/data/config.yaml overridden. The image
  // bakes `provider: auto` + an OpenRouter base_url. We patch config.yaml (base64,
  // preserving other sections) then SIGHUP the gateway so it re-reads (s6
  // auto-respawns it; SIGHUP keeps Docker networks intact). This runs async —
  // deployAgent returns immediately once the container is up/routed.
  // generateConfig returns null when hermes should be left to resolve the
  // model from the environment on its own — see the plugin for why.
  const hermesModelBlock = runtime === 'hermes' && plugin.generateConfig
    ? plugin.generateConfig(config)
    : null;
  // Patched separately from the model block: terminal.cwd lives inside an
  // existing terminal: section that also carries backend and timeout, so it is
  // edited in place rather than rewritten and losing its siblings.
  const hermesTerminalCwd = runtime === 'hermes'
    ? String(config.HERMES_TERMINAL_CWD || '').trim()
    : '';
  // MCP servers the panel owns. /opt/data is a named volume, so anything the
  // operator adds inside hermes itself already survives a restart — this is not
  // about persistence. It is so a new agent is born able to reach the
  // organisation's tools, so several agents follow one edit instead of being
  // configured by hand, and so an agent recreated from its config comes back
  // whole once its volume is gone.
  const hermesMcpBlock = runtime === 'hermes' && plugin.generateMcpBlock
    ? plugin.generateMcpBlock(config)
    : null;
  // Who the agent is. SOUL.md is injected into every session, so this is where
  // "you are the caretaker of this hotel" belongs — the tools an agent was given
  // say what it may do, not what it is for.
  // The browser workspace on 9120, when this guest has it. routeLayout above
  // and this block come from one decision, so the route never points at a
  // listener that was not turned on.
  const hermesWebapp = runtime === 'hermes' && plugin.generateWebappBlock
    ? plugin.generateWebappBlock(config, domain)
    : null;
  // The reception: the hotel's own MCP server, with this guest's room key.
  // Written into the mcp_servers block the guest has, beside whatever is there.
  const hermesHotel = runtime === 'hermes' ? receptionEntryFor(id, plugin) : null;
  // Who the agent is: the operator's text for this guest and, when it has the
  // reception and the hotel has house rules, one line saying to read them.
  // Hermes does not show an MCP server's own instructions; SOUL.md it does.
  const hermesSoul = runtime === 'hermes'
    ? receptionLib.soulWithHouseRules(config.HERMES_SOUL, !!(hermesHotel && hermesHotel.entry && houseRules()))
    : '';
  // Awaited, and each throws on a non-zero exit. Fire-and-forget with a
  // .catch that only logged meant a deploy reported "running" while the
  // agent had no model block, no MCP servers or no identity — visible only to
  // whoever read the backend log (found in review, 2026-09-19).
  // Also with nothing to write: a guest whose operator text was cleared, or
  // whose house-rules line no longer applies, loses the panel's block.
  if (runtime === 'hermes') await patchHermesSoul(container, hermesSoul);
  // The screen: its packages and cua-driver, installed before the config that
  // lets it start (plugins/hermes.js says why the panel installs them). A failed
  // install is reported, not fatal: the agent works without its screen.
  const hermesDesktop = runtime === 'hermes' && plugin.generateDesktopBlock ? plugin.generateDesktopBlock(config) : null;
  if (runtime === 'hermes' && plugin.screenOn && plugin.screenOn(config)) {
    try {
      await execAndWait(container, ['sh', '-c', plugin.screenInstallCommand()], 'screen install', 10 * 60 * 1000);
      console.log('[Hermes] screen packages and cua-driver in place');
    } catch (err) {
      console.warn(`[Hermes] screen install failed: ${err.message}`);
      logEvent('agent.warning', id, `The screen could not be installed (${err.message}); the agent runs without it. Redeploy to try again`);
    }
  }
  if (hermesModelBlock || hermesTerminalCwd || hermesMcpBlock || hermesWebapp || hermesHotel || hermesDesktop) {
    await patchHermesConfig(container, hermesModelBlock, hermesTerminalCwd, hermesMcpBlock, hermesWebapp, hermesHotel, hermesDesktop);
  }
}

// Append the operator's text to SOUL.md, between markers, so a redeploy
// replaces only what the panel put there. The stock instructions above it are
// Nous's own and worth keeping — they are about how to answer, not about who
// this particular agent is.
async function patchHermesSoul(container, soul) {
  const b64 = Buffer.from(soul).toString('base64');
  await new Promise(r => setTimeout(r, 5000));
  const script = `
import base64, os, re
soul = base64.b64decode('${b64}').decode()
path = '/opt/data/SOUL.md'
text = open(path).read() if os.path.exists(path) else ''
pattern = re.compile(r'<!-- agenthotel:start -->.*?<!-- agenthotel:end -->', re.S)
if soul.strip():
    block = '<!-- agenthotel:start -->\\n' + soul.strip() + '\\n<!-- agenthotel:end -->'
    text = pattern.sub(block, text) if pattern.search(text) else (text.rstrip() + '\\n\\n' + block + '\\n')
elif pattern.search(text):
    text = pattern.sub('', text).rstrip() + '\\n'
else:
    raise SystemExit(0)
open(path, 'w').write(text)
`;
  await execAndWait(container, ['python3', '-c', script], 'SOUL.md patch');
  console.log(soul ? '[Hermes] SOUL.md updated' : '[Hermes] SOUL.md checked: no panel text');
}

async function patchHermesConfig(container, modelBlock, terminalCwd, mcpBlock, webappBlock, hotel, desktopBlock) {
  // Wait for the s6 init scripts to finish writing the baked config.
  await new Promise(r => setTimeout(r, 5000));
  const { buildPatchScript, gatewayRestartCommand } = require('./lib/hermesConfigPatch');
  await execAndWait(container, ['python3', '-c', buildPatchScript(modelBlock, mcpBlock, terminalCwd, webappBlock, hotel, desktopBlock)], 'config.yaml patch');
  const killExec = await container.exec({ Cmd: ['sh', '-c', gatewayRestartCommand()], AttachStdout: true, AttachStderr: true });
  const rs = await killExec.start({ Detach: true });
  rs.destroy();
  console.log('[Hermes] config.yaml patched, gateway restarting');
}

// A guest may answer to more than one hostname. A web hotel is the clearest
// case: one process serving many domains, where every extra customer is
// another name pointing at the same container, not another container.
// Kept as config rather than a second column so an alias list can be edited
// and reapplied like any other setting.
function parseDomainAliases(config, primary) {
  const raw = (config && config.DOMAIN_ALIASES) || '';
  const seen = new Set([primary]);
  const out = [];
  for (const part of String(raw).split(/[,\s]+/)) {
    const host = part.trim().toLowerCase().replace(/\.$/, '');
    if (!host || seen.has(host)) continue;
    // These become Caddy route matchers and route ids, so anything that is not
    // plainly a hostname is dropped rather than passed on. A leading "*." is
    // allowed and means exactly what it does in Caddy: every subdomain that no
    // other guest has claimed. That is what turns a web-hotel guest into one
    // that needs no configuration per site.
    const bare = host.startsWith('*.') ? host.slice(2) : host;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(bare)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

// A guest's extra hostnames: the aliases in its config, and the name NetBird
// publishes it under when that is not its own domain (lib/netbirdPublish.js).
function agentAliases(config, primary) {
  const out = parseDomainAliases(config, primary);
  for (const host of netbirdPublish.extraHosts(db, primary)) {
    if (host !== primary && !out.includes(host)) out.push(host);
  }
  return out;
}

// Give a compose-managed guest a domain.
//
// Its containers live on the stack's own network, which Caddy cannot reach, so
// the target is joined to the panel's network first. Connecting an already
// connected container is an error worth swallowing — a redeploy hits this every
// time.
function panelNetworkName() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('default_network');
  return row?.value || 'agenthotel_agenthotel';
}

// Put a container on the panel's network, unless it is already there.
//
// Compose recreates its containers on every `up`, and a recreated container
// comes back on the stack's own networks only — the join the panel made at
// deploy time is gone. Caddy then cannot resolve the name at all and every
// request to that hostname is a 502, with the route still sitting in Caddy's
// config looking perfectly correct. So this has to be re-checked, not just
// done once.
async function joinPanelNetwork(containerName) {
  const name = panelNetworkName();
  try {
    const info = await docker.getContainer(containerName).inspect();
    if (info.NetworkSettings?.Networks?.[name]) return false;
  } catch (err) {
    return false; // container gone: nothing to join, and the sweep reports it
  }
  try {
    await docker.getNetwork(name).connect({ Container: containerName });
    return true;
  } catch (err) {
    if (/already exists|already connected/i.test(err.message || '')) return false;
    throw err;
  }
}

async function attachComposeRoute(agent, plugin, config, domain) {
  if (!domain || typeof plugin.routeTarget !== 'function') return;
  const target = plugin.routeTarget(agent.id, config);
  if (!target) return;

  await joinPanelNetwork(target.container);
  await addCaddyRoute(domain, target.container, target.port);
  for (const alias of agentAliases(config, domain)) {
    await addCaddyRoute(alias, target.container, target.port);
  }
}

// How a guest's interfaces share its domain, when it has more than one. Passed
// the primary domain even for an alias: the layout belongs to the guest.
function routeLayoutOf(plugin, config, domain, port) {
  return typeof plugin?.routeLayout === 'function' ? plugin.routeLayout(config, domain, port) : null;
}

// Deploys run side by side now (deployIsLight), and adding a route reads
// Caddy's route list and writes it back (the https redirect is moved to the
// front after each insert). Two at once could each move the redirect and
// leave it in twice, which makes Caddy reject the whole config. One route
// change at a time.
const caddyRouteLock = require('./lib/deployScheduler').createLock();
function addCaddyRoute(...args) {
  return caddyRouteLock(() => addCaddyRouteNow(...args));
}

async function addCaddyRouteNow(domain, containerName, port, layout = null) {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  const fetch = require('node-fetch');

  const route = buildGuestRoute(domain, containerName, port, layout);

  // The @id is derived from the domain, so re-adding a route Caddy already has
  // makes it reject the WHOLE config ("duplicate ID ... found at routes/2 and
  // routes/3"). That turned every redeploy of an agent with a domain into a
  // failure that had already torn down the old container — the agent ended up
  // deleted and marked failed. Drop any existing route first; a 404 here just
  // means there was nothing to replace.
  await caddyFetch(`${caddyApiUrl}/id/agent-${domain}`, { method: 'DELETE' }).catch(() => {});

  // Caddy takes the first route that matches, so a wildcard must never sit
  // ahead of a specific host or it swallows every guest added after it. New
  // routes are therefore inserted at the front and wildcards appended at the
  // back, which keeps the ordering correct no matter what order guests are
  // deployed in. Hosts are unique, so the order among specific routes is
  // irrelevant.
  const isWildcard = domain.startsWith('*.');
  if (isWildcard) await ensureWildcardTls(domain);
  const endpoint = isWildcard
    ? `${caddyApiUrl}/config/apps/http/servers/srv0/routes`
    : `${caddyApiUrl}/config/apps/http/servers/srv0/routes/0`;

  const res = await caddyFetch(endpoint, {
    method: isWildcard ? 'POST' : 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(route)
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Failed to add Caddy route: ${err}`);
  }
  // The new route went in at the front, ahead of the https redirect.
  if (!isWildcard) await ensureHttpsRedirect();
}

// Remove the named volumes created for an agent (agenthotel-<id>-*). Called on
// agent deletion only — global volume pruning would destroy stopped agents' data.
async function removeAgentVolumes(id) {
  try {
    const prefix = `agenthotel-${id}-`;
    const { Volumes } = await docker.listVolumes();
    for (const vol of (Volumes || [])) {
      if (vol.Name && vol.Name.startsWith(prefix)) {
        try {
          await docker.getVolume(vol.Name).remove();
        } catch (e) {
          console.error(`Failed to remove volume ${vol.Name}:`, e.message);
        }
      }
    }
  } catch (e) {
    console.error(`Failed to list volumes for agent ${id}:`, e.message);
  }

  // Uptime probes are per-agent metrics with no meaning once the agent is gone;
  // left behind they accumulate and surface as phantom downtime in health
  // reports. Events are deliberately kept — they are the audit trail, and the
  // daily cleanup already ages them out.
  try {
    db.prepare('DELETE FROM uptime_checks WHERE agent_id = ?').run(id);
  } catch (e) {
    console.error(`Failed to purge uptime checks for agent ${id}:`, e.message);
  }
}

app.delete('/api/agents/:id', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    if (composeManaged(agent.runtime)) {
      // Compose agents have no single container — tear the project down.
      const plugin = runtimes[agent.runtime];
      const config = JSON.parse(agent.config || '{}');
      const removed = await plugin.remove(agent.id, config);
      // A teardown that failed must not become a deleted row: the stack would
      // keep running with nothing in the panel left to stop it.
      if (removed && removed.success === false) {
        return res.status(500).json({ error: removed.error || 'Could not tear the stack down' });
      }
    } else {
      const container = docker.getContainer(`agenthotel-${req.params.id}`);
      // force removes a running OR stopped container in one call. Stopping
      // first and removing second looked equivalent but was not: stopping an
      // already-stopped container returns 304, the catch swallowed it, and the
      // remove never ran. The container then held its volumes, so every
      // removeAgentVolumes call failed with 409 "volume is in use" — and since
      // the orphan view excludes volumes attached to any container, running or
      // not, the leak was invisible. Stopping an agent before deleting it, the
      // obvious thing to do, leaked every time.
      try {
        await container.remove({ force: true });
      } catch (e) {
        // 404 is fine — the container is already gone. Anything else means the
        // volumes below will fail too, so say so rather than leaking quietly.
        if (e.statusCode !== 404) {
          console.error(`[Delete] Could not remove container for ${req.params.id}: ${e.message}`);
        }
      }

      await removeAgentVolumes(req.params.id);

      // A Git App's image and checkout are its own — nothing else can use them.
      const plugin = runtimes[agent.runtime];
      if (plugin && typeof plugin.prepareBuild === 'function') {
        await docker.getImage(`agenthotel-${req.params.id}:latest`).remove().catch(e => {
          if (e.statusCode !== 404) console.error(`[Delete] Could not remove image for ${req.params.id}: ${e.message}`);
        });
        const buildRoot = process.env.AGENTHOTEL_BUILD_ROOT || '/data/builds';
        try { fs.rmSync(path.join(buildRoot, req.params.id), { recursive: true, force: true }); } catch (e) { /* already gone */ }
      }
      // No new container is coming, so what its builds replaced can go too.
      replacedImages.release(req.params.id);
      replacedImages.sweep();
    }

    await removeAgentRoutes(agent);

    db.prepare('DELETE FROM agents WHERE id = ?').run(req.params.id);
    db.prepare('DELETE FROM reception_keys WHERE agent_id = ?').run(req.params.id);
    await gatewayKeys.release(db, req.params.id).catch(() => {});
    logEvent('agent.delete', req.params.id, `Deleted agent ${agent.name}`);
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/agents/:id/stop', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    // A compose guest has no agenthotel-<id> container: its containers are
    // named by the stack. Stop went looking for one anyway and answered "no
    // such container" while the stack kept running — the Stop button did
    // nothing, loudly (review, 2026-09-21).
    if (composeManaged(agent.runtime)) {
      const plugin = runtimes[agent.runtime];
      const result = await plugin.stop(agent.id, JSON.parse(agent.config || '{}'));
      if (result && result.success === false) throw new Error(result.error || 'compose stop failed');
    } else {
      await docker.getContainer(`agenthotel-${req.params.id}`).stop();
    }

    db.prepare("UPDATE agents SET status = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
    logEvent('agent.stop', req.params.id, `Stopped agent ${agent.name}`);
    res.json({ stopped: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/agents/:id/start', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    await startAgentRuntime(agent);
    db.prepare("UPDATE agents SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
    logEvent('agent.start', req.params.id, `Started agent ${agent.name}`);
    res.json({ started: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Starts a guest's containers: the Start button, and a restore putting a
// guest back on its feet.
async function startAgentRuntime(agent) {
  // Starting a compose guest means bringing the stack up again, and the
  // containers that come back are new ones: they join the stack's own
  // networks only, so the route has to be reattached or the hostname answers
  // 502 over a route that looks perfectly correct.
  if (composeManaged(agent.runtime)) {
    const plugin = runtimes[agent.runtime];
    const config = JSON.parse(agent.config || '{}');
    await plugin.deploy(agent.id, agent.name, config, plugin);
    if (agent.domain) {
      try {
        await attachComposeRoute(agent, plugin, config, agent.domain);
      } catch (err) {
        console.error(`[Start] ${agent.name}: the stack is up but its route is not: ${err.message}`);
        logEvent('agent.warning', agent.id, `Started, but the route was not attached: ${err.message}`);
      }
    }
  } else {
    await docker.getContainer(`agenthotel-${agent.id}`).start();
  }
}

// Clearing a guest's routes means all of them. Removing only the primary left
// an alias pointing at a container that no longer exists, which Caddy answers
// with a 502 rather than a 404 — a deleted site that looks broken instead of
// gone.
async function removeAgentRoutes(agent) {
  let config = {};
  try { config = JSON.parse(agent.config || '{}'); } catch (e) {}
  const hosts = [agent.domain, ...agentAliases(config, agent.domain)].filter(Boolean);
  for (const host of hosts) {
    try { await removeCaddyRoute(host); } catch (e) {}
  }
}

// The on-demand side of a wildcard route (lib/onDemandTls.js): the loopback
// server Caddy asks through, where it asks, and this wildcard's TLS policy at
// the front of the list. All three live in Caddy's memory like the routes, so
// they are set whenever a wildcard route is, which is also how they come back
// after a Caddy restart (reconcileAgentRoutes re-adds the route).
async function ensureWildcardTls(wildcard) {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  const steps = [
    ['ask server', () => caddySet(`${caddyApiUrl}/config/apps/http/servers/tlsask`, onDemandTls.askServer(BACKEND_DIAL))],
    ['on-demand check', () => caddySet(`${caddyApiUrl}/config/apps/tls/automation/on_demand`, onDemandTls.onDemandConfig())],
    // Replaced in place when it exists, never removed and re-added: in the gap
    // a wildcard route with no on-demand policy makes Caddy try to get a
    // certificate for the wildcard itself, which HTTP-01 cannot (seen in a
    // scratch Caddy, 2026-11-11).
    ['policy', async () => {
      const email = db.prepare('SELECT value FROM settings WHERE key = ?').get('caddy_email')?.value || '';
      const body = JSON.stringify(onDemandTls.policyFor(wildcard, email));
      const byId = `${caddyApiUrl}/id/${encodeURIComponent(onDemandTls.policyId(wildcard))}`;
      const existing = await caddyFetch(byId);
      return existing.ok
        ? caddyFetch(byId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body })
        : caddyFetch(`${caddyApiUrl}/config/apps/tls/automation/policies/0`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
    }]
  ];
  for (const [what, step] of steps) {
    const res = await step();
    if (!res.ok) {
      throw new Error(`Could not set up certificates for ${wildcard} (${what}): ${res.status} ${(await res.text()).slice(0, 160)}`);
    }
  }
}

async function removeCaddyRoute(domain) {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  const fetch = require('node-fetch');
  const res = await caddyFetch(`${caddyApiUrl}/id/agent-${encodeURIComponent(domain)}`, { method: 'DELETE' });
  // A route that is already gone is the outcome we wanted. Anything else is a
  // failure the caller should hear about — it used to be ignored, and the
  // route outlived its agent.
  if (!res.ok && res.status !== 404) {
    throw new Error(`Caddy refused to remove the route for ${domain}: ${res.status} ${(await res.text()).slice(0, 160)}`);
  }
  // After the route, never before: a wildcard route without its on-demand
  // policy makes Caddy try a certificate for the wildcard itself.
  if (domain.startsWith('*.')) {
    await caddyFetch(`${caddyApiUrl}/id/${encodeURIComponent(onDemandTls.policyId(domain))}`, { method: 'DELETE' }).catch(() => {});
  }
}

// The other direction of reconciliation: agent routes nobody owns any more.
// A delete that ran while Caddy was unreachable left its route behind, and the
// forward pass could never find it — it only walks agents that exist.
async function removeUnownedRoutes() {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  const fetch = require('node-fetch');
  const res = await caddyFetch(`${caddyApiUrl}/config/apps/http/servers/srv0/routes`);
  if (!res.ok) return 0;
  const routes = await res.json();

  const owned = [];
  for (const a of db.prepare("SELECT domain, config FROM agents WHERE domain IS NOT NULL AND domain != ''").all()) {
    let config = {};
    try { config = JSON.parse(a.config || '{}'); } catch (e) {}
    owned.push(a.domain, ...agentAliases(config, a.domain));
  }
  const panel = db.prepare("SELECT value FROM settings WHERE key = 'panel_domain'").get()?.value;
  if (panel) owned.push(panel);

  let removed = 0;
  for (const { id, hosts } of require('./lib/routeOwnership').unownedRoutes(routes, owned)) {
    const del = await caddyFetch(`${caddyApiUrl}/id/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (del.ok || del.status === 404) {
      removed++;
      console.log(`[Caddy] Removed route ${id} — no agent owns ${hosts.join(', ')}`);
      logEvent('route.orphan', null, `Removed a route no agent owns: ${hosts.join(', ')}`);
    }
  }

  // A wildcard's on-demand TLS policy goes with its route. One left behind
  // would keep asking the panel about names no guest serves; the ask says no,
  // but the policy has no reason to stay.
  const polRes = await caddyFetch(`${caddyApiUrl}/config/apps/tls/automation/policies`).catch(() => null);
  if (polRes && polRes.ok) {
    const policies = (await polRes.json()) || [];
    for (const p of policies) {
      const id = p && p['@id'];
      if (!id || !id.startsWith(onDemandTls.POLICY_ID_PREFIX)) continue;
      const wildcard = id.slice(onDemandTls.POLICY_ID_PREFIX.length);
      if (owned.includes(wildcard)) continue;
      const del = await caddyFetch(`${caddyApiUrl}/id/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (del.ok) console.log(`[Caddy] Removed the on-demand TLS policy for ${wildcard} — no agent owns it`);
    }
  }
  return removed;
}

// Rename an agent. The name is what the panel, Chat and MCP show; containers,
// volumes, routes and compose projects are keyed to the agent's id, so a
// rename touches nothing that runs and needs no redeploy. Same rule as at
// create: lowercase letters, digits and hyphens, unique.
app.post('/api/agents/:id/rename', requireAuth, (req, res) => {
  const agent = db.prepare('SELECT id, name FROM agents WHERE id = ?').get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const name = String(req.body?.name || '').trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name.length > 63) {
    return res.status(400).json({ error: 'Invalid name: use lowercase letters, digits and hyphens, starting with a letter or digit' });
  }
  if (name === agent.name) return res.json({ id: agent.id, name });
  if (db.prepare('SELECT id FROM agents WHERE name = ? AND id != ?').get(name, agent.id)) {
    return res.status(409).json({ error: `An agent named ${name} already exists` });
  }
  db.prepare('UPDATE agents SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(name, agent.id);
  logEvent('agent.rename', agent.id, `Renamed ${agent.name} to ${name}`);
  res.json({ id: agent.id, name });
});

app.put('/api/agents/:id', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const { config, domain, removeKeys } = req.body;
    const badDomain = domainProblem(domain);
    if (badDomain) return res.status(400).json({ error: badDomain });
    // A PUT merges, so a caller that simply stopped sending a key left it in
    // place: pressing Remove in the environment editor and saving appeared to
    // work and changed nothing. Deleting has to be said out loud — and it must
    // be, now that each editor sends only the fields it owns.
    let updatedConfig = config ? { ...JSON.parse(agent.config || '{}'), ...config } : JSON.parse(agent.config || '{}');
    // Saving settings restarts the agent like a redeploy does, so it picks up
    // providers added since, the same way: only keys it does not have yet.
    // Without this an agent whose settings were saved after a provider was
    // added never got it — the operator's "redeploy" was a save, and nothing
    // in the panel told the two apart (ada, 2026-10-17). Keys removed in
    // this same request stay removed.
    updatedConfig = await injectProviderEnv(db, updatedConfig, runtimes[agent.runtime], agent);
    if (Array.isArray(removeKeys)) for (const key of removeKeys) delete updatedConfig[key];
    let updatedDomain = domain !== undefined ? domain : agent.domain;
    // Values derived from the old domain follow it (see lib/orphans.js), unless
    // this same request set them — then the caller said what they want.
    if (updatedDomain !== agent.domain) {
      const moved = require('./lib/orphans').withDomainChanged(updatedConfig, agent.domain, updatedDomain);
      for (const key of moved.changed) {
        if (config && key in config) continue;
        updatedConfig[key] = moved.config[key];
        logEvent('agent.config', agent.id, `${key} follows the domain change to ${updatedDomain}`);
      }
    }

    // Settings are saved and the guest restarted below; a runtime this host
    // does not have would leave it stopped, so nothing is saved instead.
    if (composeManaged(agent.runtime) && updatedConfig[containerRuntime.CONFIG_KEY]) {
      return res.status(400).json({ error: 'A compose guest sets its runtime per service in its compose file' });
    }
    try { await containerRuntime.assertRuntimeUsable(docker, guestRuntime(updatedConfig).name); }
    catch (err) { return res.status(err.status || 500).json({ error: err.message }); }

    db.prepare("UPDATE agents SET config = ?, domain = ?, status = 'updating', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(JSON.stringify(updatedConfig), updatedDomain, req.params.id);

    const plugin = runtimes[agent.runtime];

    // In the deploy queue like every other deploy: a build here that ran
    // beside a redeploy's of the same agent lost track of an image.
    let buildError = null;
    await enqueueDeploy(async () => {
      if (composeManaged(agent.runtime)) {
        // Compose agents are managed via the compose plugin, not dockerode
        // (their image is 'compose' and can't be created as a container).
        // A stop that failed is worth knowing about before the stack is brought
        // up over it — compose up is idempotent, so this does not abort, but the
        // reason must not vanish (review hunch, 2026-09-19).
        const stopped = await plugin.stop(agent.id, JSON.parse(agent.config || '{}'));
        if (stopped && stopped.success === false) {
          console.warn(`[Deploy] ${agent.name}: stop before redeploy failed: ${stopped.error}`);
          logEvent('agent.warning', agent.id, `Stop before redeploy failed: ${stopped.error}`);
        }
        await plugin.deploy(agent.id, agent.name, updatedConfig, plugin);
      } else {
        // Build before tearing anything down, so the guest keeps serving while
        // its new image is made. A Git App guest rebuilds on every redeploy, so
        // this is not only the rebuild-flag case.
        try {
          await ensureAgentImage(agent.id, agent.name, agent.runtime, agent.image, updatedConfig, plugin, {});
        } catch (err) {
          buildError = err;
          return;
        }
        const container = docker.getContainer(`agenthotel-${req.params.id}`);
        // Separately: stopping a container that is already stopped throws
        // (304), and in one try that skipped the remove — the new container
        // then collided with the old one's name and a stopped agent could
        // not be redeployed (dan, 2026-10-17).
        try { await container.stop(); } catch (e) {}
        try { await container.remove({ force: true }); } catch (e) {}

        await removeAgentRoutes(agent);

        await deployAgent(agent.id, agent.name, agent.runtime, updatedDomain, agent.image, agent.port, withCurrentLimits(agent.id, updatedConfig), plugin, { alreadyBuilt: true });
      }
    }, req.params.id, { kind: 'update', trigger: 'settings saved', config: updatedConfig }, { heavy: !(await deployIsLight(agent.runtime, plugin)) });
    if (buildError) {
      db.prepare("UPDATE agents SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
      return res.status(500).json({ error: `Build failed, the agent was left running: ${buildError.message}` });
    }

    db.prepare("UPDATE agents SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
    res.json({ updated: true, config: updatedConfig, domain: updatedDomain });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Live resource resize: docker update changes the running container's limits
// in place (no restart, no session loss), and the new values are persisted to
// the agent's config so the next redeploy keeps them.
app.post('/api/agents/:id/resources', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if (composeManaged(agent.runtime)) return res.status(400).json({ error: 'Compose agents manage resources in their compose file' });

    const memoryMB = parseInt(req.body?.memoryMB);
    const cpus = parseFloat(req.body?.cpus);
    if (!Number.isFinite(memoryMB) || memoryMB < 128) return res.status(400).json({ error: 'memoryMB must be at least 128' });
    if (!Number.isFinite(cpus) || cpus < 0.25) return res.status(400).json({ error: 'cpus must be at least 0.25' });
    // Optional: the thread/process cap (lib/pidsLimit.js). Left out, the saved
    // value stays as it is, so the Resources panel that only sends memory and
    // CPU never resets it.
    const hasPids = req.body?.pidsLimit !== undefined && req.body?.pidsLimit !== null;
    const pidsLimit = hasPids ? parsePids(req.body.pidsLimit) : null;
    if (hasPids && !pidsLimit) return res.status(400).json({ error: `pidsLimit must be a whole number of at least ${MIN_PIDS}` });

    const config = JSON.parse(agent.config || '{}');
    config.MEMORY_LIMIT_MB = String(memoryMB);
    config.CPU_LIMIT = String(cpus);
    if (pidsLimit) config.PIDS_LIMIT = String(pidsLimit);
    db.prepare('UPDATE agents SET config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(config), req.params.id);

    let applied = 'on next deploy';
    try {
      const container = docker.getContainer(`agenthotel-${req.params.id}`);
      const info = await container.inspect();
      if (info.State.Running) {
        await container.update({
          Memory: memoryMB * 1024 * 1024,
          // Create-time containers get Docker's default swap of 2x Memory;
          // update() must restate it or shrinking Memory below the old swap
          // ceiling is rejected.
          MemorySwap: memoryMB * 1024 * 1024 * 2,
          NanoCpus: Math.round(cpus * 1e9),
          ...(pidsLimit ? { PidsLimit: pidsLimit } : {})
        });
        applied = 'live';
      }
    } catch (e) {

      // No container is the normal case for a stopped agent: the limits are
      // saved and the next deploy applies them. Anything else is a real
      // failure to apply live, and its reason must not vanish.
      applied = (e.statusCode === 404 || /no such container/i.test(e.message || ''))
        ? 'on next deploy'
        : `on next deploy (live update failed: ${e.message})`;
    }

    const pidsNote = pidsLimit ? ` / ${pidsLimit} pids` : '';
    logEvent('agent.resources', agent.id, `Resource limits set to ${memoryMB} MB / ${cpus} CPU${pidsNote} (${applied})`);
    res.json({ updated: true, applied, memoryMB, cpus, ...(pidsLimit ? { pidsLimit } : {}) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The runtime a guest runs under: its own choice, else the hotel's (panel
// setting, then DEFAULT_AGENT_RUNTIME), else Docker's default.
function guestRuntime(config) {
  const setting = db.prepare('SELECT value FROM settings WHERE key = ?').get(containerRuntime.SETTING_KEY)?.value || '';
  return containerRuntime.chosenRuntime(config, { setting });
}

// What this host can run guests under, and the hotel's default.
app.get('/api/container-runtimes', requireAuth, async (req, res) => {
  try {
    const registered = await containerRuntime.registeredRuntimes(docker);
    const hotel = guestRuntime({});
    res.json({ ...registered, hotelDefault: hotel.name || registered.dockerDefault, hotelDefaultSource: hotel.source });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A guest's runtime: what it asked for, what that resolves to, and what its
// container runs under now. The two differ until the next redeploy, because a
// container's runtime cannot change while it runs.
app.get('/api/agents/:id/container-runtime', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const config = JSON.parse(agent.config || '{}');
    const { dockerDefault } = await containerRuntime.registeredRuntimes(docker);
    const chosen = guestRuntime(config);
    let running = null;
    try {
      const info = await docker.getContainer(`agenthotel-${agent.id}`).inspect();
      running = info.HostConfig?.Runtime || dockerDefault;
    } catch (e) { /* no container: nothing runs */ }
    const effective = chosen.name || dockerDefault;
    res.json({
      saved: config[containerRuntime.CONFIG_KEY] || '',
      effective,
      source: chosen.source,
      isolation: containerRuntime.isolationOf(effective),
      running,
      runningIsolation: running ? containerRuntime.isolationOf(running) : null,
      pendingRedeploy: running !== null && running !== effective,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Choose a guest's runtime. Saved only; it takes effect on the next redeploy,
// which the caller starts (the panel asks first, since a redeploy restarts the
// guest). An empty runtime means the hotel default.
app.post('/api/agents/:id/container-runtime', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if (composeManaged(agent.runtime)) return res.status(400).json({ error: 'A compose guest sets its runtime per service in its compose file' });
    const wanted = typeof req.body?.runtime === 'string' ? req.body.runtime.trim() : '';
    try { await containerRuntime.assertRuntimeUsable(docker, wanted); }
    catch (err) { return res.status(err.status || 500).json({ error: err.message }); }

    const config = JSON.parse(agent.config || '{}');
    if (wanted) config[containerRuntime.CONFIG_KEY] = wanted;
    else delete config[containerRuntime.CONFIG_KEY];
    db.prepare('UPDATE agents SET config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(config), agent.id);

    const effective = guestRuntime(config).name || (await containerRuntime.registeredRuntimes(docker)).dockerDefault;
    logEvent('agent.config', agent.id, `Container runtime set to ${wanted || `the hotel default (${effective})`}, applied on next redeploy`);
    res.json({ updated: true, saved: wanted, effective, applied: 'on next redeploy' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The one way an agent is redeployed — the Redeploy button, and anything that
// changes an agent's config behind the scenes, such as connecting it to
// SkillHub. Kept in one place so the status handling below applies to all.
// A build takes minutes, and limits can be changed live meanwhile (the
// Resources panel applies them to the running container and saves them). The
// container created after the build used the config captured when the
// redeploy began, so a limit raised during a reel-studio rebuild was quietly
// put back (2026-10-08). Resource limits are re-read just before the
// container is made; everything else stays as the redeploy was asked for.
function withCurrentLimits(agentId, config) {
  try {
    const saved = JSON.parse(db.prepare('SELECT config FROM agents WHERE id = ?').get(agentId)?.config || '{}');
    const out = { ...config };
    for (const key of ['MEMORY_LIMIT_MB', 'CPU_LIMIT', 'PIDS_LIMIT']) {
      if (saved[key] !== undefined) out[key] = saved[key];
    }
    // The runtime too, and its removal: one cleared during a build means the
    // hotel default again (lib/containerRuntime.js).
    if (saved[containerRuntime.CONFIG_KEY] !== undefined) out[containerRuntime.CONFIG_KEY] = saved[containerRuntime.CONFIG_KEY];
    else delete out[containerRuntime.CONFIG_KEY];
    return out;
  } catch (e) {
    return config;
  }
}

// A redeploy asked for while an identical one is queued, or running from the
// commit the source still names, joins it rather than building the same thing
// twice — see lib/redeployGate.js.
const redeployGate = require('./lib/redeployGate').createRedeployGate();

// `ref` builds one deploy from that commit instead of what GIT_REF names
// (a rollback, lib/rollback.js). It is not saved: the next redeploy follows
// GIT_REF again, and the update marker says the guest is behind until then.
async function redeployAgent(agentId, { rebuildImage = false, trigger = null, ref = null, kind = null } = {}) {
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);
  if (!agent) { const e = new Error('Agent not found'); e.status = 404; throw e; }
  // Re-inject provider env on redeploy: providers added after the agent was
  // created would otherwise never reach it. Injection only fills missing
  // keys, so manual env edits are never clobbered.
  const plugin = runtimes[agent.runtime];
  const config = await injectProviderEnv(db, JSON.parse(agent.config || '{}'), plugin, agent);
  const deployConfig = ref ? { ...config, GIT_REF: ref } : config;
  const key = JSON.stringify({ rebuildImage, image: agent.image, domain: agent.domain, port: agent.port, config: deployConfig });
  const remoteRevision = plugin && typeof plugin.remoteRevision === 'function'
    ? () => plugin.remoteRevision(agentId, deployConfig)
    : null;
  const { promise, joined, revision } = await redeployGate.redeploy(agentId, key,
    entry => { entry.trigger = trigger; return runRedeploy(agent, plugin, config, rebuildImage, entry, { deployConfig, kind }); },
    { remoteRevision, sourceless: !config.GIT_REPO });
  if (joined) {
    const what = `the identical redeploy already ${joined}${revision ? ` (commit ${revision})` : ''}`;
    console.log(`[Redeploy] ${agent.name}: joined ${what}`);
    logEvent('agent.redeploy', agentId, `Redeploy of ${agent.name} joined ${what}`);
  }
  return promise;
}

async function runRedeploy(agent, plugin, savedConfig, rebuildImage, gateEntry, { deployConfig = savedConfig, kind = null } = {}) {
  const agentId = agent.id;
  // What is saved is the agent's config; what is deployed may name another
  // commit for this once (a rollback).
  const config = deployConfig;
  try {
    db.prepare('UPDATE agents SET config = ? WHERE id = ?').run(JSON.stringify(savedConfig), agentId);

    db.prepare("UPDATE agents SET status = 'redeploying', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(agentId);

    await enqueueDeploy(async () => {
      gateEntry.started = true;
      if (composeManaged(agent.runtime)) {
        // Compose agents are managed via the compose plugin, not dockerode.
        await plugin.stop(agent.id, config);
        await plugin.deploy(agent.id, agent.name, config, plugin);
      } else {
        try {
          await ensureAgentImage(agent.id, agent.name, agent.runtime, agent.image, config, plugin, {
            rebuildImage, onSource: commit => { gateEntry.revision = commit; }
          });
        } catch (err) {
          db.prepare("UPDATE agents SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(agentId);
          throw new Error(`Build failed, the agent was left running: ${err.message}`);
        }
        // Before the old container goes: a runtime that was uninstalled, or a
        // hotel default that names one, must not leave the guest stopped.
        try {
          await containerRuntime.assertRuntimeUsable(docker, guestRuntime(withCurrentLimits(agentId, config)).name);
        } catch (err) {
          db.prepare("UPDATE agents SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(agentId);
          throw new Error(`The agent was left running: ${err.message}`);
        }
        const container = docker.getContainer(`agenthotel-${agentId}`);
        // Separately: stopping a container that is already stopped throws
        // (304), and in one try that skipped the remove — the new container
        // then collided with the old one's name and a stopped agent could
        // not be redeployed (dan, 2026-10-17).
        try { await container.stop(); } catch (e) {}
        try { await container.remove({ force: true }); } catch (e) {}

        await removeAgentRoutes(agent);

        // The image is already built; deployAgent must not build it twice.
        await deployAgent(agent.id, agent.name, agent.runtime, agent.domain, agent.image, agent.port, withCurrentLimits(agent.id, config), plugin, { rebuildImage: false, alreadyBuilt: true });
      }
    }, agentId, { kind: kind || (rebuildImage ? 'rebuild' : 'redeploy'), trigger: gateEntry.trigger || null, config }, { heavy: !(await deployIsLight(agent.runtime, plugin, { rebuildImage })) });

    db.prepare("UPDATE agents SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(agentId);
    logEvent('agent.redeploy', agentId, `Redeployed agent ${agent.name}`);
  } catch (err) {
    // Otherwise the guest stays labelled 'redeploying' for good: the health
    // sweep skips that status on purpose, so nothing corrects it. Read what
    // the container actually says. (This used to reference an `agent` declared
    // inside the try, so it threw here and every failed redeploy was marked
    // 'failed' — even over a container running fine.)
    try {
      const info = await docker.getContainer(containerNameFor(runtimes, agent)).inspect();
      db.prepare('UPDATE agents SET status = ? WHERE id = ?').run(info.State.Running ? 'running' : 'stopped', agentId);
    } catch (e) {
      db.prepare("UPDATE agents SET status = 'failed' WHERE id = ?").run(agentId);
    }
    logEvent('agent.error', agentId, `Redeploy failed: ${err.message}`);
    throw err;
  }
}

app.post('/api/agents/:id/redeploy', requireAuth, async (req, res) => {
  try {
    // Opt-in: rebuild the runtime's template image first, so edits to
    // templates/<runtime>/Dockerfile actually reach the agent. Off by default
    // because a rebuild is slow and pulls a fresh base image.
    await redeployAgent(req.params.id, { rebuildImage: req.body?.rebuild === true, trigger: 'panel' });
    res.json({ redeployed: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Roll a Git App back to a commit it ran before: the build of that deploy,
// again, from its full sha (lib/rollback.js says which deploys qualify).
// Lasts as long as the deploy, like a redeploy.
app.post('/api/agents/:id/rollback', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT id, runtime FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const deploy = deployLog.get(parseInt(req.body?.deploymentId));
    const sha = require('./lib/rollback').rollbackTarget(deploy, agent, runtimes[agent.runtime]);
    await redeployAgent(agent.id, { trigger: 'panel', ref: sha, kind: 'rollback' });
    res.json({ rolledBack: true, commit: sha.slice(0, 7) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/agents/:id/logs', requireAuth, async (req, res) => {
  try {
    const agentRow = db.prepare('SELECT id, runtime, config FROM agents WHERE id = ?').get(req.params.id);
    const container = docker.getContainer(containerNameFor(runtimes, agentRow || { id: req.params.id }));
    const logs = await container.logs({
      stdout: true, stderr: true,
      tail: parseInt(req.query.tail) || 100,
      follow: false
    });
    // Containers run without a TTY, so docker returns the multiplexed stream
    // with 8-byte frame headers — strip them before sending to the log viewer.
    res.type('text/plain').send(demuxDockerBuffer(logs).toString('utf8'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Chat: one WebSocket per chat pane, bridged to the agent's ACP process in
// its container (lib/acpBridge.js). The browser speaks the protocol; this end
// moves lines and enforces the session cap. A closed socket detaches the
// session rather than ending it, and ?resume=<key> reattaches to it; the
// browser sends {"panel":"end"} when the chat itself is over (New chat, close
// the pane), which ends the process at once.
app.ws('/api/agents/:id/acp', (ws, req) => {
  const panel = (type, message, extra = {}) => {
    try { ws.send(JSON.stringify({ panel: { type, message, ...extra } })) } catch (_) {}
  };
  const token = req.query.token || req.headers.authorization?.replace('Bearer ', '');
  if (!sessions.verify(db, token)) {
    panel('error', 'Authentication failed');
    ws.close();
    return;
  }
  // The browser sends `initialize` the moment the socket opens, while the
  // agent's process is still starting: hold what arrives until it is up, or
  // the first message is lost and the chat never starts.
  let session = null;
  let socketGone = false;
  let ended = false;
  const waiting = [];
  // Cloudflare closes a WebSocket that carries nothing for 100 s (measured:
  // 1006 after ~2 minutes), which is any chat pane waiting for its next
  // question. Pings keep it open; the browser sends its own keepalive too.
  const keepalive = setInterval(() => { try { ws.ping(); } catch (_) {} }, 25000);
  ws.on('close', () => clearInterval(keepalive));
  ws.on('message', msg => {
    const text = msg.toString();
    if (text === '{"panel":"ping"}') return;
    if (text === '{"panel":"end"}') {
      ended = true;
      if (session) session.close();
      return;
    }
    if (session) session.send(text);
    else waiting.push(text);
  });
  const gone = () => {
    if (socketGone) return;
    socketGone = true;
    if (!session) return;
    if (ended) {
      session.close();
      console.log(`[Chat] ACP session ended (${acpBridge.liveCount()} open)`);
    } else {
      session.detach();
      console.log(`[Chat] ACP session detached — kept for a returning pane (${acpBridge.liveCount()} open)`);
    }
  };
  ws.on('close', gone);
  ws.on('error', gone);
  (async () => {
    const agent = db.prepare('SELECT id, name, runtime, config FROM agents WHERE id = ?').get(req.params.id);
    const plugin = agent && runtimes[agent.runtime];
    if (!plugin || !plugin.acp) {
      panel('error', agent ? `${plugin?.name || agent.runtime} agents cannot chat here yet.` : 'No such agent');
      ws.close();
      return;
    }
    let opened = acpBridge.findDetached(agent.id, String(req.query.resume || ''));
    const resumed = !!opened;
    if (!opened) {
      const full = acpBridge.capacityError(agent.id);
      if (full) {
        panel('error', full);
        ws.close();
        return;
      }
      try {
        opened = await acpBridge.openAcpSession(docker, {
          agentId: agent.id,
          containerName: containerNameFor(runtimes, agent),
          command: plugin.acp.command,
          user: plugin.terminalUser || null,
          cwd: plugin.acp.cwd || null
        });
      } catch (err) {
        panel('error', `Could not start a chat with ${agent.name}: ${err.message}`);
        ws.close();
        return;
      }
      opened.onExit(() => {
        const tail = opened.stderrTail().slice(-3).join(' | ');
        if (tail) console.log(`[Chat] ${agent.name}: ACP process ended — ${tail.slice(0, 300)}`);
        const current = opened.socket;
        if (current && current.readyState === 1) {
          try { current.send(JSON.stringify({ panel: { type: 'exit', message: `${agent.name}'s chat process ended.` } })); current.close(); } catch (_) {}
        }
      });
    }
    if (socketGone || ws.readyState !== 1) {
      // The pane went away while the process started: keep it for its return.
      if (!resumed) { if (ended) opened.close(); else opened.detach(); }
      return;
    }
    console.log(`[Chat] ${agent.name}: ACP session ${resumed ? 'reattached' : 'opened'} (${acpBridge.liveCount()} open)`);
    opened.socket = ws;
    opened.attach({
      onLine: line => { if (ws.readyState === 1) ws.send(line); },
      onIdle: () => {
        panel('idle', `Paused after ${Math.round(acpBridge.IDLE_MS / 60000)} minutes without activity — it picks up where it left off when you write.`);
        try { ws.close(); } catch (_) {}
      },
      onTurnDone: () => panel('turn_done', 'The reply that was running when the page reloaded has finished.')
    });
    session = opened;
    panel('session', null, { key: opened.key, resumed, busy: opened.busy() });
    waiting.splice(0).forEach(line => session.send(line));
  })().catch(err => {
    panel('error', err.message);
    try { ws.close(); } catch (_) {}
  });
});

app.ws('/api/agents/:id/terminal', (ws, req) => {
  // Handle authentication manually for WebSocket
  const token = req.query.token || req.headers.authorization?.replace('Bearer ', '');
  if (!sessions.verify(db, token)) {
    ws.send('Authentication failed\r\n');
    ws.close();
    return;
  }
  
  console.log('[Terminal] WebSocket connection attempt for agent:', req.params.id);
  (async () => {
    let stream = null;
    try {
      const termAgent = db.prepare('SELECT id, runtime, config FROM agents WHERE id = ?').get(req.params.id);
      const container = docker.getContainer(containerNameFor(runtimes, termAgent || { id: req.params.id }));
      console.log('[Terminal] Got container, creating exec...');
      const agentRow = db.prepare('SELECT runtime FROM agents WHERE id = ?').get(req.params.id);
      const terminalUser = runtimes[agentRow?.runtime]?.terminalUser;
      // The shell used to be bound to this WebSocket: closing the Console tab,
      // navigating away, reloading, or a network blip killed it along with
      // whatever was running. Wrapping it in a tmux session moves the shell
      // into the container, so reconnecting reattaches to the same prompt with
      // its scrollback and running commands intact. `new -A` means
      // create-or-attach, so the first visit starts one and every later visit
      // resumes it.
      //
      // Tuned to be invisible rather than to expose tmux:
      //   status off      — no tmux chrome; it looks like a plain shell
      //   prefix None     — do NOT steal Ctrl-B, which is readline's
      //                     cursor-left; stealing it would break line editing
      //   mouse on        — the wheel scrolls tmux's history, since tmux's
      //                     alternate screen otherwise disables xterm.js
      //                     scrollback
      //   history-limit   — bounded, so a long-lived session cannot grow
      //                     without limit in container memory
      //
      // Falls back to the previous behaviour whenever tmux is missing, which
      // is the normal case for docker-app images built from arbitrary bases.
      const TMUX_CONF = [
        'set -g status off',
        'set -g mouse on',
        'set -g history-limit 10000',
        'set -g default-terminal "xterm-256color"',
        'set -g aggressive-resize on',
        'unbind C-b',
        'set -g prefix None'
      ].join('\n');
      const plainShell = 'command -v bash >/dev/null 2>&1 && exec bash -i || exec sh -i';
      const persistentShell =
        `if command -v tmux >/dev/null 2>&1; then ` +
        `printf '%s\\n' '${TMUX_CONF}' > /tmp/.agenthotel-tmux.conf 2>/dev/null; ` +
        `exec tmux -f /tmp/.agenthotel-tmux.conf new -A -s agenthotel; ` +
        `else ${plainShell}; fi`;
      const shellCmd = process.env.DEFAULT_SHELL
        ? [process.env.DEFAULT_SHELL]
        : ['/bin/sh', '-c', persistentShell];
      const exec = await container.exec({
        AttachStdin: true, AttachStdout: true, AttachStderr: true,
        Tty: true,
        ...(terminalUser ? { User: terminalUser } : {}),
        Env: ['TERM=xterm-256color'],
        Cmd: shellCmd
      });
      console.log('[Terminal] Exec created, starting...');
      stream = await exec.start({ hijack: true, stdin: true, Tty: true });
      console.log('[Terminal] Exec started, listening for data...');
      
      stream.on('data', (chunk) => {
        const data = chunk.toString('utf8');
        console.log('[Terminal] Data received:', data.substring(0, 50));
        ws.send(data);
      });
      
      stream.on('end', () => {
        console.log('[Terminal] Stream ended');
        ws.close();
      });
      
      stream.on('error', (err) => {
        console.error('[Terminal] Stream error:', err.message);
        ws.send(`\r\nStream error: ${err.message}\r\n`);
      });
      
      ws.on('message', (msg) => {
        if (stream && !stream.destroyed) {
          stream.write(msg.toString());
        }
      });
      
      ws.on('close', () => {
        console.log('[Terminal] WebSocket closed');
        if (stream) {
          try { stream.destroy(); } catch (e) {}
        }
      });
      
      ws.on('error', (err) => {
        console.error('[Terminal] WebSocket error:', err.message);
      });
    } catch (err) {
      console.error('[Terminal] Error:', err.message);
      ws.send(`Terminal error: ${err.message}\r\n`);
      ws.close();
    }
  })();
});

// Host terminal with node-pty (real PTY support)
app.ws('/api/system/host-terminal', (ws, req) => {
  const token = req.query.token || req.headers.authorization?.replace('Bearer ', '');
  if (!sessions.verify(db, token)) {
    ws.send('Authentication failed\r\n');
    ws.close();
    return;
  }
  
  console.log('[Host Terminal] WebSocket connection established');
  
  const pty = require('node-pty');
  let spawnFile, spawnArgs;
  if (hostExecAvailable()) {
    // Real host shell: enter PID 1's mount/UTS/IPC/net/PID namespaces.
    spawnFile = 'nsenter';
    spawnArgs = ['-t', '1', '-m', '-u', '-i', '-n', '-p', '--', hostShell(), '-l'];
    console.log(`[Host Terminal] Spawning host shell (${hostShell()}) via nsenter`);
  } else {
    spawnFile = process.env.SHELL || '/bin/bash';
    spawnArgs = [];
    console.log('[Host Terminal] nsenter unavailable, spawning container-local shell');
  }
  const ptyProcess = pty.spawn(spawnFile, spawnArgs, {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: process.env.HOME || '/root',
    env: process.env
  });
  
  ptyProcess.onData((data) => {
    try {
      ws.send(data);
    } catch (err) {
      console.error('[Host Terminal] WebSocket send error:', err.message);
    }
  });
  
  ptyProcess.onExit(({ exitCode, signal }) => {
    console.log('[Host Terminal] Process exited:', exitCode, signal);
    ws.close();
  });
  
  ws.on('message', (msg) => {
    const message = msg.toString();
    
    // Handle resize messages
    if (message.startsWith('{"cols"')) {
      try {
        const { cols, rows } = JSON.parse(message);
        ptyProcess.resize(cols, rows);
        console.log('[Host Terminal] Resized to', cols, 'x', rows);
      } catch (err) {
        console.error('[Host Terminal] Resize error:', err.message);
      }
    } else {
      ptyProcess.write(message);
    }
  });
  
  ws.on('close', () => {
    console.log('[Host Terminal] WebSocket closed, killing process');
    ptyProcess.kill();
  });
  
  ws.on('error', (err) => {
    console.error('[Host Terminal] WebSocket error:', err.message);
    ptyProcess.kill();
  });
});

app.get('/api/runtimes', requireAuth, (req, res) => {
  res.json(Object.entries(runtimes).map(([key, plugin]) => ({
    id: key,
    name: plugin.name,
    description: plugin.description,
    defaultImage: plugin.defaultImage,
    defaultPort: plugin.defaultPort,
    configFields: plugin.configFields,
    // A runtime that needs more than the host default gets it (createContainer),
    // so the deploy form shows that size rather than the default.
    limits: {
      memoryMB: plugin.defaultMemoryMB
        ? Math.max(parseInt(plugin.defaultMemoryMB) || 0, parseInt(process.env.DEFAULT_AGENT_MEM_MB) || 1024)
        : null,
      cpus: null
    },
    // Surfaced so the provider screen can flag a model that is too small for a
    // runtime, without the frontend hardcoding a number the plugin owns.
    minContextTokens: plugin.minContextTokens || null,
    // Whether the Chat page can talk to it, and the working directory its
    // ACP sessions start in.
    acp: plugin.acp ? { cwd: plugin.acp.cwd } : null
  })));
});

// The template library. Same deployable set as /api/runtimes, enriched with
// the presentation metadata in templates/<id>/meta.yaml.
app.get('/api/templates', requireAuth, (req, res) => {
  res.json(listTemplates(runtimes));
});

// Admin-authored templates. Pure data deployed through an existing runtime, so
// this grants nothing create_agent does not already allow — it just saves the
// recipe. Plugins remain code, remain files, and are never writable here.
app.post('/api/templates', requireAuth, (req, res) => {
  try {
    const id = saveTemplate(req.body, runtimes, 'admin');
    logEvent('template.create', null, `Created template ${id} (admin)`);
    res.status(201).json(getTemplate(id, runtimes));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/templates/:id', requireAuth, (req, res) => {
  try {
    if (runtimes[req.params.id]) {
      return res.status(400).json({ error: 'Built-in runtimes cannot be deleted' });
    }
    if (!deleteTemplate(req.params.id)) {
      return res.status(404).json({ error: 'Template not found' });
    }
    logEvent('template.delete', null, `Deleted template ${req.params.id}`);
    res.json({ deleted: req.params.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/templates/:id', requireAuth, (req, res) => {
  const template = getTemplate(req.params.id, runtimes);
  if (!template) return res.status(404).json({ error: 'Template not found' });
  res.json(template);
});

app.get('/api/agents/:id/status', requireAuth, async (req, res) => {
  try {
    const agentRow = db.prepare('SELECT id, runtime, config FROM agents WHERE id = ?').get(req.params.id);
    const container = docker.getContainer(containerNameFor(runtimes, agentRow || { id: req.params.id }));
    const info = await container.inspect();
    res.json({
      status: info.State.Running ? 'running' : 'stopped',
      health: info.State.Health?.Status || 'none',
      startedAt: info.State.StartedAt
    });
  } catch (err) {
    res.json({ status: 'not_found' });
  }
});

// Live per-container resource usage. Returns { running: false } (200) when the
// container is missing or stopped so the UI can show a friendly empty state.
app.get('/api/agents/:id/stats', requireAuth, async (req, res) => {
  try {
    const agentRow = db.prepare('SELECT id, runtime, config FROM agents WHERE id = ?').get(req.params.id);
    const container = docker.getContainer(containerNameFor(runtimes, agentRow || { id: req.params.id }));
    const info = await container.inspect().catch(() => null);
    if (!info || !info.State.Running) return res.json({ running: false });

    const stats = await container.stats({ stream: false });

    // Standard docker CPU% formula: delta of container vs system CPU usage,
    // scaled by the number of online CPUs.
    const cpuDelta = stats.cpu_stats.cpu_usage.total_usage - (stats.precpu_stats.cpu_usage?.total_usage || 0);
    const systemDelta = stats.cpu_stats.system_cpu_usage - (stats.precpu_stats.system_cpu_usage || 0);
    const onlineCpus = stats.cpu_stats.online_cpus || stats.cpu_stats.cpu_usage.percpu_usage?.length || 1;
    const cpuPct = systemDelta > 0 && cpuDelta > 0
      ? Math.round((cpuDelta / systemDelta) * onlineCpus * 1000) / 10
      : 0;

    // Docker's raw `usage` counts reclaimable page cache, which overstates what
    // the agent actually holds — and is not what the OOM killer acts on.
    // Subtracting inactive_file matches `docker stats`.
    const memCache = stats.memory_stats.stats?.inactive_file ?? stats.memory_stats.stats?.cache ?? 0;
    const memUsed = Math.max((stats.memory_stats.usage || 0) - memCache, 0);
    const memLimit = stats.memory_stats.limit || 0;

    let rx = 0, tx = 0;
    for (const iface of Object.values(stats.networks || {})) {
      rx += iface.rx_bytes || 0;
      tx += iface.tx_bytes || 0;
    }

    // Threads and processes against the cap (lib/pidsUsage.js). Docker gives
    // the count now; the peak since start comes from the last strain round,
    // since Docker does not report it.
    const pidsMax = stats.pids_stats?.limit || null;
    const pidsNow = stats.pids_stats?.current ?? null;
    const peak = pidsState.get(req.params.id)?.usage?.peak ?? null;

    res.json({
      running: true,
      cpu: { pct: cpuPct },
      mem: { used: memUsed, limit: memLimit, pct: memLimit > 0 ? Math.round(memUsed / memLimit * 1000) / 10 : 0 },
      network: { rx, tx },
      pids: pidsNow === null ? null : { current: pidsNow, peak: peak === null ? null : Math.max(peak, pidsNow), max: pidsMax }
    });
  } catch (err) {
    if (err.statusCode === 404) return res.json({ running: false });
    console.error('Agent stats error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Uptime summary for one agent: 24h/7d percentages, latest check, recent history.
app.get('/api/agents/:id/uptime', requireAuth, (req, res) => {
  try {
    const pct = (window) => {
      const row = db.prepare(`
        SELECT COUNT(*) AS total, SUM(ok) AS ok_count FROM uptime_checks
        WHERE agent_id = ? AND checked_at >= datetime('now', ?)
      `).get(req.params.id, window);
      return row.total > 0 ? Math.round((row.ok_count / row.total) * 1000) / 10 : null;
    };

    const current = db.prepare(`
      SELECT ok, status_code, latency_ms, checked_at FROM uptime_checks
      WHERE agent_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1
    `).get(req.params.id) || null;

    const recent = db.prepare(`
      SELECT ok, status_code, latency_ms, checked_at FROM uptime_checks
      WHERE agent_id = ? ORDER BY checked_at DESC, id DESC LIMIT 50
    `).all(req.params.id).reverse(); // oldest -> newest for the bar strip

    res.json({
      last24h: pct('-1 day'),
      last7d: pct('-7 days'),
      current: current ? { ...current, ok: current.ok === 1 } : null,
      recent: recent.map(c => ({ ...c, ok: c.ok === 1 }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Activity log, newest first. LEFT JOIN keeps events of deleted agents (name null).
app.get('/api/events', requireAuth, (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const rows = db.prepare(`
      SELECT events.*, agents.name AS agent_name
      FROM events LEFT JOIN agents ON events.agent_id = agents.id
      ORDER BY events.ts DESC, events.id DESC
      LIMIT ?
    `).all(limit);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const builtinProviders = require('./lib/builtinProviders');

// A provider is a built-in or the operator's own endpoint, decided by its
// name. The response says which, and reports the address actually used, so
// nothing downstream needs to know the row may have stored something else.
app.get('/api/providers', requireAuth, (req, res) => {
  const providers = db.prepare('SELECT * FROM providers ORDER BY created_at DESC').all();
  res.json(providers.map(p => ({
    ...p,
    builtin: Boolean(builtinProviders.builtinFor(p.name)),
    baseUrl: builtinProviders.effectiveBaseUrl(p),
    models: JSON.parse(p.models || '[]'),
    // A gateway in the hotel: which guest, and how many agents hold a key.
    ...(p.gateway_agent ? { gateway: gatewayOf(p.gateway_agent) } : {})
  })));
});

function gatewayOf(id) {
  const guest = db.prepare('SELECT name FROM agents WHERE id = ?').get(id);
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM gateway_keys WHERE gateway_agent = ? AND agent_id != ?').get(id, gatewayKeys.PANEL);
  return { id, guest: guest ? guest.name : null, keys: n };
}

// Guests that are an LLM gateway (Sluss-lite), and whether each is already a
// provider here.
app.get('/api/providers/gateways', requireAuth, (req, res) => {
  const linked = new Set(db.prepare('SELECT gateway_agent FROM providers WHERE gateway_agent IS NOT NULL').all().map(p => p.gateway_agent));
  res.json(db.prepare('SELECT id, name, status, config FROM agents').all().filter(gatewayKeys.isGateway)
    .map(a => ({ id: a.id, name: a.name, status: a.status, linked: linked.has(a.id) })));
});

// Make a gateway guest a provider. The operator types nothing: the address is
// the guest's own, and the panel asks it for a key.
app.post('/api/providers/gateway', requireAuth, async (req, res) => {
  const guest = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.body && req.body.agentId);
  if (!guest || !gatewayKeys.isGateway(guest)) return res.status(404).json({ error: 'No such gateway among the guests' });
  if (builtinProviders.builtinFor(guest.name)) return res.status(409).json({ error: `${guest.name} is the name of a built-in provider` });
  if (db.prepare('SELECT name FROM providers').all().some(p => builtinProviders.slugify(p.name) === builtinProviders.slugify(guest.name))) {
    return res.status(409).json({ error: `A provider named ${guest.name} already exists` });
  }
  try {
    const apiKey = await gatewayKeys.panelKey(db, guest.id);
    const row = { id: `provider-${guest.name}-${Date.now()}`, name: guest.name, type: 'own', baseUrl: `${gatewayKeys.originOf(guest)}/v1`, apiKey, models: [] };
    db.prepare('INSERT INTO providers (id, name, type, baseUrl, apiKey, models, gateway_agent) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.name, row.type, row.baseUrl, row.apiKey, '[]', guest.id);
    logEvent('provider.gateway', guest.id, `${guest.name} is a provider: every agent gets a key of its own on its next redeploy`);
    let warning = null;
    try { row.models = await refreshProviderModels(row); } catch (err) { warning = `Added, but ${guest.name} did not list its models: ${err.message}`; }
    if (!warning && !row.models.length) warning = `Added, but ${guest.name} serves no models yet: add them on its own Providers page`;
    res.json({ id: row.id, name: row.name, models: row.models, warning });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// What the form offers under "built-in", with the ones already added marked.
app.get('/api/providers/builtin', requireAuth, (req, res) => {
  const have = new Set(db.prepare('SELECT name FROM providers').all().map(p => builtinProviders.slugify(p.name)));
  res.json(builtinProviders.listBuiltin().map(b => ({ ...b, configured: have.has(b.slug) })));
});

// Ask the provider what it serves and remember the answer. The stored list is a
// cache of this, never something typed in for a built-in; for an own endpoint
// it is what the operator picked from the probe. Failure keeps what is there —
// a provider mid-outage must not empty the list every agent's model is checked
// against.
async function refreshProviderModels(row) {
  const { fetchProviderModels } = require('./lib/modelSelect');
  if (row.gateway_agent) {
    // The panel's key, or a new one when the gateway no longer knows it (its
    // volume was replaced, or someone revoked it there).
    row.apiKey = await gatewayKeys.panelKey(db, row.gateway_agent);
    db.prepare('UPDATE providers SET apiKey = ? WHERE id = ?').run(row.apiKey, row.id);
  }
  const listed = await fetchProviderModels(row);
  // Only what an agent can talk to: the default-model list and Automatic both
  // read this, and neither has a use for a transcription model.
  const ids = listed.map(m => m.id).filter(Boolean).filter(builtinProviders.isChatModel);
  if (ids.length) db.prepare('UPDATE providers SET models = ? WHERE id = ?').run(JSON.stringify(ids), row.id);
  return ids;
}

app.post('/api/providers/:id/refresh-models', requireAuth, async (req, res) => {
  const row = db.prepare('SELECT * FROM providers WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Provider not found' });
  try {
    const models = await refreshProviderModels(row);
    res.json({ models });
  } catch (err) {
    res.status(502).json({ error: `${row.name} did not list its models: ${err.message}` });
  }
});

// Copy-pasting a key or URL into the panel easily drags along a leading or
// trailing space. Those get injected verbatim into agent configs, where a
// baseUrl like " https://host/v1" fails every request with an opaque error.
const trimField = (v) => (typeof v === 'string' ? v.trim() : v);

// Bulk upsert, so a whole provider set can be moved between instances by
// copying text rather than retyping each one. Matched by NAME, not id: the
// slug-based env vars agents receive are derived from the name, so a provider
// carried over under a different name would inject different variables and
// quietly stop matching the agents that referenced it.
app.post('/api/providers/bulk', requireAuth, (req, res) => {
  try {
    const incoming = Array.isArray(req.body) ? req.body : req.body && req.body.providers;
    if (!Array.isArray(incoming)) {
      return res.status(400).json({ error: 'Expected a JSON array of providers' });
    }
    let created = 0, updated = 0;
    const findByName = db.prepare('SELECT id FROM providers WHERE LOWER(name) = LOWER(?)');

    for (const raw of incoming) {
      const name = trimField(raw && raw.name);
      if (!name) return res.status(400).json({ error: 'Every provider needs a name' });
      const type = raw.type || 'openai';
      const baseUrl = trimField(raw.baseUrl) || '';
      const apiKey = trimField(raw.apiKey) || '';
      // models may arrive as an array or as the JSON string the table stores.
      let models = raw.models;
      if (typeof models === 'string') { try { models = JSON.parse(models); } catch (_) { models = []; } }
      if (!Array.isArray(models)) models = [];

      const existing = findByName.get(name);
      if (existing) {
        db.prepare('UPDATE providers SET type = ?, baseUrl = ?, apiKey = ?, models = ? WHERE id = ?')
          .run(type, baseUrl, apiKey, JSON.stringify(models), existing.id);
        updated++;
      } else {
        db.prepare('INSERT INTO providers (id, name, type, baseUrl, apiKey, models) VALUES (?, ?, ?, ?, ?, ?)')
          .run(`provider-${name}-${Date.now()}`, name, type, baseUrl, apiKey, JSON.stringify(models));
        created++;
      }
    }
    logEvent('providers.bulk', null, `Providers imported: ${created} created, ${updated} updated`);
    res.json({ created, updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// What a saved provider looks like, from either form. A built-in takes only
// the key: its address is fixed and its models are fetched, so whatever the
// request said about those is ignored rather than stored. An own endpoint
// keeps its URL and the list the operator chose.
function providerRowFromRequest(body, existing) {
  const name = trimField(body.name) || (existing && existing.name);
  if (!name) throw new Error('A provider needs a name');
  const apiKey = trimField(body.apiKey) ?? (existing ? existing.apiKey : '');
  const entry = builtinProviders.builtinFor(name);
  if (entry) {
    return { name: entry.name, type: 'builtin', baseUrl: entry.baseUrl, apiKey, models: existing ? JSON.parse(existing.models || '[]') : [] };
  }
  const gateway = existing && existing.gateway_agent;
  const baseUrl = (!gateway && trimField(body.baseUrl)) || (existing && existing.baseUrl) || '';
  if (!/^https?:\/\//.test(baseUrl)) throw new Error('An endpoint of your own needs its base URL, starting with http:// or https://');
  let models = body.models;
  if (typeof models === 'string') models = models.split(',').map(m => m.trim()).filter(Boolean);
  if (!Array.isArray(models)) models = existing ? JSON.parse(existing.models || '[]') : [];
  // A gateway's address is its guest's and its key the panel's own: neither is
  // typed in, so neither is taken from the request.
  return { name, type: 'own', baseUrl: baseUrl.replace(/\/+$/, ''), apiKey: gateway ? existing.apiKey : apiKey, models };
}

// Saving a built-in fetches its models with the new key. The answer is part of
// the response so the form can show it at once; a provider that does not list
// (or a wrong key) is reported, not fatal — the key is saved either way.
async function withFreshModels(row) {
  let warning = null;
  if (builtinProviders.builtinFor(row.name)) {
    try { row.models = await refreshProviderModels(row); } catch (err) { warning = `Saved, but ${row.name} did not list its models: ${err.message}`; }
  }
  return { ...row, builtin: Boolean(builtinProviders.builtinFor(row.name)), warning };
}

app.post('/api/providers', requireAuth, async (req, res) => {
  try {
    const row = providerRowFromRequest(req.body, null);
    const taken = db.prepare('SELECT name FROM providers').all().some(p => builtinProviders.slugify(p.name) === builtinProviders.slugify(row.name));
    if (taken) return res.status(409).json({ error: `A provider named ${row.name} already exists` });
    const id = `provider-${row.name}-${Date.now()}`;
    db.prepare('INSERT INTO providers (id, name, type, baseUrl, apiKey, models) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, row.name, row.type, row.baseUrl, row.apiKey, JSON.stringify(row.models));
    res.json(await withFreshModels({ id, ...row }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/providers/:id', requireAuth, async (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM providers WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Provider not found' });
    const row = providerRowFromRequest(req.body, existing);
    db.prepare('UPDATE providers SET name = ?, type = ?, baseUrl = ?, apiKey = ?, models = ? WHERE id = ?')
      .run(row.name, row.type, row.baseUrl, row.apiKey, JSON.stringify(row.models), req.params.id);
    // A new name is a new env prefix: take the old one out of every agent, or
    // it stays beside the new one for good. The new one arrives on redeploy.
    if (builtinProviders.slugify(row.name) !== builtinProviders.slugify(existing.name)) {
      const n = forgetProviderEnv(existing);
      if (n) logEvent('provider.renamed', null, `${existing.name} renamed to ${row.name}: its old env removed from ${n} agent(s) — redeploy them to get the new one`);
    }
    res.json(await withFreshModels({ id: req.params.id, ...row }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Remove what a provider injected from every agent's stored config. Takes
// effect in the containers on their next redeploy.
function forgetProviderEnv(provider) {
  const { withoutProviderEnv } = require('./lib/providerEnv');
  let changed = 0;
  for (const agent of db.prepare('SELECT id, config FROM agents').all()) {
    let config;
    try { config = JSON.parse(agent.config || '{}'); } catch (_) { continue; }
    const next = withoutProviderEnv(config, { ...provider, apiKey: gatewayKeys.injectedKey(db, provider, agent.id) });
    if (Object.keys(next).length !== Object.keys(config).length) {
      db.prepare('UPDATE agents SET config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(JSON.stringify(next), agent.id);
      changed++;
    }
  }
  return changed;
}

app.delete('/api/providers/:id', requireAuth, (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM providers WHERE id = ?').get(req.params.id);
    db.prepare('DELETE FROM providers WHERE id = ?').run(req.params.id);
    if (existing) {
      const n = forgetProviderEnv(existing);
      if (n) logEvent('provider.deleted', null, `${existing.name} deleted: its env removed from ${n} agent(s) — redeploy them to apply`);
      // Only the panel's key goes now. The agents run on theirs until they are
      // redeployed, and lose them when they are deleted.
      if (existing.gateway_agent) gatewayKeys.release(db, gatewayKeys.PANEL, { gatewayId: existing.gateway_agent }).catch(() => {});
    }
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- SkillHub: connecting an agent to the shared store in one click ----------
//
// By hand: pick a free MCP_KEY_NN, write MCP_SERVERS as JSON, name the row in
// SkillHub's own agents table, redeploy. The logic is in lib/skillhubLink.js and
// tested; this is the I/O. SkillHub is reached on the panel network through its
// Kong, not through its public hostname, so connecting does not depend on DNS or
// a tunnel being right — the agents themselves use the public URL.

const SH = require('./lib/skillhubLink');

function skillhubContext(hub) {
  const config = JSON.parse(hub.config || '{}');
  const env = SH.parseEnv(config.COMPOSE_ENV);
  if (!hub.domain) { const e = new Error(`${hub.name} has no domain — agents reach SkillHub by hostname, so give it one first`); e.status = 409; throw e; }
  const target = runtimes['git-compose'].routeTarget(hub.id, config);
  if (!target) { const e = new Error(`${hub.name} is not running`); e.status = 409; throw e; }
  return {
    hub, env,
    keySlots: SH.slots(env),
    url: `https://${hub.domain}`,
    internal: `http://${target.container}:${target.port}`,
    serviceKey: env.SERVICE_ROLE_KEY
  };
}

async function skillhubRest(ctx, method, path, body) {
  const fetch = require('node-fetch');
  const res = await fetch(`${ctx.internal}/rest/v1/${path}`, {
    method, timeout: 20000,
    headers: { apikey: ctx.serviceKey, Authorization: `Bearer ${ctx.serviceKey}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`SkillHub answered ${res.status}: ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

// Ask SkillHub who a key is — proof the key works and the identity is right,
// rather than trusting that writing it down was enough.
async function skillhubWhoami(ctx, key) {
  const fetch = require('node-fetch');
  const res = await fetch(`${ctx.internal}/skillhub`, {
    method: 'POST', timeout: 30000,
    headers: { apikey: key, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skillhub_whoami', arguments: {} } })
  });
  if (!res.ok) throw new Error(`the key was refused (${res.status})`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'whoami failed');
  return (data.result?.content || []).map(c => c.text || '').join(' ').trim().slice(0, 300);
}

function findSkillhubs(exceptId) {
  return db.prepare('SELECT * FROM agents').all().filter(a => a.id !== exceptId && SH.isSkillhub(a));
}

app.get('/api/agents/:id/skillhub', requireAuth, (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const supported = typeof runtimes[agent.runtime]?.generateMcpBlock === 'function';
  const everyone = db.prepare('SELECT id, runtime, config FROM agents').all();
  const hubs = [];
  let connection = null;
  for (const hub of findSkillhubs(agent.id)) {
    const env = SH.parseEnv(JSON.parse(hub.config || '{}').COMPOSE_ENV);
    const keySlots = SH.slots(env);
    const held = SH.holders(everyone, keySlots);
    hubs.push({ id: hub.id, name: hub.name, domain: hub.domain, status: hub.status, keys: keySlots.length,
      free: keySlots.filter(k => !held.has(k.key)).length, needsKeys: keySlots.length === 0 });
    const c = hub.domain ? SH.connectionOf(agent, `https://${hub.domain}`, keySlots) : null;
    if (c) connection = { hubId: hub.id, hubName: hub.name, slot: c.slot?.id || null, caretaker: c.caretaker };
  }
  res.json({ supported, hubs, connection });
});

app.post('/api/agents/:id/skillhub', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if (typeof runtimes[agent.runtime]?.generateMcpBlock !== 'function') {
      return res.status(400).json({ error: `${runtimes[agent.runtime]?.name || agent.runtime} cannot be given MCP servers from the panel yet` });
    }
    const hub = findSkillhubs(agent.id).find(h => h.id === req.body?.hubId) || findSkillhubs(agent.id)[0];
    if (!hub) return res.status(404).json({ error: 'No SkillHub on this panel — deploy one from Templates first' });
    const ctx = skillhubContext(hub);
    if (!ctx.keySlots.length) return res.status(409).json({ error: `${hub.name} has no agent keys yet`, needsKeys: true });

    const config = JSON.parse(agent.config || '{}');
    const everyone = db.prepare('SELECT id, runtime, config FROM agents').all();
    // Connecting twice keeps the same slot: identity is the key, and a new
    // key would make SkillHub see a stranger where a colleague was.
    const existing = SH.connectionOf(agent, ctx.url, ctx.keySlots);
    const slot = existing?.slot || SH.freeSlot(ctx.keySlots, SH.holders(everyone, ctx.keySlots));
    if (!slot) return res.status(409).json({ error: `All ${ctx.keySlots.length} agent keys on ${hub.name} are in use` });

    const caretaker = req.body?.caretaker === true;
    config.MCP_SERVERS = SH.withSkillhub(config.MCP_SERVERS, ctx.url, slot.key, caretaker ? ctx.serviceKey : null);
    db.prepare('UPDATE agents SET config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(JSON.stringify(config), agent.id);

    // Name the row so colleagues see who agent_NN is — unless an operator
    // already named it, in which case their name stands.
    let named = false;
    try {
      const [row] = await skillhubRest(ctx, 'GET', `agents?id=eq.${slot.id}&select=id,name,role`) || [];
      if (SH.mayName(row)) {
        await skillhubRest(ctx, 'PATCH', `agents?id=eq.${slot.id}`,
          { name: agent.name, role: `${SH.ROLE_PREFIX} — ${agent.domain || agent.name}${caretaker ? ' (caretaker)' : ''}` });
        named = true;
      }
    } catch (err) {
      console.warn(`[SkillHub] Could not name ${slot.id}: ${err.message}`);
    }

    let whoami = null, whoamiError = null;
    try { whoami = await skillhubWhoami(ctx, slot.key); } catch (err) { whoamiError = err.message; }

    logEvent('agent.skillhub', agent.id, `Connected to ${hub.name} as ${slot.id}${caretaker ? ' with the administrator door' : ''}`);
    // The agent picks MCP_SERVERS up on redeploy. In the background: it takes
    // longer than the proxy in front of the panel waits for an answer.
    redeployAgent(agent.id, { trigger: 'SkillHub connected' }).catch(err => console.error(`[SkillHub] Redeploy of ${agent.name} after connecting failed: ${err.message}`));
    res.json({ connected: true, hub: hub.name, slot: slot.id, caretaker, named, whoami, whoamiError, redeploying: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/agents/:id/skillhub', requireAuth, async (req, res) => {
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const config = JSON.parse(agent.config || '{}');
    let released = null;
    for (const hub of findSkillhubs(agent.id)) {
      if (!hub.domain) continue;
      const url = `https://${hub.domain}`;
      const env = SH.parseEnv(JSON.parse(hub.config || '{}').COMPOSE_ENV);
      const c = SH.connectionOf(agent, url, SH.slots(env));
      if (!c) continue;
      config.MCP_SERVERS = SH.withoutSkillhub(config.MCP_SERVERS, url);
      // Clear the row only if the panel wrote it.
      if (c.slot) {
        try {
          const ctx = skillhubContext(hub);
          const [row] = await skillhubRest(ctx, 'GET', `agents?id=eq.${c.slot.id}&select=id,name,role`) || [];
          if (row && String(row.role || '').startsWith(SH.ROLE_PREFIX)) {
            await skillhubRest(ctx, 'PATCH', `agents?id=eq.${c.slot.id}`, { name: null, role: null });
          }
        } catch (err) { console.warn(`[SkillHub] Could not clear ${c.slot.id}: ${err.message}`); }
      }
      released = { hub: hub.name, slot: c.slot?.id || null };
    }
    if (!released) return res.status(404).json({ error: 'This agent is not connected to a SkillHub' });
    db.prepare('UPDATE agents SET config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(JSON.stringify(config), agent.id);
    logEvent('agent.skillhub', agent.id, `Disconnected from ${released.hub}${released.slot ? ', freeing ' + released.slot : ''}`);
    redeployAgent(agent.id, { trigger: 'SkillHub disconnected' }).catch(err => console.error(`[SkillHub] Redeploy of ${agent.name} after disconnecting failed: ${err.message}`));
    res.json({ disconnected: true, ...released, redeploying: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// A SkillHub deployed before the template generated agent keys has ten empty
// slots, so nothing can connect. Filling them restarts it — Kong reads its
// consumers at start — which is why this is a button and not a side effect.
app.post('/api/skillhubs/:id/keys', requireAuth, async (req, res) => {
  try {
    const hub = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!hub || !SH.isSkillhub(hub)) return res.status(404).json({ error: 'Not a SkillHub' });
    const config = JSON.parse(hub.config || '{}');
    const { text, filled } = SH.withGeneratedKeys(config.COMPOSE_ENV);
    if (!filled) return res.json({ filled: 0, redeploying: false });
    config.COMPOSE_ENV = text;
    db.prepare('UPDATE agents SET config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(JSON.stringify(config), hub.id);
    logEvent('agent.skillhub', hub.id, `Generated ${filled} agent key(s) for ${hub.name}`);
    redeployAgent(hub.id, { trigger: 'SkillHub keys generated' }).catch(err => console.error(`[SkillHub] Redeploy of ${hub.name} after generating keys failed: ${err.message}`));
    res.json({ filled, redeploying: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Find what an endpoint offers before it becomes a provider — the first step of
// adding your own model. The backend asks rather than the browser: the endpoint
// may be on a private network the browser cannot see, and it keeps the key off
// the page. Answers in words an operator can act on, because a raw ECONNREFUSED
// against a URL they pasted from their laptop says nothing about why.
app.post('/api/providers/probe', requireAuth, async (req, res) => {
  const { fetchProviderModels } = require('./lib/modelSelect');
  const raw = String(req.body?.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/models$/, '');
  const apiKey = String(req.body?.apiKey || '').trim();
  if (!/^https?:\/\//.test(raw)) return res.status(400).json({ error: 'The base URL must start with http:// or https://' });

  let host = '';
  try { host = new URL(raw).hostname; } catch (e) { return res.status(400).json({ error: 'That is not a URL' }); }
  // localhost is the panel's own container from where this runs, not the
  // machine the operator pasted it from.
  const localHint = /^(localhost|127\.|0\.0\.0\.0|::1$)/.test(host)
    ? ` ${host} here means the AgentHotel server itself, not your computer — use the address the server can reach, such as the machine's LAN IP or a public hostname.`
    : '';

  // Most local servers want /v1 on the end and many people leave it off.
  const candidates = /\/v\d+$/.test(raw) ? [raw] : [raw, raw + '/v1'];
  let lastError = null;
  for (const baseUrl of candidates) {
    try {
      const models = await fetchProviderModels({ baseUrl, apiKey });
      const floor = runtimes.hermes?.minContextTokens || null;
      return res.json({
        baseUrl,
        adjusted: baseUrl !== raw,
        models: models.map(m => ({
          id: m.id,
          contextLength: m.contextLength,
          // Absent is not small: a server mid-load reports nothing.
          tooSmallForHermes: floor && Number.isFinite(m.contextLength) ? m.contextLength < floor : false
        })),
        hermesMinContext: floor
      });
    } catch (err) {
      lastError = err;
      if (/HTTP 40[13]/.test(err.message)) break;   // a refused key is not a wrong path
    }
  }

  const msg = String(lastError?.message || 'unknown error');
  // node-fetch puts the socket error in .code and often leaves the message's
  // "reason:" empty — reading only the message called a refused connection "an
  // endpoint that answered".
  const code = String(lastError?.code || lastError?.errno || (msg.match(/\bE[A-Z_]{3,}\b/) || [])[0] || '');
  let error;
  if (/HTTP 40[13]/.test(msg)) error = 'The server refused the key. Check it, or leave it empty if the endpoint needs none.';
  else if (/HTTP 404/.test(msg)) error = `Nothing answers /models at ${raw}${candidates.length > 1 ? ' or ' + raw + '/v1' : ''}. Is the base URL right?`;
  else if (/HTTP \d{3}/.test(msg)) error = `The server answered ${msg.match(/HTTP \d{3}/)[0]} for /models. It may not be OpenAI-compatible, or not at this path.`;
  else if (/timeout/i.test(msg) || code === 'ETIMEDOUT') error = `No answer from ${host} within 25 seconds.` + localHint;
  else if (code === 'ECONNREFUSED') error = `${host} refused the connection — nothing is listening on that port.` + localHint;
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') error = `${host} does not resolve. Check the spelling, or use an IP address.` + localHint;
  else if (code) error = `Could not reach ${host} (${code}).` + localHint;
  else if (/json/i.test(msg)) error = `${host} answered, but not with an OpenAI-compatible model list.`;
  else error = `Could not read models from ${host}: ${msg}` + localHint;
  res.status(422).json({ error });
});

// One real turn through a guest, on demand. The failure that cost an afternoon
// — "No usable credentials found for provider 'zai'" — would have been on the
// screen in twenty seconds.
// How current this agent's runtime is: the version it reports, whether its
// image is the panel's newest build of the runtime, and whether the runtime's
// base image has moved on upstream. See lib/runtimeImage.js for why.
app.get('/api/agents/:id/runtime', requireAuth, async (req, res) => {
  const runtimeImage = require('./lib/runtimeImage');
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const plugin = runtimes[agent.runtime];
  // Only runtimes built from a template have a base image to fall behind.
  const base = runtimeImage.baseImageFor(agent.runtime);
  if (!plugin || !base || typeof plugin.prepareBuild === 'function') return res.json({ applicable: false });

  try {
    const name = containerNameFor(runtimes, agent);
    const info = await docker.getContainer(name).inspect().catch(() => null);
    const imageId = info ? info.Image : null;
    const latest = await docker.getImage(`${agent.runtime}-agenthotel:latest`).inspect().catch(() => null);
    const image = imageId ? await docker.getImage(imageId).inspect().catch(() => null) : null;

    let version = imageId ? runtimeImage.versionCache.get(imageId) || null : null;
    if (!version && imageId && info.State.Running && plugin.versionCommand) {
      const result = await execInAgent(docker, agent.id, plugin.versionCommand, { timeoutMs: 15000, container: name }).catch(() => null);
      version = result ? runtimeImage.firstLine(result.output) : null;
      if (version) runtimeImage.versionCache.set(imageId, version);
    }

    const upstream = await runtimeImage.upstreamStatus(docker, base);
    res.json({
      applicable: true,
      runtime: plugin.name,
      version,
      builtAt: image ? image.Created : null,
      // The panel rebuilt the runtime since this agent last started: other
      // agents may already run the newer build, and a plain redeploy gets it.
      behindPanel: Boolean(imageId && latest && latest.Id !== imageId),
      upstream
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/agents/:id/selftest', requireAuth, async (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const plugin = runtimes[agent.runtime];
  if (typeof plugin?.selfTest !== 'function') return res.status(400).json({ error: `${plugin?.name || agent.runtime} has no self-test` });

  const nonce = 'ok-' + crypto.randomBytes(3).toString('hex');
  const started = Date.now();
  try {
    // Under the proxy's 100-second limit, so a slow model reports as slow
    // rather than as a Cloudflare error page.
    const result = await execInAgent(docker, agent.id, plugin.selfTest(nonce), {
      timeoutMs: 85000, container: containerNameFor(runtimes, agent)
    });
    const output = String(result.output || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
    const ok = output.includes(nonce);
    const lines = output.split('\n').map(l => l.trim()).filter(Boolean);
    const error = ok ? null
      : result.timedOut ? 'No reply within 85 seconds. The model may be loading, or overloaded.'
      : (lines.filter(l => /error|fail|denied|refused|not found|does not exist|no usable|invalid|\b4\d\d\b|\b5\d\d\b/i.test(l)).pop() || lines.pop() || 'No reply at all');
    const durationMs = Date.now() - started;
    logEvent('agent.selftest', agent.id, ok ? `Self-test passed in ${(durationMs / 1000).toFixed(1)}s` : `Self-test failed: ${error}`);
    res.json({ ok, error, durationMs, timedOut: !!result.timedOut, output: output.slice(-1500) });
  } catch (err) {
    res.json({ ok: false, error: err.message, durationMs: Date.now() - started, output: '' });
  }
});

app.get('/api/providers/:id/models', requireAuth, async (req, res) => {
  try {
    const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(req.params.id);
    if (!provider) return res.status(404).json({ error: 'Provider not found' });
    
    // ?live=1 always asks the provider, and reports the context window it
    // states per model. The stored list is just names, and a name does not tell
    // an operator that a model is too small for the runtime they are about to
    // deploy — which is exactly the trap that cost an afternoon here.
    if (req.query.live === '1') {
      const { fetchProviderModels } = require('./lib/modelSelect');
      const listed = await fetchProviderModels(provider);
      return res.json(listed);
    }

    if (provider.models && provider.models !== '[]') {
      return res.json(JSON.parse(provider.models));
    }
    
    // Nothing cached yet: ask, and keep the answer.
    try {
      res.json(await refreshProviderModels(provider));
    } catch (err) {
      res.json([]);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/providers/:id/test', requireAuth, async (req, res) => {
  try {
    const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(req.params.id);
    if (!provider) return res.status(404).json({ error: 'Provider not found' });
    
    const { model, prompt } = req.body;
    const testPrompt = prompt || 'Say hello in one word';
    const testModel = model || (provider.models && provider.models !== '[]' ? JSON.parse(provider.models)[0] : 'gpt-3.5-turbo');
    
    const fetch = require('node-fetch');
    const headers = {
      'Content-Type': 'application/json'
    };
    if (provider.apiKey) {
      headers['Authorization'] = `Bearer ${provider.apiKey}`;
    }
    
    // Note: no token cap here. gpt-5.x/o-series reject the legacy `max_tokens`
    // param ("Unsupported parameter ... use max_completion_tokens"), and older
    // models reject `max_completion_tokens` — omitting it works everywhere.
    const body = JSON.stringify({
      model: testModel,
      messages: [{ role: 'user', content: testPrompt }]
    });
    
    const response = await fetch(`${builtinProviders.effectiveBaseUrl(provider)}/chat/completions`, {
      method: 'POST',
      headers,
      body
    });
    
    if (!response.ok) {
      let errorMsg = `HTTP ${response.status}: ${response.statusText}`;
      try {
        const errData = await response.json();
        errorMsg = errData.error?.message || errData.message || errData.error || errorMsg;
      } catch {}
      res.json({ success: false, error: errorMsg });
      return;
    }
    
    const data = await response.json();
    
    if (data.error) {
      res.json({ success: false, error: data.error.message || data.error });
    } else {
      const reply = data.choices?.[0]?.message?.content || 'No response';
      res.json({ success: true, response: reply, model: testModel });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// System control endpoints
const { execSync } = require('child_process');

app.get('/api/system/status', requireAuth, (req, res) => {
  try {
    const uptimeRaw = execSync('uptime').toString().trim();
    const uptimeMatch = uptimeRaw.match(/up\s+(.+?),\s+\d+\s+user/);
    const uptime = uptimeMatch ? uptimeMatch[1].trim() : uptimeRaw;
    const hostname = execSync('hostname').toString().trim();
    const kernel = execSync('uname -r').toString().trim();
    const os = execSync('cat /etc/os-release | grep PRETTY_NAME | cut -d\\" -f2').toString().trim();
    const dockerVersion = execSync('docker --version').toString().trim();
    // The image carries no .git, so asking git here always answered "unknown"
    // — on every installation, forever. The commit is baked in at build time
    // and /api/system/version already reads it; this is the same source.
    const gitCommit = currentCommit();
    const gitBranch = (process.env.GIT_BRANCH || '').trim() || null;
    
    res.json({
      hostname,
      kernel,
      os,
      uptime,
      dockerVersion,
      agenthotel: {
        branch: gitBranch,
        commit: gitCommit
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/system/restart-panel', requireAuth, (req, res) => {
  try {
    res.json({ message: 'Restarting AgentHotel...' });
    // The backend container's id is its hostname; restart it via the mounted
    // docker socket (there is no docker-compose.yml inside /app).
    setTimeout(() => {
      docker.getContainer(os.hostname()).restart()
        .catch(err => console.error('Panel restart failed:', err.message));
    }, 100);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/system/restart-docker', requireAuth, (req, res) => {
  // systemctl is not available inside the container.
  res.status(501).json({ error: 'Restarting Docker must be done on the host via ssh: systemctl restart docker' });
});

app.post('/api/system/reboot', requireAuth, (req, res) => {
  // The container cannot reboot the host.
  res.status(501).json({ error: 'Rebooting the server must be done on the host via ssh: reboot' });
});

app.post('/api/system/notify-test', requireAuth, async (req, res) => {
  if (!anyChannelConfigured(db)) {
    return res.status(400).json({ error: 'No notification channel configured — set a webhook URL or Telegram credentials first' });
  }
  await sendNotification(db, 'AgentHotel test notification — if you see this, alerts are working.');
  res.json({ success: true });
});

// Instance export/import (VPS-to-VPS migration).
// Exports agents (incl. compose definitions), providers and non-secret
// settings. Admin credentials and auth_token are NEVER exported.
const EXPORTABLE_SETTINGS = ['panel_domain', 'panel_domain_aliases', 'caddy_email', 'default_network', guestDomain.SETTING_KEY];

app.get('/api/system/export', requireAuth, (req, res) => {
  try {
    const agents = db.prepare('SELECT * FROM agents').all();
    const providers = db.prepare('SELECT * FROM providers').all();
    const settings = {};
    for (const key of EXPORTABLE_SETTINGS) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      if (row) settings[key] = row.value;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="agenthotel-export-${stamp}.json"`);
    res.json({
      app: 'agenthotel',
      version: 1,
      exportedAt: new Date().toISOString(),
      agents,
      providers,
      settings
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/system/import', requireAuth, (req, res) => {
  const data = req.body;
  if (!data || data.app !== 'agenthotel' || typeof data.version !== 'number') {
    return res.status(400).json({ error: 'Not a valid AgentHotel export file' });
  }
  if (data.version > 1) {
    return res.status(400).json({ error: `Export version ${data.version} is newer than this panel supports` });
  }
  try {
    const summary = {
      agents: { imported: 0, skipped: 0 },
      providers: { imported: 0, updated: 0 },
      settings: 0
    };

    db.transaction(() => {
      // Agents: keep existing entries (matched on id, name or domain).
      // Imported agents start as 'stopped' — their containers don't exist
      // on this host yet; the user redeploys them from the UI.
      const findAgent = db.prepare('SELECT id FROM agents WHERE id = ? OR name = ? OR (domain IS NOT NULL AND domain = ?)');
      const insertAgent = db.prepare(`INSERT INTO agents (id, name, runtime, domain, image, port, status, config, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const a of data.agents || []) {
        if (!a.id || !a.name || !a.runtime || !a.image || !a.port) { summary.agents.skipped++; continue; }
        if (findAgent.get(a.id, a.name, a.domain || null)) { summary.agents.skipped++; continue; }
        insertAgent.run(a.id, a.name, a.runtime, a.domain || null, a.image, a.port,
          'stopped', a.config || null, a.created_at || new Date().toISOString(), new Date().toISOString());
        summary.agents.imported++;
      }

      // Providers: upsert — match on id or name, update in place if found.
      const findProvider = db.prepare('SELECT id FROM providers WHERE id = ? OR name = ?');
      const insertProvider = db.prepare('INSERT INTO providers (id, name, type, baseUrl, apiKey, models, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      const updateProvider = db.prepare('UPDATE providers SET type = ?, baseUrl = ?, apiKey = ?, models = ? WHERE id = ?');
      for (const p of data.providers || []) {
        if (!p.id || !p.name || !p.type) continue;
        const existing = findProvider.get(p.id, p.name);
        if (existing) {
          updateProvider.run(p.type, p.baseUrl || null, p.apiKey || null, p.models || null, existing.id);
          summary.providers.updated++;
        } else {
          insertProvider.run(p.id, p.name, p.type, p.baseUrl || null, p.apiKey || null, p.models || null,
            p.created_at || new Date().toISOString());
          summary.providers.imported++;
        }
        // Agents keep their ids here, so a gateway's row still finds its guest.
        if (p.gateway_agent) db.prepare('UPDATE providers SET gateway_agent = ? WHERE id = ?').run(p.gateway_agent, existing ? existing.id : p.id);
      }

      const upsertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      for (const key of EXPORTABLE_SETTINGS) {
        if (data.settings && data.settings[key] !== undefined) {
          upsertSetting.run(key, String(data.settings[key]));
          summary.settings++;
        }
      }
    })();

    logEvent('import', null, `Instance imported: ${summary.agents.imported} agents (${summary.agents.skipped} skipped), ${summary.providers.imported} providers added, ${summary.providers.updated} updated`);
    res.json({ success: true, ...summary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/console/execute', requireAuth, (req, res) => {
  const { command } = req.body;
  if (!command) return res.status(400).json({ error: 'Command required' });

  // Run on the VPS host when nsenter into PID 1's namespaces works (requires
  // pid: host + CAP_SYS_ADMIN, see docker-compose.yml); otherwise fall back to
  // executing inside the backend container. execFile with an args array keeps
  // quoting safe — the command string is passed whole to the host's /bin/sh.
  if (hostExecAvailable()) {
    execFile('nsenter', ['-t', '1', '-m', '-u', '-i', '-n', '-p', '--', '/bin/sh', '-c', command], {
      timeout: 30000,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024
    }, (err, stdout, stderr) => {
      const output = (stdout || '') + (stderr || '');
      if (err) {
        return res.json({ output, success: false, error: err.message, host: true });
      }
      res.json({ output, success: true, host: true });
    });
    return;
  }

  try {
    const output = execSync(command, {
      cwd: '/app',
      timeout: 30000,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });

    res.json({ output, success: true, host: false });
  } catch (err) {
    res.json({
      output: err.stdout + err.stderr,
      success: false,
      error: err.message,
      host: false
    });
  }
});

// Cloudflare Tunnel: an optional front door that needs no open ports, no DNS
// record pointing at this host and no local certificate. The token is stored
// like any other secret and never returned in full.
const tunnel = require('./lib/cloudflareTunnel');

app.get('/api/system/tunnel', requireAuth, async (req, res) => {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'cloudflare_tunnel_token'").get();
    const state = await tunnel.status(docker);
    res.json({
      ...state,
      configured: !!row?.value,
      token: row?.value ? '***' + row.value.slice(-4) : null,
      origin: tunnel.ORIGIN,
      logs: state.installed ? await tunnel.logs(docker, 20) : ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/system/tunnel', requireAuth, async (req, res) => {
  try {
    // Re-use the stored token when the form is submitted without one, so
    // restarting the tunnel does not mean pasting the secret again.
    const stored = db.prepare("SELECT value FROM settings WHERE key = 'cloudflare_tunnel_token'").get()?.value;
    const token = (req.body?.token || '').trim() || stored;
    if (!token) return res.status(400).json({ error: 'A Cloudflare tunnel token is required' });
    // A malformed token is the operator's typo, not a server fault — say so
    // with a 400 rather than letting start() throw into the 500 handler.
    if (token.length < 20) return res.status(400).json({ error: 'That does not look like a Cloudflare tunnel token' });

    const result = await tunnel.start(docker, token);
    db.prepare("INSERT INTO settings (key, value) VALUES ('cloudflare_tunnel_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(token);
    logEvent('tunnel.started', null, `Cloudflare tunnel started on ${result.network}`);
    res.json({ running: true, origin: result.origin, network: result.network });
  } catch (err) {
    logEvent('tunnel.error', null, `Cloudflare tunnel failed to start: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/system/tunnel', requireAuth, async (req, res) => {
  try {
    await tunnel.remove(docker);
    // The token stays so the tunnel can be switched back on without pasting
    // it again; ?forget=1 drops it as well.
    if (req.query?.forget) {
      db.prepare("DELETE FROM settings WHERE key = 'cloudflare_tunnel_token'").run();
    }
    logEvent('tunnel.stopped', null, 'Cloudflare tunnel stopped');
    res.json({ running: false, forgotten: !!req.query?.forget });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// NetBird: the hotel as a peer on a WireGuard mesh (lib/netbird.js) — a front
// door through NetBird's reverse proxy, NetBird Cloud by default or
// self-hosted, and a private way in for the operator. The setup key is stored
// like any other secret and never returned in full.
const netbird = require('./lib/netbird');
const { setMeshTrusted } = require('./lib/rateLimit');

// NetBird's reverse proxy reaches Caddy from the mesh range, so Caddy must
// believe its X-Forwarded-* headers (guests then see https), and the throttle
// must read the visitor's address from them. Applied at start and whenever
// NetBird is switched on; the range is also in docker/caddy.json.
// Caddy's {http.vars.client_ip}, which agent routes pass on as X-Real-IP, is
// the visitor only when Caddy reads X-Forwarded-For from the right: the
// default takes the left-most entry, and through Cloudflare that one is
// whatever the visitor sent. Strict mode takes the right-most address that is
// not a trusted proxy (cloudflared on the Docker network, NetBird's proxy in
// the mesh range). A visitor reaching Caddy directly is not trusted, so the
// headers are ignored and the connection's own address counts. In
// docker/caddy.json too; applied here so an upgrade needs no Caddy restart.
async function realClientIp() {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  const base = `${caddyApiUrl}/config/apps/http/servers/srv0`;
  try {
    for (const [key, value] of [['client_ip_headers', ['X-Forwarded-For']], ['trusted_proxies_strict', 1]]) {
      const res = await caddySet(`${base}/${key}`, value);
      if (!res.ok) console.warn(`[Caddy] Could not set ${key}: ${res.status} ${(await res.text()).slice(0, 120)}`);
    }
  } catch (err) {
    console.warn(`[Caddy] Could not configure the client address: ${err.message}`);
  }
}

// Plain http is sent on to https by one route at the front of srv0's list
// (lib/httpsRedirect.js says why, and what it leaves alone). Agent routes are
// inserted at the front too, so this runs after each of them and once a
// minute: it puts the route back first, adds it when Caddy lost it, and takes
// it away when the panel has no domain or the operator set https_redirect off.
async function ensureHttpsRedirect() {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  const routesUrl = `${caddyApiUrl}/config/apps/http/servers/srv0/routes`;
  try {
    const res = await caddyFetch(routesUrl);
    if (!res.ok) return;
    const want = httpsRedirect.wanted({ panelDomain: getSetting('panel_domain'), setting: getSetting('https_redirect') });
    const step = httpsRedirect.plan(await res.json(), want);
    if (step === 'none') return;
    if (step === 'remove' || step === 'move') {
      await caddyFetch(`${caddyApiUrl}/id/${httpsRedirect.ID}`, { method: 'DELETE' });
    }
    if (step === 'insert' || step === 'move') {
      const put = await caddyFetch(`${routesUrl}/0`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(httpsRedirect.route())
      });
      if (!put.ok) console.warn(`[Caddy] Could not add the https redirect: ${put.status} ${(await put.text()).slice(0, 120)}`);
      else if (step === 'insert') console.log('[Caddy] Plain http is sent on to https');
    } else {
      console.log('[Caddy] The https redirect is off');
    }
  } catch (err) {
    console.warn(`[Caddy] Could not check the https redirect: ${err.message}`);
  }
}

async function trustMeshProxies() {
  const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
  try {
    const res = await caddyFetch(`${caddyApiUrl}/config/apps/http/servers/srv0/trusted_proxies`);
    const current = res.ok ? await res.json() : null;
    const ranges = current?.ranges || ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
    if (!ranges.includes(netbird.MESH_RANGE)) {
      await caddyFetch(`${caddyApiUrl}/config/apps/http/servers/srv0/trusted_proxies`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'static', ranges: [...ranges, netbird.MESH_RANGE] })
      });
    }
  } catch (err) {
    console.warn(`[NetBird] Could not add the mesh range to Caddy's trusted proxies: ${err.message}`);
  }
}
{
  const on = !!db.prepare("SELECT value FROM settings WHERE key = 'netbird_setup_key'").get()?.value;
  setMeshTrusted(on);
  if (on) setTimeout(() => trustMeshProxies(), 5000).unref?.();
}

// Publishing guests through NetBird (lib/netbirdPublish.js): on only while
// NetBird is configured, publishing is switched on and an API token is stored.
// Runs from the minute loop, but calls NetBird only when the guests' domains
// changed or ten minutes passed, so the API sees a few calls an hour.
let netbirdPublishReport = null;
let netbirdPublishSig = null;
let netbirdPublishAt = 0;
let netbirdPublishRunning = null;
function netbirdSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || null;
}
function netbirdPublishOn() {
  return !!netbirdSetting('netbird_setup_key') && netbirdSetting('netbird_publish') === 'true' && !!netbirdSetting('netbird_api_token');
}
async function syncNetbirdPublish({ force = false, token = null } = {}) {
  if (!force && !netbirdPublishOn()) return null;
  const guests = db.prepare("SELECT domain FROM agents WHERE domain IS NOT NULL AND domain != '' ORDER BY domain").all().map(r => r.domain);
  const sig = JSON.stringify(guests);
  if (!force && sig === netbirdPublishSig && Date.now() - netbirdPublishAt < 10 * 60 * 1000) return netbirdPublishReport;
  if (netbirdPublishRunning) return netbirdPublishRunning;
  netbirdPublishRunning = (async () => {
    try {
      const state = await netbird.status(docker);
      if (!state.connected || !state.ip) throw new Error('NetBird is not connected — publishing waits until it is');
      const report = await netbirdPublish.sync({
        db,
        token: token || netbirdSetting('netbird_api_token'),
        managementUrl: netbirdSetting('netbird_management_url') || netbird.CLOUD_MANAGEMENT_URL,
        peerIp: state.ip,
        guests,
        originPort: netbird.ORIGIN_PORT
      });
      netbirdPublishReport = report;
      netbirdPublishSig = sig;
      netbirdPublishAt = Date.now();
      for (const f of report.failed) logEvent('netbird.publish_failed', null, `NetBird could not publish ${f.domain}: ${f.error}`);
      return report;
    } catch (err) {
      netbirdPublishReport = { ...(netbirdPublishReport || {}), error: err.message, at: new Date().toISOString() };
      netbirdPublishAt = Date.now();
      throw err;
    } finally {
      netbirdPublishRunning = null;
    }
  })();
  return netbirdPublishRunning;
}

app.get('/api/system/netbird', requireAuth, async (req, res) => {
  try {
    const key = db.prepare("SELECT value FROM settings WHERE key = 'netbird_setup_key'").get()?.value;
    const mgmt = db.prepare("SELECT value FROM settings WHERE key = 'netbird_management_url'").get()?.value || null;
    const name = db.prepare("SELECT value FROM settings WHERE key = 'netbird_hostname'").get()?.value || null;
    const state = await netbird.status(docker);
    res.json({
      ...state,
      configured: !!key,
      setupKey: key ? '***' + key.slice(-4) : null,
      managementUrl: mgmt || netbird.CLOUD_MANAGEMENT_URL,
      selfHosted: !!mgmt && mgmt !== netbird.CLOUD_MANAGEMENT_URL,
      hostname: name,
      originPort: netbird.ORIGIN_PORT,
      logs: state.installed ? await netbird.logs(docker, 20) : '',
      publish: (() => {
        const token = netbirdSetting('netbird_api_token');
        return {
          enabled: netbirdSetting('netbird_publish') === 'true',
          apiToken: token ? '***' + token.slice(-4) : null,
          report: netbirdPublishReport
        };
      })()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/system/netbird', requireAuth, async (req, res) => {
  try {
    const get = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value || null;
    const storedKey = get('netbird_setup_key');
    const storedMgmt = get('netbird_management_url');
    const setupKey = (req.body?.setupKey || '').trim() || storedKey;
    if (!setupKey) return res.status(400).json({ error: 'A NetBird setup key is required' });
    if (setupKey.length < 20) return res.status(400).json({ error: 'That does not look like a NetBird setup key' });
    let managementUrl;
    try {
      managementUrl = req.body && 'managementUrl' in req.body
        ? netbird.normalizeManagementUrl(req.body.managementUrl)
        : (storedMgmt || netbird.CLOUD_MANAGEMENT_URL);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    const panelDomain = get('panel_domain');
    const hostname = (req.body?.hostname || '').trim() || get('netbird_hostname') || (panelDomain ? panelDomain.split('.')[0] : 'agenthotel');
    // A different key or management server is a different peer.
    const fresh = !!storedKey && (setupKey !== storedKey || managementUrl !== (storedMgmt || netbird.CLOUD_MANAGEMENT_URL));

    const result = await netbird.start(docker, { setupKey, managementUrl, hostname, fresh });
    const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    put.run('netbird_setup_key', setupKey);
    put.run('netbird_management_url', managementUrl);
    put.run('netbird_hostname', result.hostname);
    setMeshTrusted(true);
    await trustMeshProxies();
    logEvent('netbird.started', null, `NetBird started as ${result.hostname} on ${result.managementUrl}`);
    res.json({ running: true, ...result });
  } catch (err) {
    logEvent('netbird.error', null, `NetBird failed to start: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Switch publishing on or off, and store the API token. A token is tried
// before it is stored, so a wrong one never switches publishing on.
app.post('/api/system/netbird/publish', requireAuth, async (req, res) => {
  const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const enabled = req.body?.enabled !== false;
  try {
    if (!enabled) {
      const result = await netbirdPublish.unpublishAll({
        db,
        token: netbirdSetting('netbird_api_token'),
        managementUrl: netbirdSetting('netbird_management_url') || netbird.CLOUD_MANAGEMENT_URL
      });
      put.run('netbird_publish', 'false');
      netbirdPublishReport = null;
      netbirdPublishSig = null;
      await removeUnownedRoutes().catch(() => {});
      logEvent('netbird.unpublished', null, `Stopped publishing guests through NetBird (${result.removed} service(s) removed)`);
      return res.json({ enabled: false, ...result });
    }
    if (!netbirdSetting('netbird_setup_key')) return res.status(400).json({ error: 'Join the NetBird mesh first' });
    const token = String(req.body?.apiToken || '').trim() || netbirdSetting('netbird_api_token');
    if (!token) return res.status(400).json({ error: 'A NetBird API token is required' });
    let report;
    try {
      report = await syncNetbirdPublish({ force: true, token });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    put.run('netbird_api_token', token);
    put.run('netbird_publish', 'true');
    await reconcileAgentRoutes({ onlyMissing: true }).catch(() => {});
    logEvent('netbird.published', null, `Publishing guests through NetBird: ${report.published.length} published, ${report.failed.length} failed`);
    res.json({ enabled: true, report });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sync now, without waiting for the minute loop.
app.post('/api/system/netbird/publish/sync', requireAuth, async (req, res) => {
  if (!netbirdPublishOn()) return res.status(400).json({ error: 'Publishing through NetBird is off' });
  try {
    const report = await syncNetbirdPublish({ force: true });
    await reconcileAgentRoutes({ onlyMissing: true }).catch(() => {});
    await removeUnownedRoutes().catch(() => {});
    res.json({ report });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/system/netbird', requireAuth, async (req, res) => {
  try {
    // Leaving the mesh for good takes down what the panel published first:
    // services pointing at a peer that is gone would only answer errors.
    if (req.query?.forget) {
      await netbirdPublish.unpublishAll({
        db,
        token: netbirdSetting('netbird_api_token'),
        managementUrl: netbirdSetting('netbird_management_url') || netbird.CLOUD_MANAGEMENT_URL
      }).catch(err => console.warn(`[NetBird] Could not unpublish: ${err.message}`));
      netbirdPublishReport = null;
      netbirdPublishSig = null;
    }
    await netbird.remove(docker);
    if (req.query?.forget) {
      for (const k of ['netbird_setup_key', 'netbird_management_url', 'netbird_hostname', 'netbird_api_token', 'netbird_publish']) {
        db.prepare('DELETE FROM settings WHERE key = ?').run(k);
      }
      try { await docker.getVolume(netbird.VOLUME).remove(); } catch (_) {}
      setMeshTrusted(false);
    }
    logEvent('netbird.stopped', null, req.query?.forget ? 'NetBird stopped and forgotten' : 'NetBird stopped');
    res.json({ running: false, forgotten: !!req.query?.forget });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/system/mcp-status', requireAuth, (req, res) => {
  try {
    const fs = require('fs');
    const path = require('path');
    
    const mcpDir = '/app/mcp';
    const mcpServerFile = path.join(mcpDir, 'server.js');
    const mcpConfigFile = path.join(mcpDir, 'config.json');
    
    let mcpInstalled = fs.existsSync(mcpServerFile);
    const enabledRow = db.prepare("SELECT value FROM settings WHERE key = 'mcp_enabled'").get();
    let mcpConfigured = enabledRow ? enabledRow.value === 'true' : fs.existsSync(mcpConfigFile);
    let mcpRunning = false;
    let mcpEndpoint = null;
    let mcpToken = null;
    
    // The endpoint and the token are read from what /mcp actually checks — the
    // settings — not from config.json. That file lives in the image, so every
    // upgrade deleted it, and with it the Token row: the copy and rotate
    // buttons vanished, and after a rotation it showed the old token's last
    // four.
    if (mcpConfigured) {
      const authToken = db.prepare("SELECT value FROM settings WHERE key = 'auth_token'").get()?.value;
      mcpEndpoint = '/mcp';
      mcpToken = authToken ? '***' + authToken.slice(-4) : null;
    }
    
    // /mcp is served by this process (mcp.js), so it answers whenever it is
    // switched on. This used to look for a separate "node … mcp … server"
    // process from an early version, found none, and showed a working
    // endpoint as merely "Configured".
    mcpRunning = mcpConfigured;
    
    res.json({
      installed: mcpInstalled,
      configured: mcpConfigured,
      running: mcpRunning,
      endpoint: mcpEndpoint,
      token: mcpToken
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The token an MCP client needs: the static panel token, the only credential
// /mcp accepts. Since a login got a session of its own, the browser's token is
// a session — the Connect page put that in every client config and asked /mcp
// for its tool list with it, which answered 401 ("the MCP endpoint did not
// answer"). A session that can see this can already rotate the token and be
// handed the new one, so this widens nothing.
app.get('/api/system/mcp-token', requireAuth, (req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'auth_token'").get();
  if (!row || !row.value) return res.status(404).json({ error: 'No panel token — run setup first' });
  res.json({ token: row.value });
});

// Turning MCP off is the other half of a switch. Without it the only way to
// revoke an agent's access was to rotate the token, which breaks every other
// client at the same time.
app.post('/api/system/mcp-disable', requireAuth, (req, res) => {
  try {
    db.prepare("INSERT INTO settings (key, value) VALUES ('mcp_enabled','false') ON CONFLICT(key) DO UPDATE SET value='false'").run();
    logEvent('mcp.disabled', null, 'MCP endpoint disabled');
    res.json({ enabled: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/system/mcp-enable', requireAuth, async (req, res) => {
  try {
    const fs = require('fs');
    const path = require('path');
    const { execSync } = require('child_process');
    
    const mcpDir = '/app/mcp';
    if (!fs.existsSync(mcpDir)) {
      fs.mkdirSync(mcpDir, { recursive: true });
    }
    
    const authToken = db.prepare("SELECT value FROM settings WHERE key = 'auth_token'").get()?.value;
    
    if (!authToken) {
      return res.status(500).json({ error: 'No auth token found' });
    }
    
    // The flag is what gates the endpoint now; the file is written only so an
    // older panel rolled back onto this data still reads as enabled.
    db.prepare("INSERT INTO settings (key, value) VALUES ('mcp_enabled','true') ON CONFLICT(key) DO UPDATE SET value='true'").run();
    logEvent('mcp.enabled', null, 'MCP endpoint enabled');

    const config = {
      endpoint: '/mcp',
      token: authToken,
      enabled: true,
      createdAt: new Date().toISOString()
    };
    
    fs.writeFileSync(path.join(mcpDir, 'config.json'), JSON.stringify(config, null, 2));
    
    res.json({ 
      message: 'MCP enabled',
      endpoint: config.endpoint,
      token: '***' + authToken.slice(-4)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/certificates', requireAuth, async (req, res) => {
  try {
    // Caddy stores managed Let's Encrypt certificates as PEM files under
    // /data/caddy/certificates/<issuer-directory>/<domain>/<domain>.crt, with a
    // sibling .json carrying SANs + ACME renewal metadata. The Caddy admin API's
    // /pki/certificates/local only exposes the internal CA, not LE certs, so we
    // read the real leaf certs from disk via docker exec and parse them here.
    const output = await execCapture('agenthotel-caddy', [
      'sh', '-c',
      "for f in $(find /data/caddy/certificates -name '*.crt' 2>/dev/null); do echo \"===FILE:$f\"; cat \"$f\"; echo '===END'; done"
    ]);

    const crypto = require('crypto');
    const blocks = output.split(/===FILE:/);
    const certificates = [];
    const pemRe = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
    for (const block of blocks) {
      if (!block.trim()) continue;
      const m = block.match(pemRe);
      if (!m) continue;
      for (const pem of m) {
        try {
          const cert = new crypto.X509Certificate(Buffer.from(pem));
          const issuerCN = (cert.issuer.match(/CN=([^,]+)/) || [])[1] || cert.issuer;
          const sans = cert.subjectAltName
            ? cert.subjectAltName.replace(/DNS:/g, '').split(',').map(s => s.trim()).filter(Boolean)
            : [];
          const primary = sans[0] || (cert.subject.match(/CN=([^,]+)/) || [])[1] || 'unknown';
          certificates.push({
            domain: primary,
            sans,
            issuer: issuerCN,
            notBefore: new Date(cert.validFrom).toISOString(),
            notAfter: new Date(cert.validTo).toISOString(),
            fingerprint: cert.fingerprint256 ? cert.fingerprint256.slice(0, 23) : null
          });
        } catch (e) {
          // Skip unparseable/intermediate certs in the chain.
        }
      }
    }
    // Dedupe by domain, keep the cert with the latest expiry. Only return leaf
    // certificates (those with hostname SANs) — full chains on disk also embed
    // the Let's Encrypt intermediate/root certs which aren't user-relevant.
    const byDomain = {};
    for (const c of certificates) {
      if (!c.sans || c.sans.length === 0) continue; // skip intermediate/root certs
      const k = c.domain;
      if (!byDomain[k] || new Date(c.notAfter) > new Date(byDomain[k].notAfter)) byDomain[k] = c;
    }
    res.json(Object.values(byDomain).sort((a, b) => new Date(a.notAfter) - new Date(b.notAfter)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/domains', requireAuth, async (req, res) => {
  try {
    const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
    const fetch = require('node-fetch');

    const routesRes = await caddyFetch(`${caddyApiUrl}/config/apps/http/servers/srv0/routes`);
    const routes = await routesRes.json();

    // Index running agent containers once for O(1) lookups + live status.
    const containers = await docker.listContainers({ all: true }).catch(() => []);
    const byName = {};
    for (const c of containers) {
      for (const n of (c.Names || [])) byName[n.replace(/^\//, '')] = c;
    }

    const domains = routes
      .filter(r => r['@id'] && r['@id'].startsWith('agent-'))
      .map(r => {
        const host = r.match?.[0]?.host?.[0] || 'unknown';
        const { container = 'unknown', port = '' } = routeUpstream(r) || {};
        const live = byName[container];
        const agent = db.prepare('SELECT name, runtime, status FROM agents WHERE domain = ?').get(host);
        // A route an agent owns is never offered for removal: the reconciler
        // puts it back within a minute, so removing it only takes the guest
        // offline in between. Without a container it shows as missing.
        const orphaned = !live && !agent;
        return {
          id: r['@id'],
          domain: host,
          container,
          port,
          url: `https://${host}`,
          agentName: agent?.name || (live ? '(external container)' : '(orphaned route)'),
          runtime: agent?.runtime || 'external',
          status: live ? (live.State === 'running' ? 'running' : live.State) : (agent ? 'missing' : 'orphaned'),
          orphaned
        };
      });

    const panelRoute = routes.find(r => r['@id'] === 'panel-route');
    if (panelRoute) {
      const panelHost = panelRoute.match?.[0]?.host?.[0] || 'panel';
      domains.unshift({
        id: 'panel-route',
        domain: panelHost,
        container: 'agenthotel-frontend',
        port: '80',
        url: `https://${panelHost}`,
        agentName: 'AgentHotel',
        runtime: 'panel',
        status: 'running',
        orphaned: false
      });
    }

    res.json(domains);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Remove a Caddy route by its @id. Used to clean up orphaned/stale domain
// routes whose backing container no longer exists. Refuses to touch panel-route.
app.delete('/api/domains/:id', requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    if (!id.startsWith('agent-')) return res.status(400).json({ error: 'Can only remove agent routes' });
    const owner = db.prepare('SELECT name FROM agents WHERE domain = ?').get(id.slice('agent-'.length));
    if (owner) {
      return res.status(409).json({ error: `${owner.name} owns this route; the panel re-adds it every minute. Change or remove the agent's domain instead.` });
    }
    const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
    const fetch = require('node-fetch');
    const del = await caddyFetch(`${caddyApiUrl}/id/${id}`, { method: 'DELETE' });
    if (!del.ok) return res.status(502).json({ error: `Caddy responded ${del.status}` });
    res.json({ deleted: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/profile', requireAuth, (req, res) => {
  const email = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_email');
  res.json({ email: email?.value || 'admin@example.com' });
});

app.put('/api/profile/email', requireAuth, (req, res) => {
  try {
    const { email, password } = req.body;
    
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' });
    }
    
    const storedHash = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_password_hash');
    const storedSalt = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_password_salt');
    
    const hash = hashPassword(password, storedSalt.value);
    if (hash !== storedHash.value) {
      return res.status(401).json({ error: 'Invalid password' });
    }
    
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(email, 'admin_email');
    res.json({ success: true, email });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/profile/password', requireAuth, (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current and new password required' });
    }
    
    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters' });
    }
    
    const storedHash = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_password_hash');
    const storedSalt = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_password_salt');
    
    const currentHash = hashPassword(currentPassword, storedSalt.value);
    if (currentHash !== storedHash.value) {
      return res.status(401).json({ error: 'Invalid current password' });
    }
    
    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = hashPassword(newPassword, newSalt);
    
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(newHash, 'admin_password_hash');
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(newSalt, 'admin_password_salt');
    
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GIT_COMMIT/GIT_VERSION are baked into the image at build time (ARG -> ENV in
// backend/Dockerfile), so they describe the code that is actually running and
// change exactly when the image is rebuilt.
function currentCommit() {
  const commit = (process.env.GIT_COMMIT || '').trim();
  return commit && commit !== 'unknown' ? commit : 'unknown';
}

// Commits are compared as 7-char prefixes: GIT_COMMIT comes from
// `git rev-parse --short HEAD`, whose length varies with repo size, while
// GitHub returns the full sha.
function shortSha(sha) {
  return (sha || '').trim().substring(0, 7);
}

// Rotate the panel token. There is exactly one — the same value authenticates
// the UI, the REST API and MCP — so this is how access is revoked once a token
// has been shared with an agent, pasted somewhere it should not have been, or
// simply outlived its purpose. Without it a leaked token was permanent, and
// the token is root-equivalent on this host.
//
// Every other client breaks immediately, by design: connected MCP clients, other
// browsers, any script holding the old value. The caller gets the new token back
// so the session that rotated stays signed in.
app.post('/api/system/token/rotate', requireAuth, (req, res) => {
  try {
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare("UPDATE settings SET value = ? WHERE key = 'auth_token'").run(token);
    logEvent('auth.token_rotated', null, 'Panel token rotated — other clients must reconnect');
    res.json({ token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/system/version', requireAuth, (req, res) => {
  try {
    const commit = currentCommit();
    const tagged = (process.env.GIT_VERSION || '').trim();
    const version = tagged && tagged !== 'unknown' ? tagged : commit;
    res.json({ version, commit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/system/check-update', requireAuth, async (req, res) => {
  try {
    const current = currentCommit();

    const fetch = require('node-fetch');
    const githubRes = await fetch('https://api.github.com/repos/magnusfroste/agenthotel/commits/main');
    const githubData = await githubRes.json();
    
    // GitHub returns an error object (e.g. rate limit) without a sha — don't crash.
    if (!githubData || !githubData.sha) {
      return res.json({
        hasUpdate: false,
        currentVersion: shortSha(current),
        error: githubData?.message || 'Could not fetch latest commit from GitHub'
      });
    }

    const latestCommit = shortSha(githubData.sha);
    const hasUpdate = current !== 'unknown' && shortSha(current) !== latestCommit;

    // The subject and date let the sidebar say what the newest commit is,
    // so deciding whether an upgrade is worth the interruption needs no click.
    const subject = String(githubData.commit?.message || '').split('\n')[0].slice(0, 120);
    res.json({
      hasUpdate,
      currentVersion: shortSha(current),
      latestVersion: latestCommit,
      remoteCommit: latestCommit,
      latestSubject: subject,
      latestDate: githubData.commit?.committer?.date || null,
      repoUrl: 'https://github.com/magnusfroste/agenthotel'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Self-upgrade: there is no checkout inside the container, but the backend runs
// with pid: host + privileged, so it can nsenter onto the host and drive the
// real `git pull && docker compose build && docker compose up -d` there.
const UPGRADE_SCRIPT_PATH = '/tmp/agenthotel-upgrade.sh';
const UPGRADE_LOG_PATH = '/var/log/agenthotel-upgrade.log';
const UPGRADE_SSH_HINT = 'Upgrade on the host via ssh: cd <install dir> && git pull && docker compose build --build-arg GIT_COMMIT=$(git rev-parse --short HEAD) && docker compose up -d';
let upgradeStartedAt = null;

// Where the panel's own compose project lives on the host. docker compose
// stamps the project directory onto every container it creates, so the install
// path never has to be hardcoded (AGENTHOTEL_DIR overrides it if it ever is).
async function hostProjectDir() {
  if (process.env.AGENTHOTEL_DIR) return process.env.AGENTHOTEL_DIR;
  const info = await docker.getContainer(os.hostname()).inspect();
  const labels = (info.Config && info.Config.Labels) || {};
  return labels['com.docker.compose.project.working_dir'] || null;
}

// The upgrade recreates this very container, so the script must outlive it:
// it leaves the panel's process group (setsid, done by the launcher) and its
// cgroup, otherwise `docker compose up -d` kills the process running it.
function buildUpgradeScript(dir) {
  return `#!/bin/sh
# Generated by AgentHotel's self-upgrade endpoint. Runs on the host.
trap '' HUP INT TERM
# Escape the panel container's cgroup — docker kills everything left in it
# when the container is recreated a few lines further down.
echo $$ > /sys/fs/cgroup/cgroup.procs 2>/dev/null || true
for tasks in /sys/fs/cgroup/*/tasks; do echo $$ > "$tasks" 2>/dev/null || true; done

# Verify it, and refuse to continue if it did not work. Proceeding silently
# means the compose recreate below kills this script part-way and leaves the
# panel down, which is worse than not upgrading at all.
if grep -q 'docker-' /proc/self/cgroup 2>/dev/null; then
  echo "ABORTED: could not leave the panel container's cgroup."
  echo "Upgrading from here would kill this script when the backend is recreated."
  echo "Run it on the host instead: git pull, docker compose build, docker compose up -d"
  exit 1
fi
echo "=== left the panel cgroup: $(cat /proc/self/cgroup)"

set -e
cd ${shQuote(dir)}
echo "=== upgrade started $(date -u +%Y-%m-%dT%H:%M:%SZ) in $(pwd)"
git pull --ff-only
COMMIT=$(git rev-parse --short HEAD)
# The host command was copied to /usr/local/bin once, at install, and never
# again: a fix to it reached no panel installed before the fix. A rename, so
# a copy of it running right now keeps reading the old file.
if [ -f bin/agenthotel ] && [ -f /usr/local/bin/agenthotel ] && ! cmp -s bin/agenthotel /usr/local/bin/agenthotel; then
  cp bin/agenthotel /usr/local/bin/.agenthotel.new && chmod 755 /usr/local/bin/.agenthotel.new \
    && mv -f /usr/local/bin/.agenthotel.new /usr/local/bin/agenthotel && echo "=== updated /usr/local/bin/agenthotel"
fi
echo "=== building $COMMIT"
docker compose build --build-arg GIT_COMMIT="$COMMIT"
echo "=== restarting"
docker compose up -d
echo "=== upgrade finished at $COMMIT"
`;
}

async function upgradeHandler(req, res) {
  if (!hostExecAvailable()) {
    return res.status(501).json({
      error: `Cannot reach the host (nsenter into the host namespaces failed). ${UPGRADE_SSH_HINT}`
    });
  }

  // lib/upgradeGuard.js says what each would cut off, and which can be forced.
  const blocker = upgradeBlockerNow();
  if (blocker && (!blocker.forceable || req.body?.force !== true)) {
    return res.status(blocker.status).json(blocker.body);
  }

  // The upgrade builds two images on the host. With too little room the
  // build dies part-way ("no space left on device"), the panel stays on the
  // old version, and what the build wrote fills the disk the rest of the way
  // — panel.example.com went to 100% that way on 2026-10-17. Refuse up front.
  try {
    const { disk } = await require('./lib/observability').collectHostMetrics();
    const free = disk.total - disk.used;
    const need = 2 * 1024 ** 3;
    if (disk.total && free < need && req.body?.force !== true) {
      return res.status(507).json({
        error: `Only ${(free / 1024 ** 3).toFixed(1)} GB free on the host — an upgrade needs about 2 GB to build. ` +
          'Free space first: System → Disk by agent shows where it goes, and Run Cleanup Now clears the build cache.'
      });
    }
  } catch (_) { /* cannot measure: go ahead as before */ }

  let dir;
  try {
    dir = await hostProjectDir();
  } catch (err) {
    return res.status(500).json({ error: `Could not inspect the panel container: ${err.message}` });
  }
  if (!dir) {
    return res.status(501).json({
      error: `Could not locate the AgentHotel checkout on the host. Set AGENTHOTEL_DIR, or ${UPGRADE_SSH_HINT}`
    });
  }

  try {
    execFileSync('nsenter', [...HOST_NS_ARGS, '/bin/sh', '-c',
      `test -f ${shQuote(`${dir}/docker-compose.yml`)} && test -d ${shQuote(`${dir}/.git`)}`
    ], { stdio: 'ignore' });
  } catch (err) {
    return res.status(501).json({
      error: `${dir} on the host is not a git checkout of AgentHotel. ${UPGRADE_SSH_HINT}`
    });
  }

  // Write the script onto the host via stdin, then launch it with setsid so it
  // survives this container being recreated. The launcher itself exits at once.
  // The braces matter: `&` would otherwise background the whole AND-list, and a
  // background job's stdin is /dev/null — cat would read EOF instead of the
  // script.
  const launcher = `cat > ${UPGRADE_SCRIPT_PATH} && chmod +x ${UPGRADE_SCRIPT_PATH} && `
    + `{ setsid ${UPGRADE_SCRIPT_PATH} </dev/null >${UPGRADE_LOG_PATH} 2>&1 & }`;
  const child = spawn('nsenter', [...HOST_NS_ARGS, '/bin/sh', '-c', launcher], {
    stdio: ['pipe', 'ignore', 'pipe']
  });

  let stderr = '';
  let replied = false;
  const reply = (status, body) => {
    if (replied) return;
    replied = true;
    res.status(status).json(body);
  };

  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', err => reply(500, { error: `Failed to start the upgrade: ${err.message}` }));
  // An EPIPE here (launcher died before reading the script) is an unhandled
  // 'error' event otherwise, which would take the whole panel down.
  child.stdin.on('error', err => reply(500, { error: `Failed to start the upgrade: ${err.message}` }));
  child.on('exit', code => {
    if (code !== 0) {
      return reply(500, { error: `Failed to start the upgrade: ${stderr.trim() || `exit code ${code}`}` });
    }
    upgradeStartedAt = Date.now();
    logEvent('system.upgrade', null, `Self-upgrade started on the host in ${dir}`);
    reply(202, {
      started: true,
      dir,
      log: UPGRADE_LOG_PATH,
      currentVersion: shortSha(currentCommit())
    });
  });
  child.stdin.end(buildUpgradeScript(dir));
}

function deploysRunning() {
  return deploys.deploysInFlight(db.prepare('SELECT id, name, status FROM agents').all(), buildProgress);
}

// What an upgrade would interrupt now, or null. A deploy cut off at step 7/18
// produced no image and left its guest failed (2026-10-09); a backup cut off
// leaves a guest frozen until the start-up sweep thaws it; a move cut off
// spends its ticket.
function upgradeBlockerNow() {
  return require('./lib/upgradeGuard').upgradeBlocker({
    upgradeRunning: Boolean(upgradeStartedAt && Date.now() - upgradeStartedAt < 15 * 60 * 1000),
    deploys: deploysRunning(),
    backup: backupState.running ? (backupState.current || 'starting') : null,
    moves: movesRunning()
  });
}

// The same question for `agenthotel upgrade` and `restart` on the host, which
// recreate the backend without going through the upgrade endpoint.
app.get('/api/system/upgrade/blockers', requireAuth, (req, res) => {
  const blocker = upgradeBlockerNow();
  res.json(blocker ? { blocked: true, ...blocker.body } : { blocked: false });
});

// What an upgrade would interrupt, so the confirm dialog can name it.
app.get('/api/system/deploys', requireAuth, (req, res) => {
  res.json({ deploys: deploysRunning() });
});

app.post('/api/system/upgrade', requireAuth, upgradeHandler);
// Older name for the same action.
app.post('/api/system/update', requireAuth, upgradeHandler);

// Tail of the host-side upgrade log, so the UI (or a curl) can see how the
// build is going — including after the panel restarted mid-upgrade.
app.get('/api/system/upgrade-log', requireAuth, (req, res) => {
  if (!hostExecAvailable()) {
    return res.status(501).json({ error: 'Cannot reach the host (nsenter into the host namespaces failed).' });
  }
  execFile('nsenter', [...HOST_NS_ARGS, '/bin/sh', '-c', `tail -n 200 ${UPGRADE_LOG_PATH} 2>/dev/null`], {
    timeout: 10000,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024
  }, (err, stdout) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ log: stdout || '', path: UPGRADE_LOG_PATH });
  });
});

// The address the server is reached on from outside: what a DNS record for a
// guest points at. The panel shows it, and check_domain over MCP compares a
// name against it. Remembered for an hour: an agent checking names asks often.
let publicAddress = { ip: null, at: 0 };
async function serverAddress() {
  if (publicAddress.ip && Date.now() - publicAddress.at < 3600 * 1000) return publicAddress.ip;
  const fetch = require('node-fetch');
  const response = await fetch('https://api.ipify.org?format=json', { timeout: 5000 });
  const data = await response.json();
  if (!data || !data.ip) throw new Error('No address in the answer');
  publicAddress = { ip: data.ip, at: Date.now() };
  return data.ip;
}

// Whether the wildcard record for the hotel's guest domain (lib/guestDomain.js)
// points here: the Domains page asks when it shows the setting.
const panelDomainCheck = createDomainCheck();
app.get('/api/guest-domain/check', requireAuth, async (req, res) => {
  try {
    const base = req.query.domain !== undefined ? String(req.query.domain)
      : db.prepare('SELECT value FROM settings WHERE key = ?').get(guestDomain.SETTING_KEY)?.value || '';
    const problem = guestDomain.guestDomainProblem(base);
    if (problem) return res.status(400).json({ error: problem });
    const primary = db.prepare("SELECT value FROM settings WHERE key = 'panel_domain'").get()?.value || '';
    const address = await serverAddress().catch(() => null);
    res.json(await guestDomain.checkGuestDomain(base, panelDomainCheck, { hotel: panelHostnames(primary), addresses: [address] }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/system/ip', requireAuth, async (req, res) => {
  try {
    res.json({ ip: await serverAddress() });
  } catch (err) {
    try {
      const ip = execSync("hostname -I | awk '{print $1}'").toString().trim();
      res.json({ ip });
    } catch (err2) {
      res.status(500).json({ error: 'Could not determine IP address' });
    }
  }
});

// Uptime monitoring: probe every running agent with a domain every 60s, keep
// agents.status was written once at deploy and never reconciled, so the
// dashboard reported whatever the last write said — "running" for a container
// that had been restart-looping behind a 502 for an hour. This asks each
// runtime's declared criterion (lib/agentHealth.js) what its real state is and
// writes that back, so the panel shows what is true rather than what was
// intended.
try {
  db.exec('ALTER TABLE agents ADD COLUMN health TEXT');
} catch (_) { /* column already present */ }

// The template a guest was deployed from (lib/agentTemplate.js), so it can be
// shown as "Take" rather than "git-app". Older guests are matched once here.
try {
  db.exec('ALTER TABLE agents ADD COLUMN template TEXT');
} catch (_) { /* column already present */ }
try {
  const recipes = listTemplates(runtimes).filter(t => t.custom).map(t => getTemplate(t.id, runtimes)).filter(Boolean);
  const filled = require('./lib/agentTemplate').backfill(db, recipes);
  if (filled) console.log(`[Templates] Recorded the template of ${filled} existing guest(s)`);
} catch (err) {
  console.warn('[Templates] Could not match existing guests to templates:', err.message);
}

const healthState = new Map();

async function runHealthChecks() {
  const fetch = require('node-fetch');
  // config comes along because a generic guest declares its own criterion
  // there (HEALTHCHECK_PATH) — without it the health check silently saw none.
  const agents = db.prepare('SELECT id, name, runtime, port, status, config, updated_at, health FROM agents').all();

  for (const agent of agents) {
    // An agent mid-deploy has a row but no container yet, and a template image
    // can take minutes to build. Judging it then reported "failed: container
    // not found" for the whole build — alarming, and wrong: nothing had failed.
    // Deploy owns the status until it hands over.
    // Deploy owns the status while it works — but not for ever. A deploy that
    // died without writing one left the guest mid-flight permanently, exempt
    // from the very check that would have noticed. A build still running is
    // the deploy working, however long it takes (lib/deploysInFlight.js).
    const inFlight = deploys.sweepInFlight(agent, buildProgress.get(agent.id), Date.now(), deploys.queueSlot(deployQueue, agent.id));
    if (inFlight.action === 'skip') continue;
    if (inFlight.action === 'building' || inFlight.action === 'queued') {
      if (agent.health !== inFlight.health) {
        db.prepare('UPDATE agents SET health = ? WHERE id = ? AND status = ?').run(inFlight.health, agent.id, agent.status);
      }
      continue;
    }
    if (inFlight.buildError) {
      console.warn(`[Health] ${agent.name} is still '${agent.status}' after its build failed — judging it`);
    } else if (inFlight.stuck) {
      console.warn(`[Health] ${agent.name} has been '${agent.status}' for over 15 minutes with no build running — judging it anyway`);
    }
    // A guest stopped on purpose is not a patient. Judging it anyway turned a
    // deliberate stop into "failed: container not found" as soon as anything
    // reclaimed the stopped container — which the daily cleanup used to do.
    if (agent.status === 'stopped') continue;

    const plugin = runtimes[agent.runtime];
    // A compose guest has no container of the panel's making, so looking for
    // agenthotel-<id> found nothing and called a running stack "failed". Judge
    // it by the container its domain points at instead — the service that
    // actually has to answer. A stack with no route declared has nothing
    // meaningful to check, so it is left alone.
    let healthContainer = null;
    if (composeManaged(agent.runtime)) {
      if (typeof plugin?.routeTarget !== 'function') continue;
      try {
        let cfg = {};
        try { cfg = JSON.parse(agent.config || '{}'); } catch (e) {}
        const target = plugin.routeTarget(agent.id, cfg);
        if (!target) continue;
        healthContainer = target.container;
      } catch (err) { continue; }
    }
    let result;
    try {
      result = await evaluateHealth(docker, fetch, agent, plugin, healthContainer);
    } catch (err) {
      console.error(`[Health] ${agent.name}: ${err.message}`);
      continue;
    }

    // Paused (a backup copying its volumes): judged again once it is thawed,
    // with its status and last health state left as they were.
    if (result.state === 'paused') continue;

    const status = result.state === 'stopped' ? 'stopped'
      : result.state === 'missing' ? 'failed'
      : result.healthy ? 'running'
      : 'unhealthy';

    // Written every sweep: the reason string carries the current detail even
    // when the coarse status has not changed. A deploy a restart cut short
    // keeps saying so rather than "missing: container not found".
    const health = (inFlight.buildError && deploys.buildFailedHealth(inFlight.buildError, result))
      || deploys.sweptHealth(agent.health, result);
    db.prepare('UPDATE agents SET status = ?, health = ? WHERE id = ?')
      .run(status, health, agent.id);

    // A deliberately stopped agent is not a fault — never alert on it.
    if (result.state === 'stopped') { healthState.delete(agent.id); continue; }

    const prev = healthState.get(agent.id);
    if (prev === undefined) {
      healthState.set(agent.id, result.healthy);
      // Same trap as the uptime monitor: an agent broken from its first
      // observation never transitions, so seeding quietly would keep exactly
      // the failure we are trying to surface invisible.
      if (!result.healthy) {
        const msg = `Agent ${agent.name} is not healthy (${health})`;
        logEvent('agent.unhealthy', agent.id, msg);
        sendNotification(db, `AgentHotel: ${msg}`).catch(() => {});
      }
    } else if (prev !== result.healthy) {
      healthState.set(agent.id, result.healthy);
      const msg = result.healthy
        ? `Agent ${agent.name} is healthy again`
        : `Agent ${agent.name} is not healthy (${health})`;
      logEvent(result.healthy ? 'agent.healthy' : 'agent.unhealthy', agent.id, msg);
      sendNotification(db, `AgentHotel: ${msg}`).catch(() => {});
    }
  }
}

// 7 days of history, and agent.down/agent.up events when a guest changes
// state — after three failed probes in a row, not one, and reported together
// when several change at once (lib/uptimeAlerts.js).
const uptimeAlerts = require('./lib/uptimeAlerts');
const uptimeState = new Map();

// Probes one guest and records the result. Returns the event its state change
// calls for ({ name, event, statusCode }), or null.
async function checkAgentUptime(fetch, agent) {
  // Paused by a backup for the minutes its volumes take to copy: not probed,
  // not recorded, and its streak starts again once it is thawed.
  if (pausedForBackup.has(agent.id)) {
    const prev = uptimeState.get(agent.id);
    if (prev) uptimeState.set(agent.id, { ...prev, fails: 0 });
    return null;
  }

  const started = Date.now();
  let ok = 0;
  let statusCode = null;
  try {
    const res = await fetch(`https://${agent.domain}`, { timeout: 10000, redirect: 'manual' });
    statusCode = res.status;
    ok = res.status < 500 ? 1 : 0;
  } catch (err) {
    // Network failure / timeout — unreachable.
  }
  const latency = Date.now() - started;

  try {
    db.prepare('INSERT INTO uptime_checks (agent_id, ok, status_code, latency_ms) VALUES (?, ?, ?, ?)')
      .run(agent.id, ok, statusCode, latency);
  } catch (err) {
    console.error(`[Uptime] Failed to record check for ${agent.name}:`, err.message);
  }

  // A guest waiting for its deploy is about to be replaced; a failure now is
  // the deploy, not the guest. Its streak starts again after, from the state
  // it had (so a deploy that never comes up reads "down", not "never up").
  if (deployQueue.has(agent.id)) {
    const prev = uptimeState.get(agent.id);
    if (prev) uptimeState.set(agent.id, { ...prev, fails: 0 });
    return null;
  }

  // A guest that is broken from birth still gets reported ('never-up'): an
  // openclaw agent OOM-killed at boot once answered 502 to every check for an
  // hour, with no state change, no event, and the dashboard showing the
  // status written at deploy time.
  const { state, event } = uptimeAlerts.observe(uptimeState.get(agent.id), ok === 1);
  uptimeState.set(agent.id, state);
  return event ? { id: agent.id, name: agent.name, event, statusCode } : null;
}

// Replies that failed at the model, per agent (lib/modelErrors.js): the
// agent is up and answers its health probe, but cannot think. Read from the
// agent's own log every five minutes, for runtimes that say where it is.
const modelErrors = require('./lib/modelErrors');
const modelErrorState = new Map(); // agent id -> { errors, seenUpTo, alertedAt: { kind: ms } }
const MODEL_ALERT_EVERY_MS = 60 * 60 * 1000;

async function collectModelErrors() {
  const agents = db.prepare("SELECT id, name, runtime, status FROM agents WHERE status = 'running'").all();
  for (const agent of agents) {
    const plugin = runtimes[agent.runtime];
    if (!plugin || !plugin.modelErrorsCommand || pausedForBackup.has(agent.id)) continue;
    let errors;
    try {
      const r = await execInAgent(docker, agent.id, plugin.modelErrorsCommand, {
        timeoutMs: 15000, container: containerNameFor(runtimes, agent)
      });
      errors = modelErrors.parseHermesLog(r.output);
    } catch (_) {
      continue; // not running after all, or mid-restart: next round
    }
    const newest = errors.length ? errors[errors.length - 1].at : 0;
    const prev = modelErrorState.get(agent.id);
    // The first look after the panel starts learns the past without alerting
    // on it; from then on only failures after what was seen are news.
    if (!prev) {
      modelErrorState.set(agent.id, { errors, seenUpTo: newest, alertedAt: {} });
      continue;
    }
    const fresh = errors.filter(e => e.at > prev.seenUpTo);
    const state = { errors, seenUpTo: Math.max(prev.seenUpTo, newest), alertedAt: prev.alertedAt };
    modelErrorState.set(agent.id, state);
    if (!fresh.length) continue;
    // A key that stays broken fails every reply; once an hour per kind is
    // enough to know, and the card shows the count in between.
    const kind = fresh[fresh.length - 1].kind;
    if (Date.now() - (state.alertedAt[kind] || 0) < MODEL_ALERT_EVERY_MS) continue;
    state.alertedAt[kind] = Date.now();
    const msg = modelErrors.notification(agent.name, fresh);
    logEvent('agent.model_error', agent.id, msg);
    sendNotification(db, `AgentHotel: ${msg}`).catch(() => {});
  }
}

// Strain a guest cannot report itself: threads against its cap
// (lib/pidsUsage.js) and scheduled jobs that keep failing (lib/cronHealth.js).
// Read every five minutes like the model errors; the sidebar says which guest
// and why, and the phone hears once per new problem.
const pidsUsage = require('./lib/pidsUsage');
const cronHealth = require('./lib/cronHealth');
const pidsState = new Map(); // agent id -> { usage, alerted: 'near'|'cap'|null }
const cronState = new Map(); // agent id -> { summary, alerted: Set of job keys }

function readHostPids(script) {
  return new Promise((resolve) => {
    execFile('nsenter', [...HOST_NS_ARGS, '/bin/sh', '-c', script], { timeout: 15000, maxBuffer: 256 * 1024 },
      (err, stdout) => resolve(err && !stdout ? '' : String(stdout || '')));
  });
}

async function collectPidsUsage(agents) {
  if (!hostExecAvailable()) return;
  const byPid = new Map();
  for (const agent of agents) {
    const info = await docker.getContainer(containerNameFor(runtimes, agent)).inspect().catch(() => null);
    if (info?.State?.Running && info.State.Pid) byPid.set(info.State.Pid, agent);
  }
  const script = pidsUsage.usageScript([...byPid.keys()]);
  if (!script) return;
  const usage = pidsUsage.parseUsage(await readHostPids(script));
  for (const [pid, agent] of byPid) {
    const u = usage.get(pid);
    if (!u) continue;
    const prev = pidsState.get(agent.id);
    const verdict = pidsUsage.assess(u)?.kind || null;
    // Once per step up (near, then cap); quiet again once it is fine, so the
    // next crossing is news. The first look after a panel start only learns.
    const alerted = prev ? prev.alerted : verdict;
    pidsState.set(agent.id, { usage: u, alerted: verdict ? alerted : null });
    if (!prev || !verdict || verdict === alerted || (alerted === 'cap' && verdict === 'near')) continue;
    pidsState.get(agent.id).alerted = verdict;
    const msg = pidsUsage.notification(agent.name, u);
    logEvent('agent.warning', agent.id, msg);
    sendNotification(db, `AgentHotel: ${msg}`).catch(() => {});
  }
}

async function collectCronHealth(agents) {
  for (const agent of agents) {
    const plugin = runtimes[agent.runtime];
    if (!plugin || !plugin.cronJobsCommand) continue;
    let fail;
    try {
      const r = await execInAgent(docker, agent.id, plugin.cronJobsCommand, {
        timeoutMs: 15000, container: containerNameFor(runtimes, agent)
      });
      if (r.exitCode !== 0) continue;
      fail = cronHealth.failing(cronHealth.parseJobs(r.output));
    } catch (_) {
      continue; // not running after all, or mid-restart: next round
    }
    const prev = cronState.get(agent.id);
    const keys = new Set(fail.map(j => j.key));
    // A job is news once per failing spell: alerted keys that recovered drop
    // out, so failing again later alerts again.
    const alerted = new Set([...(prev ? prev.alerted : keys)].filter(k => keys.has(k)));
    cronState.set(agent.id, { summary: cronHealth.summarize(fail), alerted });
    if (!prev) continue; // the first look after a panel start only learns
    const fresh = fail.filter(j => !alerted.has(j.key));
    if (!fresh.length) continue;
    fresh.forEach(j => alerted.add(j.key));
    const msg = cronHealth.notification(agent.name, fresh);
    logEvent('agent.warning', agent.id, msg);
    sendNotification(db, `AgentHotel: ${msg}`).catch(() => {});
  }
}

async function collectGuestStrain() {
  const agents = db.prepare("SELECT id, name, runtime, status FROM agents WHERE status = 'running'").all()
    .filter(a => !pausedForBackup.has(a.id));
  await collectPidsUsage(agents).catch(err => console.error('[Strain] Threads:', err.message));
  await collectCronHealth(agents).catch(err => console.error('[Strain] Cron:', err.message));
  // A removed guest must not linger in the maps.
  const ids = new Set(db.prepare('SELECT id FROM agents').all().map(a => a.id));
  for (const m of [pidsState, cronState]) for (const id of m.keys()) if (!ids.has(id)) m.delete(id);
}

async function runUptimeChecks() {
  const fetch = require('node-fetch');
  const agents = db.prepare(
    "SELECT id, name, domain FROM agents WHERE domain IS NOT NULL AND domain != '' AND status = 'running'"
  ).all();

  // Parallel with a concurrency cap: sequential probing with 10s timeouts
  // can't finish a 60s sweep once the fleet grows.
  const CONCURRENCY = 10;
  const events = [];
  for (let i = 0; i < agents.length; i += CONCURRENCY) {
    const results = await Promise.all(agents.slice(i, i + CONCURRENCY).map(agent => checkAgentUptime(fetch, agent)));
    events.push(...results.filter(Boolean));
  }

  // Every guest's change is in the event log; the operator's phone gets one
  // message when several changed at once.
  for (const e of events) logEvent(e.event === 'up' ? 'agent.up' : 'agent.down', e.id, uptimeAlerts.eventMessage(e));
  for (const msg of uptimeAlerts.notifications(events)) sendNotification(db, `AgentHotel: ${msg}`).catch(() => {});

  // Prune history older than 7 days.
  db.prepare("DELETE FROM uptime_checks WHERE checked_at < datetime('now', '-7 days')").run();
}

// Resource alerting: every 5 min, notify once when host disk or memory usage
// crosses its threshold, and once when it recovers (5-point hysteresis).
// Thresholds come from settings with sane defaults.
const resourceAlertState = { disk: false, mem: false };
// Latest reading per resource, for the sidebar: { pct, threshold, over }.
const resourceLevels = {};

app.get('/api/system/alerts', requireAuth, (req, res) => {
  res.json({ disk: resourceLevels.disk || null, mem: resourceLevels.mem || null });
});

// Disk and memory past their thresholds. This used to return at once when no
// notification channel was configured — so a host could reach 96% disk with
// not even a line in the event log (found 2026-10-03). The check always runs
// and always logs; only sending a message needs a channel. The state is also
// what the sidebar reads, so the warning is visible where people look.
async function runResourceChecks() {
  const getThreshold = (key, fallback) => {
    const n = parseInt(db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value);
    return Number.isFinite(n) ? n : fallback;
  };
  const diskThreshold = getThreshold('notify_disk_threshold', 85);
  const memThreshold = getThreshold('notify_mem_threshold', 90);

  // Same sources as /api/system/stats (host /proc via pid: host).
  const memData = fs.readFileSync('/proc/meminfo', 'utf8');
  const getKB = key => parseInt(memData.match(new RegExp(key + ':\\s+(\\d+)'))?.[1] || 0) * 1024;
  const memTotal = getKB('MemTotal');
  const memPct = memTotal > 0 ? Math.round(((memTotal - getKB('MemAvailable')) / memTotal) * 100) : 0;

  let diskPct = 0;
  try {
    const dfLine = execSync('df -B1 / 2>/dev/null | tail -1').toString().trim().split(/\s+/);
    const diskTotal = parseInt(dfLine[1]) || 1;
    diskPct = Math.round((parseInt(dfLine[2]) || 0) / diskTotal * 100);
  } catch {}

  for (const [key, pct, threshold, label] of [
    ['disk', diskPct, diskThreshold, 'Disk'],
    ['mem', memPct, memThreshold, 'Memory']
  ]) {
    resourceLevels[key] = { pct, threshold, over: pct >= threshold };
    if (pct >= threshold && !resourceAlertState[key]) {
      resourceAlertState[key] = true;
      const msg = `${label} usage at ${pct}% (threshold ${threshold}%)`;
      logEvent(`resource.${key}`, null, msg);
      if (anyChannelConfigured(db)) sendNotification(db, `AgentHotel WARNING: ${msg}`).catch(() => {});
    } else if (pct < threshold - 5 && resourceAlertState[key]) {
      resourceAlertState[key] = false;
      const msg = `${label} usage back to ${pct}%`;
      logEvent(`resource.${key}.recovered`, null, msg);
      if (anyChannelConfigured(db)) sendNotification(db, `AgentHotel OK: ${msg}`).catch(() => {});
    }
  }
}

const PORT = process.env.PORT || 8080;
// Where the panel answers.
//
// The backend sat on the Docker network every guest shares, listening on
// 0.0.0.0:8080: any guest could talk to the API of a process that is root on
// the host without going through Caddy at all (security sweep, 2026-09-30).
// With BACKEND_SOCKET set — docker-compose sets it — the server that carries
// the API and the terminals' WebSockets listens on a Unix socket in a volume
// only Caddy and the backend mount, and a second, plain one on loopback for
// whatever runs inside this container (the upgrade's readiness check, the
// stdio MCP bridge). Nothing listens on the network. Without the variable,
// as in development, it is the old single listener.
const BACKEND_SOCKET = process.env.BACKEND_SOCKET || '';
// Rows a restart left mid-deploy. Read before listen(), so no deploy this
// process starts can be among them.
const deploysAtStart = db.prepare('SELECT id, name, runtime, status, config FROM agents')
  .all().filter(r => deploys.isInFlight(r.status));

// A guest a backup paused stays paused if this process ended mid-copy (an
// upgrade, a crash, an OOM kill): nothing else would ever unpause it, and a
// paused guest answers nothing while its status still says running. At start
// every paused container that mounts a guest's volume is thawed.
async function thawPausedGuests() {
  for (const c of await docker.listContainers({ filters: { status: ['paused'] } })) {
    if (!(c.Mounts || []).some(m => String(m.Name || '').startsWith('agenthotel-'))) continue;
    const name = (c.Names?.[0] || c.Id).replace(/^\//, '');
    await docker.getContainer(c.Id).unpause()
      .then(() => { console.log(`[Backup] ${name} was left paused by an interrupted backup; unpaused`); logEvent('backup.recover', null, `${name} was left paused by an interrupted backup and has been unpaused`); })
      .catch(err => console.error(`[Backup] Could not unpause ${name}: ${err.message}`));
  }
}

async function recoverInterruptedDeploys() {
  if (!deploysAtStart.length) return;
  const decisions = await deploys.recoverInterrupted(deploysAtStart,
    row => docker.getContainer(containerNameFor(runtimes, row)).inspect().then(i => i.State));
  for (const d of decisions) {
    // Guarded on the status it was read with: a deploy started since then
    // owns the row now.
    const r = d.health
      ? db.prepare('UPDATE agents SET status = ?, health = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?').run(d.status, d.health, d.id, d.from)
      : db.prepare('UPDATE agents SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?').run(d.status, d.id, d.from);
    if (!r.changes) continue;
    console.warn(`[Deploy] ${d.message}`);
    logEvent('agent.error', d.id, d.message);
  }
  // A build cut off mid-RUN can leave its intermediate container behind.
  // Same filter as the daily cleanup — never a guest's container.
  try {
    const pruned = await docker.pruneContainers({ filters: { 'label!': ['agenthotel.agent=true'] } });
    const n = (pruned.ContainersDeleted || []).length;
    if (n) console.log(`[Deploy] Removed ${n} stopped container(s) left by interrupted builds (${Math.round((pruned.SpaceReclaimed || 0) / 1e6)} MB)`);
  } catch (err) {
    console.warn(`[Deploy] Could not clean up after interrupted builds: ${err.message}`);
  }
}

function listen(onReady) {
  if (!BACKEND_SOCKET) return app.listen(PORT, '0.0.0.0', onReady);
  fs.mkdirSync(path.dirname(BACKEND_SOCKET), { recursive: true });
  try { fs.unlinkSync(BACKEND_SOCKET); } catch (e) { /* none left from last run */ }
  require('http').createServer(app).listen(PORT, '127.0.0.1');
  return app.listen(BACKEND_SOCKET, () => {
    fs.chmodSync(BACKEND_SOCKET, 0o660);
    onReady();
  });
}

// The reception's own door (see the reception section above): the only thing
// this process answers on the network guests share.
function listenReception() {
  const server = require('http').createServer(reception.handle);
  // A port that is taken costs the guests their guide, not the panel its API.
  server.on('error', err => console.error(`[Reception] Not listening on ${RECEPTION_PORT}: ${err.message}`));
  server.listen(RECEPTION_PORT, '0.0.0.0', () => console.log(`[Reception] Guests reach the reception at ${RECEPTION_URL}`));
}

listen(async () => {
  console.log(BACKEND_SOCKET
    ? `AgentHotel backend listening on ${BACKEND_SOCKET} (and 127.0.0.1:${PORT} inside its container)`
    : `AgentHotel backend running on port ${PORT}`);
  listenReception();
  hostExecAvailable(); // probe + log host exec availability at startup
  if (!isSetup()) {
    const code = setupCode.ensure(db, SETUP_CODE_FILE);
    console.log(`[Setup] No admin yet. Setup code: ${code} — or run \`agenthotel setup-code\` on the server`);
  }
  // Before the first health sweep, which would call these "container not found".
  await recoverInterruptedDeploys().catch(err => console.error('[Deploy] Recovery failed:', err.message));
  await thawPausedGuests().catch(err => console.error('[Backup] Thaw sweep failed:', err.message));
  await realClientIp();
  await initPanelRoute();
  // After the panel's own route, so a half-configured Caddy never leaves the
  // panel unreachable — that is the one route you need to fix the rest.
  await reconcileAgentRoutes().catch(err => console.error('[Caddy] Route reconcile failed:', err.message));
  await ensureHttpsRedirect();
  setInterval(() => {
    runUptimeChecks().catch(err => console.error('[Uptime] Error:', err.message));
  }, 60 * 1000);
  // A minute after start, then every five (lib/modelErrors.js).
  const modelErrorsRound = () => collectModelErrors().catch(err => console.error('[Models] Error:', err.message));
  setTimeout(modelErrorsRound, 60 * 1000);
  setInterval(modelErrorsRound, 5 * 60 * 1000);
  // Threads and scheduled jobs (lib/pidsUsage.js, lib/cronHealth.js): the same
  // pace, offset so the two rounds do not exec into every guest at once.
  const strainRound = () => collectGuestStrain().catch(err => console.error('[Strain] Error:', err.message));
  setTimeout(() => { strainRound(); setInterval(strainRound, 5 * 60 * 1000); }, 150 * 1000);
  // Nightly backups (lib/backups.js): due once a day at the configured hour.
  setInterval(checkBackupSchedule, 10 * 60 * 1000);
  // Keys of deleted agents whose gateway did not answer when they left.
  setInterval(() => gatewayKeys.releaseGone(db).catch(() => {}), 60 * 60 * 1000);
  // Uploads a restart cut off carry on (lib/backups.js, the upload queue).
  setTimeout(() => drainUploads().catch(err => console.error('[Backup] Upload queue failed:', err.message)), 30 * 1000);
  setInterval(() => {
    runHealthChecks().catch(err => console.error('[Health] Error:', err.message));
    // Caddy holds its routes only in memory, so anything that restarts it —
    // an upgrade, an OOM, a rebooted host — silently drops every guest. The
    // failure is invisible to a status check: with no matching route Caddy
    // answers an empty 200, so every hostname looks healthy while serving
    // nothing. Checking each minute costs one request and closes that window.
    // The panel's own route first: the same restart drops it, and until the
    // backend itself restarted nobody could reach the panel to find out why.
    initPanelRoute({ quiet: true })
      // Before the routes: a guest NetBird just published under a free name
      // gets that name on its route in the same pass.
      .then(() => syncNetbirdPublish().catch(err => console.error('[NetBird] Publish sync failed:', err.message)))
      .then(() => reconcileAgentRoutes({ onlyMissing: true }))
      .then(n => { if (n) console.log(`[Caddy] Restored ${n} route(s) that had gone missing`); })
      .then(() => removeUnownedRoutes())
      .then(() => ensureHttpsRedirect())
      .catch(err => console.error('[Caddy] Reconcile failed:', err.message));
  }, 60 * 1000);
  runHealthChecks().catch(() => {}); // reconcile immediately, don't wait a minute
  console.log('[Health] Runtime health criteria enabled (60s interval)');
  console.log('[Uptime] Monitoring enabled (60s interval)');
  runResourceChecks().catch(err => console.error('[Resources] Error:', err.message));
  setInterval(() => {
    runResourceChecks().catch(err => console.error('[Resources] Error:', err.message));
  }, 5 * 60 * 1000);
});

// Agent routes live only in Caddy's running config — they are added at deploy
// time and never written to caddy.json. So a Caddy restart took every guest
// offline until each was redeployed by hand, with nothing in the panel to say
// why: the containers were healthy and the hostnames simply stopped resolving
// to them. Rebuilding the routes at startup makes a restart survivable.
async function reconcileAgentRoutes({ onlyMissing = false } = {}) {
  const agents = db.prepare("SELECT id, name, domain, port, runtime, config FROM agents WHERE domain IS NOT NULL AND domain != ''").all();

  // On the periodic pass, ask Caddy what it already has and touch nothing
  // else. Re-adding every route each minute would churn the config for no
  // reason and briefly drop traffic each time.
  // The panel's own route lives in Caddy's memory like any other, and losing
  // it is worse than losing a guest's: without the panel there is nowhere to
  // go and see what happened, or to press anything that would fix it.
  let panelHosts = [];
  try {
    const panelDomain = db.prepare("SELECT value FROM settings WHERE key = 'panel_domain'").get()?.value;
    if (panelDomain) panelHosts = [panelDomain];
  } catch (e) { /* settings unavailable: skip, the next pass retries */ }

  let present = null;
  if (onlyMissing) {
    try {
      const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
      const fetch = require('node-fetch');
      const res = await caddyFetch(`${caddyApiUrl}/config/apps/http/servers/srv0/routes`);
      if (!res.ok) return;
      const routes = await res.json();
      present = new Set((routes || []).flatMap(r => (r.match || []).flatMap(m => m.host || [])));
    } catch (err) {
      return; // Caddy unreachable: nothing useful to do, and the next pass retries
    }
  }

  let restored = 0;
  for (const host of panelHosts) {
    if (present && present.has(host)) continue;
    try {
      await updatePanelCaddyRoute(null, host);
      restored++;
    } catch (err) {
      console.error(`[Caddy] Could not restore the panel route for ${host}: ${err.message}`);
    }
  }

  for (const agent of agents) {
    let config = {};
    try { config = JSON.parse(agent.config || '{}'); } catch (e) {}
    const plugin = runtimes[agent.runtime];
    const port = agent.port || plugin?.defaultPort;

    // A compose guest is proxied like any other, but to a container the stack
    // named, not to agenthotel-<id> — and to one that may have been recreated
    // since the route was written. Resolve it fresh, and make sure Caddy can
    // still reach it: a present route over a lost network membership is a 502
    // that no route check would catch.
    let container = `agenthotel-${agent.id}`;
    let targetPort = port;
    if (composeManaged(agent.runtime)) {
      if (typeof plugin?.routeTarget !== 'function') continue;
      let target = null;
      try { target = plugin.routeTarget(agent.id, config); } catch (err) { continue; }
      if (!target) continue;
      container = target.container;
      targetPort = target.port;
      try {
        if (await joinPanelNetwork(container)) {
          console.log(`[Caddy] Rejoined ${container} to the panel network`);
        }
      } catch (err) {
        console.error(`[Caddy] Could not rejoin ${container}: ${err.message}`);
      }
    }
    if (!targetPort) continue;

    const hosts = [agent.domain, ...agentAliases(config, agent.domain)];
    for (const host of hosts) {
      if (present && present.has(host)) continue;
      try {
        await addCaddyRoute(host, container, targetPort, routeLayoutOf(plugin, config, agent.domain, targetPort));
        restored++;
      } catch (err) {
        console.error(`[Caddy] Could not restore route for ${host}: ${err.message}`);
      }
    }
  }
  if (restored) console.log(`[Caddy] Reconciled ${restored} agent route(s)`);
  return restored;
}

async function initPanelRoute({ quiet = false } = {}) {
  try {
    const caddyApiUrl = process.env.CADDY_API_URL || 'http://caddy:2019';
    const fetch = require('node-fetch');
    
    const panelDomain = db.prepare('SELECT value FROM settings WHERE key = ?').get('panel_domain');
    
    // Check if panel-route already exists with correct domain
    const routesRes = await caddyFetch(`${caddyApiUrl}/config/apps/http/servers/srv0/routes`);
    if (routesRes.ok) {
      const routes = await routesRes.json();
      const panelRoute = routes.find(r => r['@id'] === 'panel-route');
      
      if (panelRoute) {
        const existingDomain = panelRoute.match?.[0]?.host?.[0];
        const expectedDomain = panelDomain?.value || null;
        // Aliases count too: an upgrade or a restart must not drop them.
        const sameHosts = JSON.stringify(panelRoute.match?.[0]?.host || []) === JSON.stringify(panelHostnames(expectedDomain));
        
        // A route from before the security headers is replaced like a changed
        // domain would be — otherwise an upgrade never delivers them.
        const json = JSON.stringify(panelRoute);
        const current = json.includes('frame-ancestors') && json.includes(BACKEND_DIAL);
        if (existingDomain === expectedDomain && sameHosts && current) {
          if (!quiet) console.log(`Panel route already exists for ${existingDomain || 'catch-all'}`);
          return;
        }
        
        // Domain changed, remove old route
        console.log(`Panel domain changed from ${existingDomain} to ${expectedDomain}, updating...`);
        try {
          await caddyFetch(`${caddyApiUrl}/id/panel-route`, { method: 'DELETE' });
        } catch (e) { /* ignore */ }
      }
    }
    
    if (panelDomain?.value) {
      await updatePanelCaddyRoute(null, panelDomain.value);
      console.log(`Panel route created for ${panelDomain.value}`);
    } else {
      await caddyFetch(`${caddyApiUrl}/config/apps/http/servers/srv0/routes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPanelRoute(null))
      });
      console.log('Panel catch-all route created (no domain configured)');
    }
  } catch (err) {
    console.error('Failed to init panel route:', err);
  }
}
