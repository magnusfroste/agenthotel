// The deploy queue: which deploy runs when.
//
// Deploys used to run strictly one at a time, because concurrent image builds
// can saturate the host and take the panel down with it. But most redeploys
// build nothing: once one Hermes guest has rebuilt the shared image, the next
// ten only recreate their containers, and each still waited its turn behind
// the others (Magnus redeploying the fleet to Hermes v1.0.2, 2026-12-12).
//
// So a deploy is either heavy or light:
// - heavy (it may build or pull an image, or it is a compose stack that may
//   build its own) runs alone: it waits for everything ahead to finish, and
//   nothing starts beside it;
// - light (the image is there already) runs beside up to `limit - 1` other
//   light deploys.
// Two deploys of one agent never run at once, whatever their weight: a build
// that ran beside a redeploy of the same agent lost track of an image.
//
// Order is kept: nothing starts ahead of a heavy deploy that is waiting, so a
// stream of light ones cannot starve a build. A light deploy waiting only for
// an earlier deploy of its own agent does not hold up other agents.
//
// `entries` (agent id → { seq, startedAt, heavy }) is the map the health sweep
// reads to tell a deploy waiting its turn from one that is stuck
// (lib/deploysInFlight.js queueSlot).

const DEFAULT_LIMIT = 3;

function createDeployScheduler({ limit = DEFAULT_LIMIT } = {}) {
  const entries = new Map();
  const waiting = []; // jobs not started, in order
  const running = new Set();
  let seq = 0;

  function canStart(job, blockedAgents) {
    if (job.key && blockedAgents.has(job.key)) return false;
    if ([...running].some(r => r.heavy)) return false;
    if (job.heavy) return running.size === 0;
    return running.size < limit;
  }

  function pump() {
    // Agents with a deploy running or waiting ahead in the line: a later
    // deploy of the same agent must not overtake it.
    const blockedAgents = new Set([...running].map(r => r.key).filter(Boolean));
    for (let i = 0; i < waiting.length; i++) {
      const job = waiting[i];
      if (canStart(job, blockedAgents)) {
        waiting.splice(i, 1);
        i--;
        start(job);
        if (job.key) blockedAgents.add(job.key);
        continue;
      }
      // A heavy deploy that cannot start yet is a barrier: nothing behind it
      // goes first.
      if (job.heavy) break;
      if (job.key) blockedAgents.add(job.key);
    }
  }

  function start(job) {
    running.add(job);
    job.entry.startedAt = Date.now();
    let p;
    try { p = Promise.resolve(job.work()); } catch (err) { p = Promise.reject(err); }
    p.then(job.resolve, job.reject).finally(() => {
      running.delete(job);
      if (job.key && entries.get(job.key) === job.entry) entries.delete(job.key);
      if (job.onLeave) { try { job.onLeave(); } catch (_) {} }
      pump();
    });
  }

  // work: () => Promise. key: the agent id, or null for a deploy of no agent.
  // Returns { entry, done }; done settles as work does.
  function enqueue(work, { key = null, heavy = true, onLeave = null } = {}) {
    const entry = { seq: ++seq, startedAt: null, heavy: Boolean(heavy) };
    if (key) entries.set(key, entry);
    let resolve, reject;
    const done = new Promise((res, rej) => { resolve = res; reject = rej; });
    waiting.push({ work, key, heavy: entry.heavy, entry, resolve, reject, onLeave });
    pump();
    return { entry, done };
  }

  // How many deploys are ahead of a new one right now (running or waiting).
  function size() { return running.size + waiting.length; }

  return { enqueue, entries, size, limit };
}

// A small lock: calls run one at a time, in order. For changes that read and
// then write shared state (Caddy's route list), which concurrent deploys must
// not interleave.
function createLock() {
  let tail = Promise.resolve();
  return function withLock(fn) {
    const run = tail.then(() => fn());
    tail = run.catch(() => {});
    return run;
  };
}

module.exports = { createDeployScheduler, createLock, DEFAULT_LIMIT };
