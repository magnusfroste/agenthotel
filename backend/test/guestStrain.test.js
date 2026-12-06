const test = require('node:test');
const assert = require('node:assert');
const pidsUsage = require('../lib/pidsUsage');
const cronHealth = require('../lib/cronHealth');
const { assess } = require('../lib/attention');

// --- threads (lib/pidsUsage.js) ---

test('the host script reads each pid\'s own cgroup, and skips nonsense pids', () => {
  const s = pidsUsage.usageScript([76190, 0, -1, 'x', 1539262]);
  assert.match(s, /^for p in 76190 1539262; do /);
  assert.match(s, /\/proc\/\$p\/cgroup/);
  assert.match(s, /pids\.peak/);
  assert.strictEqual(pidsUsage.usageScript([]), null);
  assert.strictEqual(pidsUsage.usageScript([0]), null);
});

test('usage lines parse; no cap and no peak are null; junk is skipped', () => {
  const m = pidsUsage.parseUsage('76190 121 527 1024\n709592 113 - max\nnsenter: oops\n\n');
  assert.deepStrictEqual(m.get(76190), { current: 121, peak: 527, max: 1024 });
  assert.deepStrictEqual(m.get(709592), { current: 113, peak: null, max: null });
  assert.strictEqual(m.size, 2);
});

test('magnus after the raise (527 of 1024) is fine; the old cap would have been hit', () => {
  assert.strictEqual(pidsUsage.assess({ current: 121, peak: 527, max: 1024 }), null);
  assert.strictEqual(pidsUsage.assess({ current: 121, peak: 512, max: 512 }).kind, 'cap');
});

test('near the cap is from 80 % of it, by the peak or the current count', () => {
  assert.strictEqual(pidsUsage.assess({ current: 50, peak: 409, max: 512 }), null);
  assert.strictEqual(pidsUsage.assess({ current: 50, peak: 410, max: 512 }).kind, 'near');
  assert.strictEqual(pidsUsage.assess({ current: 420, peak: null, max: 512 }).kind, 'near');
  assert.match(pidsUsage.assess({ current: 50, peak: 410, max: 512 }).text, /410 of 512/);
});

test('no cap, or no usage, is nothing to say', () => {
  assert.strictEqual(pidsUsage.assess({ current: 5000, peak: 5000, max: null }), null);
  assert.strictEqual(pidsUsage.assess(null), null);
  assert.strictEqual(pidsUsage.notification('magnus', { current: 1, peak: 1, max: 512 }), null);
});

test('the phone message names the guest, the cap and the count now', () => {
  const msg = pidsUsage.notification('enzo', { current: 300, peak: 512, max: 512 });
  assert.match(msg, /^enzo: Hit its thread cap \(512\)/);
  assert.match(msg, /Now 300 threads\.$/);
});

// --- scheduled jobs (lib/cronHealth.js) ---

const job = (over) => ({
  profile: 'default', id: 'efc66e35c80f', name: 'Morning briefing', enabled: true, state: 'scheduled',
  status: 'ok', streak: 0, at: '2026-12-04T08:00:39.892340+01:00', error: '', ...over
});

const BLOCKED_ERROR = "[blocked_config:silent] attached skill 'google-workspace' is not ready: missing credential file google_token.json, credential file google_client_secret.json. Provide the missing prerequisites or detach the skill from this job.";

test('job lines parse, and a CLI warning or half a line does not break it', () => {
  const text = '⚠ install out of sync\n' + JSON.stringify(job()) + '\n{"id": "half';
  const jobs = cronHealth.parseJobs(text);
  assert.strictEqual(jobs.length, 1);
  assert.strictEqual(jobs[0].name, 'Morning briefing');
});

test('the Morning briefing that was blocked 25 days counts at once, with the reason short', () => {
  const fail = cronHealth.failing([job({ status: 'blocked_config', streak: 25, error: BLOCKED_ERROR })]);
  assert.strictEqual(fail.length, 1);
  assert.strictEqual(fail[0].key, 'default/efc66e35c80f');
  assert.strictEqual(fail[0].error, "attached skill 'google-workspace' is not ready: missing credential file google_token.json, credential file google_client_secret.json");
  // Blocked is never noise: the first run counts.
  assert.strictEqual(cronHealth.failing([job({ status: 'blocked_config', streak: 1 })]).length, 1);
});

test('a failure or two passes (the backup pause); three in a row counts', () => {
  assert.strictEqual(cronHealth.failing([job({ status: 'error', streak: 2 })]).length, 0);
  assert.strictEqual(cronHealth.failing([job({ status: 'error', streak: 3 })]).length, 1);
});

test('ok, paused, switched off and finished jobs are left alone', () => {
  assert.strictEqual(cronHealth.failing([
    job(),
    job({ status: 'error', streak: 9, state: 'paused' }),
    job({ status: 'error', streak: 9, enabled: false }),
    job({ status: 'error', streak: 9, state: 'completed' }),
    job({ status: null, streak: 0 })
  ]).length, 0);
});

test('the worst job first, and profiles keep jobs with the same id apart', () => {
  const fail = cronHealth.failing([
    job({ id: 'a', name: 'Hourly', status: 'error', streak: 4 }),
    job({ id: 'a', profile: 'flowwink', name: 'Daily', status: 'error', streak: 7 })
  ]);
  assert.deepStrictEqual(fail.map(j => j.key), ['flowwink/a', 'default/a']);
});

test('keys in an error are redacted before they reach the sidebar or a phone', () => {
  const fail = cronHealth.failing([job({ status: 'error', streak: 3, error: 'HTTP 401 for Bearer abc.def-ghi with sk-1234567890abcdef' })]);
  assert.doesNotMatch(fail[0].error, /abc\.def|1234567890abcdef/);
});

test('the sidebar line and the phone message say which job and why', () => {
  const fail = cronHealth.failing([
    job({ status: 'blocked_config', streak: 25, error: BLOCKED_ERROR }),
    job({ id: 'b', name: 'LiteIT', status: 'error', streak: 3, error: 'timed out' })
  ]);
  const summary = cronHealth.summarize(fail);
  assert.strictEqual(summary.count, 2);
  assert.match(cronHealth.attentionText(summary), /^Scheduled job "Morning briefing" is blocked: attached skill 'google-workspace'/);
  assert.match(cronHealth.attentionText(summary), /\(and 1 more\)$/);
  assert.strictEqual(cronHealth.attentionText({ count: 0 }), null);
  assert.strictEqual(
    cronHealth.notification('magnus', [fail[1]]),
    'magnus: scheduled job "LiteIT" has failed 3 runs in a row: timed out'
  );
});

// --- the sidebar (lib/attention.js) ---

const running = { name: 'magnus', status: 'running', health: 'healthy' };

test('a guest at its thread cap is listed before failed replies; near it, after them', () => {
  const cap = { current: 300, peak: 512, max: 512 };
  const near = { current: 300, peak: 450, max: 512 };
  const me = { count: 2, last: { at: 1, advice: 'the model gateway did not answer' } };
  assert.match(assess(running, { pids: cap, modelErrors: me }).text, /Hit its thread cap/);
  assert.match(assess(running, { pids: near, modelErrors: me }).text, /failed at the model/);
  assert.match(assess(running, { pids: near }).text, /Near its thread cap/);
  assert.strictEqual(assess(running, { pids: near }).level, 'warning');
});

test('failing scheduled jobs list a guest that is otherwise healthy', () => {
  const fail = cronHealth.failing([job({ status: 'blocked_config', streak: 25, error: BLOCKED_ERROR })]);
  const a = assess(running, { cron: cronHealth.summarize(fail) });
  assert.strictEqual(a.level, 'warning');
  assert.match(a.text, /Morning briefing/);
  assert.strictEqual(a.since, Date.parse('2026-12-04T08:00:39.892340+01:00'));
  assert.strictEqual(assess(running, { cron: { count: 0 }, pids: { current: 50, peak: 121, max: 1024 } }), null);
});

test('a stopped or broken guest still says that first', () => {
  const fail = cronHealth.failing([job({ status: 'blocked_config', streak: 1 })]);
  const a = assess({ ...running, status: 'unhealthy', health: 'unhealthy: probe' }, { cron: cronHealth.summarize(fail), pids: { current: 512, peak: 512, max: 512 } });
  assert.strictEqual(a.level, 'critical');
});
