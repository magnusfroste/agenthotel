// A redeploy request stays open for as long as the deploy takes, and the panel
// is often reached through a proxy that gives up long before that: Cloudflare
// answers 524 after 100 seconds. Deploys also run one at a time, so the fifth
// guest redeployed in a row waits for the four before it. On 2026-11-29, eight
// Hermes redeploys in a row all succeeded, yet the later ones showed
// "redeploy failed — Request failed (524)": torbjorn's took 252 s from click to
// done, christer's 217 s. The panel kept going; only the browser's request was
// cut off.
//
// So when the request is cut off, the outcome is read where the panel records
// it, in the agent's deployment log (GET /api/agents/:id/deployments), instead
// of being guessed from a proxy's error page.

// What a proxy or the network answers when it drops a long request. A 500
// from the panel itself is a real failure and is not on this list.
const CUT_OFF_STATUSES = new Set([408, 502, 503, 504, 520, 522, 523, 524]);
const UNFINISHED = new Set(['queued', 'running']);

export function wasCutOff(err) {
  if (!err) return false;
  if (CUT_OFF_STATUSES.has(err.status)) return true;
  // fetch rejects with a TypeError when the connection itself fails
  // ("Failed to fetch", "Load failed", "NetworkError when attempting…").
  return err instanceof TypeError;
}

// Where the deployment log stood just before the request: the newest id, and
// the deploys still waiting or running (a redeploy identical to one already in
// flight joins it instead of adding a row).
export function deployMark(deployments = []) {
  let lastId = 0;
  const open = [];
  for (const d of deployments) {
    if (d.id > lastId) lastId = d.id;
    if (UNFINISHED.has(d.status)) open.push(d.id);
  }
  return { lastId, open };
}

// The outcome of the deploy started after `mark`, or null while it is still
// waiting or running, or has not appeared yet.
export function settledOutcome(deployments = [], mark) {
  const mine = deployments.filter(d => d.id > mark.lastId || mark.open.includes(d.id));
  if (!mine.length) return null;
  const newest = mine.reduce((a, b) => (b.id > a.id ? b : a));
  if (UNFINISHED.has(newest.status)) return null;
  return { status: newest.status, error: newest.error || null, id: newest.id };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Polls the deployment log until the deploy after `mark` has finished.
// 'not-started' means no deploy appeared at all, so the request most likely
// never reached the panel; 'unknown' means it was still running at the timeout.
export async function followDeploy(listDeployments, mark, {
  intervalMs = 5000, timeoutMs = 45 * 60 * 1000, appearMs = 60 * 1000,
  sleep = wait, now = () => Date.now()
} = {}) {
  const start = now();
  let seen = false;
  for (;;) {
    try {
      const list = await listDeployments();
      if (list.some(d => d.id > mark.lastId || mark.open.includes(d.id))) seen = true;
      const outcome = settledOutcome(list, mark);
      if (outcome) return outcome;
    } catch (_) {
      // The panel may be busy or the connection flaky; try again next round.
    }
    const elapsed = now() - start;
    if (!seen && elapsed > appearMs) return { status: 'not-started', error: null };
    if (elapsed > timeoutMs) return { status: 'unknown', error: null };
    await sleep(intervalMs);
  }
}

// Runs the request and, when a proxy cuts it off, follows the deploy in the
// log. Resolves to { status, error, followed }: status is 'succeeded',
// 'failed', 'interrupted' or 'unknown'.
export async function runAndFollow(start, listDeployments, { onCutOff, ...options } = {}) {
  let mark = null;
  try { mark = deployMark(await listDeployments()); } catch (_) { /* follow without a mark: not possible */ }
  try {
    await start();
    return { status: 'succeeded', error: null, followed: false };
  } catch (err) {
    if (!mark || !wasCutOff(err)) return { status: 'failed', error: err.message, followed: false };
    if (onCutOff) onCutOff(err);
    const outcome = await followDeploy(listDeployments, mark, options);
    if (outcome.status === 'not-started') return { status: 'failed', error: err.message, followed: true };
    return { ...outcome, followed: true };
  }
}
