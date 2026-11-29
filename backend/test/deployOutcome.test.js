// The redeploy toast when a proxy cuts the request off (frontend/src/lib/deployOutcome.js).
// On 2026-11-29 eight redeploys in a row all succeeded, while the browser showed
// "redeploy failed — Request failed (524)" for the later ones: Cloudflare gives
// up after 100 s, and the queue made the last ones wait four minutes.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pathToFileURL } = require('url');

const load = () => import(pathToFileURL(path.join(__dirname, '../../frontend/src/lib/deployOutcome.js')).href);

function cutOff(status) { const e = new Error(`Request failed (${status})`); e.status = status; return e; }

// A fake deployment log: each call returns the next state, the last one repeats.
function log(...states) {
  let i = 0;
  return async () => states[Math.min(i++, states.length - 1)];
}
const fast = { sleep: async () => {}, intervalMs: 0 };

test('a proxy timeout or a dropped connection counts as cut off; the panel refusing does not', async () => {
  const { wasCutOff } = await load();
  assert.equal(wasCutOff(cutOff(524)), true);
  assert.equal(wasCutOff(cutOff(502)), true);
  assert.equal(wasCutOff(new TypeError('Failed to fetch')), true);
  assert.equal(wasCutOff(cutOff(500)), false);
  assert.equal(wasCutOff(cutOff(409)), false);
  assert.equal(wasCutOff(new Error('Build failed, the agent was left running')), false);
});

test('a request that finishes reports success without reading the log again', async () => {
  const { runAndFollow } = await load();
  let reads = 0;
  const out = await runAndFollow(async () => {}, async () => { reads++; return []; }, fast);
  assert.deepEqual(out, { status: 'succeeded', error: null, followed: false });
  assert.equal(reads, 1);
});

test('a 524 over a deploy that went on to succeed reports success', async () => {
  const { runAndFollow } = await load();
  const before = [{ id: 517, status: 'succeeded' }];
  let cut = false;
  const out = await runAndFollow(
    async () => { throw cutOff(524); },
    log(before,
      [{ id: 518, status: 'queued' }, ...before],
      [{ id: 518, status: 'running' }, ...before],
      [{ id: 518, status: 'succeeded', error: null }, ...before]),
    { ...fast, onCutOff: () => { cut = true; } });
  assert.equal(cut, true);
  assert.deepEqual(out, { status: 'succeeded', error: null, id: 518, followed: true });
});

test('a 524 over a deploy that failed reports the panel\'s own error', async () => {
  const { runAndFollow } = await load();
  const out = await runAndFollow(
    async () => { throw cutOff(524); },
    log([], [{ id: 9, status: 'failed', error: 'Image build failed: no space left on device' }]),
    fast);
  assert.equal(out.status, 'failed');
  assert.equal(out.error, 'Image build failed: no space left on device');
});

test('a redeploy that joined one already running follows that one', async () => {
  const { runAndFollow } = await load();
  const out = await runAndFollow(
    async () => { throw cutOff(524); },
    log([{ id: 40, status: 'running' }, { id: 39, status: 'succeeded' }],
      [{ id: 40, status: 'succeeded' }, { id: 39, status: 'succeeded' }]),
    fast);
  assert.equal(out.status, 'succeeded');
  assert.equal(out.id, 40);
});

test('an older finished deploy is not taken for this one', async () => {
  const { settledOutcome, deployMark } = await load();
  const mark = deployMark([{ id: 12, status: 'failed', error: 'old' }]);
  assert.equal(settledOutcome([{ id: 12, status: 'failed', error: 'old' }], mark), null);
});

test('a request that never reached the panel ends as failed with the original message', async () => {
  const { runAndFollow } = await load();
  let t = 0;
  const out = await runAndFollow(
    async () => { throw new TypeError('Failed to fetch'); },
    log([{ id: 3, status: 'succeeded' }]),
    { ...fast, now: () => (t += 30000), appearMs: 60000 });
  assert.deepEqual(out, { status: 'failed', error: 'Failed to fetch', followed: true });
});

test('a deploy still running at the timeout is reported as unknown, not failed', async () => {
  const { runAndFollow } = await load();
  let t = 0;
  const out = await runAndFollow(
    async () => { throw cutOff(524); },
    log([], [{ id: 1, status: 'running' }]),
    { ...fast, now: () => (t += 60000), timeoutMs: 5 * 60000 });
  assert.equal(out.status, 'unknown');
});

test('when the log cannot be read first, a cut-off request stays a failure', async () => {
  const { runAndFollow } = await load();
  const out = await runAndFollow(async () => { throw cutOff(524); }, async () => { throw new Error('offline'); }, fast);
  assert.deepEqual(out, { status: 'failed', error: 'Request failed (524)', followed: false });
});
