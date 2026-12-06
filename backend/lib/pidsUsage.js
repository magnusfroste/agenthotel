// How close each guest is to its thread/process cap (2026-12-06).
//
// magnus and enzo ran into the old fixed cap of 512 on 2026-11-29/30: every
// thread counts, a busy Hermes with MCP servers, cron jobs and parallel builds
// has hundreds, and at the cap a reply dies with "can't start new thread".
// Nothing in the panel showed it; it was found by reading pids.peak by hand.
// PIDS_LIMIT (lib/pidsLimit.js) made the cap raisable; this makes it visible
// before it bites.
//
// The numbers are the container's own cgroup files. The panel runs in a cgroup
// namespace of its own and cannot see them, so they are read on the host
// (nsenter), all guests in one short script: one process per round, and
// nothing run inside the guests.

// Share of the cap at which the operator hears about it.
const NEAR = 0.8;

// A host shell script that prints "pid current peak max" for each container
// main process. The cgroup path comes from /proc/<pid>/cgroup (cgroup v2:
// "0::/system.slice/docker-<id>.scope"), so it works whatever the cgroup
// driver names the directory. pids.peak needs a recent kernel; "-" without.
function usageScript(pids) {
  const list = (pids || []).filter(p => Number.isInteger(p) && p > 0);
  if (!list.length) return null;
  return `for p in ${list.join(' ')}; do `
    + `c=$(sed -n 's/^0:://p' /proc/$p/cgroup 2>/dev/null); d=/sys/fs/cgroup$c; `
    + `[ -n "$c" ] && [ -r "$d/pids.current" ] && `
    + `echo "$p $(cat "$d/pids.current") $(cat "$d/pids.peak" 2>/dev/null || echo -) $(cat "$d/pids.max")"; `
    + 'done';
}

function num(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && String(n) === String(v).trim() ? n : null;
}

// The script's output to Map(pid -> { current, peak, max }). A cap of "max"
// (none) is null, and so is a peak the kernel does not keep.
function parseUsage(text) {
  const out = new Map();
  for (const line of String(text || '').split('\n')) {
    const [pid, current, peak, max] = line.trim().split(/\s+/);
    const p = num(pid);
    const c = num(current);
    if (p === null || c === null) continue;
    out.set(p, { current: c, peak: num(peak), max: num(max) });
  }
  return out;
}

// null (fine, or no cap to measure against) or { kind, text }:
//   cap   it has used every thread it may: replies have failed or will
//   near  its highest use since it started is at NEAR of the cap or more
// The peak is since the container started, so a guest that hit the cap once
// stays listed until its cap is raised (live, POST /api/agents/:id/resources)
// or it is restarted: that is the point — one busy hour is the warning.
function assess(usage) {
  if (!usage || !usage.max) return null;
  const top = Math.max(usage.peak ?? 0, usage.current ?? 0);
  if (top >= usage.max) {
    return { kind: 'cap', text: `Hit its thread cap (${usage.max}): replies fail with "can't start new thread" — raise PIDS_LIMIT` };
  }
  if (top >= NEAR * usage.max) {
    return { kind: 'near', text: `Near its thread cap: ${top} of ${usage.max} at the peak — raise PIDS_LIMIT` };
  }
  return null;
}

// The phone message when a guest first crosses a line, or null.
function notification(name, usage) {
  const v = assess(usage);
  if (!v) return null;
  return `${name}: ${v.text}. Now ${usage.current} threads.`;
}

module.exports = { usageScript, parseUsage, assess, notification, NEAR };
