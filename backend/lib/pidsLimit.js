// How many processes and threads a guest container may hold (Docker's
// PidsLimit). The cap exists so a runaway agent can never fork-bomb the host,
// but every thread counts against it, not just processes: a busy Hermes that
// runs MCP servers, cron jobs and parallel builds reached 512 and then failed
// replies with "can't start new thread" (magnus and enzo, 2026-11-29/30).
//
// The per-guest PIDS_LIMIT in the agent config wins, then the host's
// DEFAULT_AGENT_PIDS, then 512. A value below MIN_PIDS is ignored rather than
// obeyed, since a guest capped that low cannot even boot its gateway.
const DEFAULT_PIDS = 512;
const MIN_PIDS = 64;

function parsePids(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= MIN_PIDS ? n : null;
}

function resolvePidsLimit(configValue, hostDefault) {
  return parsePids(configValue) || parsePids(hostDefault) || DEFAULT_PIDS;
}

module.exports = { resolvePidsLimit, parsePids, DEFAULT_PIDS, MIN_PIDS };
