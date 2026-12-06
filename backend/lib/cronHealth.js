// Scheduled jobs that keep failing inside a guest (2026-12-06).
//
// magnus had a "Morning briefing" job that was blocked before every one of its
// 25 runs from 2026-11-09 on: it needed a Google login nobody had set up, and
// Hermes blocks such a job silently ("blocked_config:silent"). The guest was
// healthy, answered every probe and every chat, and the only trace was one
// line a day in its log. The panel reads each Hermes guest's job list and says
// so instead.

const { redact } = require('./modelErrors');

// Failed runs in a row before a job counts. A run can fail once for a reason
// that passes — the nightly backup pauses the guest, and an hourly job then
// times out — so one or two are noise; three is a pattern.
const STREAK = 3;

// JSON lines, one per job, from the runtime's cronJobsCommand. Lines that are
// not JSON (a warning the CLI printed) are skipped.
function parseJobs(text) {
  const jobs = [];
  for (const line of String(text || '').split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      const j = JSON.parse(s);
      if (j && j.id) jobs.push(j);
    } catch (_) { /* half a line at the output cap */ }
  }
  return jobs;
}

// A status Hermes sets when a job cannot run until someone changes its setup
// ("blocked_config"): it never fixes itself, so the first one counts.
function isBlocked(status) {
  return /^blocked/.test(String(status || ''));
}

// The jobs that need the operator: on and scheduled (not paused, not one that
// has completed), not ok, and either failing STREAK times in a row by
// Hermes's own count or blocked.
function failing(jobs, streak = STREAK) {
  return (jobs || [])
    .filter(j => j.enabled !== false && j.state !== 'paused' && j.state !== 'completed')
    .filter(j => j.status && j.status !== 'ok')
    .filter(j => (Number(j.streak) || 0) >= streak || isBlocked(j.status))
    .map(j => ({
      key: `${j.profile || 'default'}/${j.id}`,
      id: j.id,
      profile: j.profile || 'default',
      name: String(j.name || j.id).slice(0, 80),
      status: j.status,
      streak: Number(j.streak) || 0,
      at: j.at ? Date.parse(j.at) || null : null,
      error: shortError(j.error)
    }))
    .sort((a, b) => (b.streak - a.streak) || String(a.name).localeCompare(String(b.name)));
}

// The useful part of Hermes's error: without its "[blocked_config:silent]"
// prefix and the advice it appends, redacted, and short.
function shortError(error) {
  const text = String(error || '')
    .replace(/^\[[a-z_]+(?::[a-z_]+)?\]\s*/i, '')
    .replace(/\.\s*Provide the missing prerequisites.*$/s, '')
    .trim();
  return redact(text).slice(0, 160);
}

// What the list endpoint carries: a count and the worst few.
function summarize(fail) {
  if (!fail || !fail.length) return { count: 0 };
  return { count: fail.length, jobs: fail.slice(0, 5) };
}

function runs(n) {
  return n === 1 ? '1 run' : `${n} runs`;
}

// One line for the sidebar.
function attentionText(summary) {
  if (!summary || !summary.count) return null;
  const j = summary.jobs[0];
  const how = isBlocked(j.status) ? 'is blocked' : `failed ${runs(j.streak)} in a row`;
  const what = `Scheduled job "${j.name}" ${how}${j.error ? `: ${j.error}` : ''}`;
  return summary.count === 1 ? what : `${what} (and ${summary.count - 1} more)`;
}

// The phone message for jobs that started failing since the last look.
function notification(name, fresh) {
  if (!fresh || !fresh.length) return null;
  const j = fresh[0];
  const how = isBlocked(j.status) ? 'is blocked' : `has failed ${runs(j.streak)} in a row`;
  const more = fresh.length > 1 ? ` (and ${fresh.length - 1} more)` : '';
  return `${name}: scheduled job "${j.name}" ${how}${j.error ? `: ${j.error}` : ''}${more}`;
}

module.exports = { parseJobs, failing, summarize, attentionText, notification, shortError, STREAK };
