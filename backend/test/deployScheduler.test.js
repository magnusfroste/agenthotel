const { test } = require('node:test');
const assert = require('node:assert');
const { createDeployScheduler, createLock } = require('../lib/deployScheduler');

// A deploy that runs until release() is called, recording when it started.
function gate(log, name) {
  let release;
  const finished = new Promise(r => { release = r; });
  const work = () => { log.push(`start ${name}`); return finished.then(() => log.push(`end ${name}`)); };
  return { work, release: () => release() };
}
const tick = () => new Promise(r => setImmediate(r));

test('light deploys of different agents run side by side, up to the limit', async () => {
  const s = createDeployScheduler({ limit: 3 });
  const log = [];
  const g = ['a', 'b', 'c', 'd'].map(n => gate(log, n));
  const done = g.map((x, i) => s.enqueue(x.work, { key: 'abcd'[i], heavy: false }).done);
  await tick();
  assert.deepStrictEqual(log, ['start a', 'start b', 'start c']);
  g[1].release(); await done[1]; await tick();
  assert.ok(log.includes('start d'));
  g.forEach(x => x.release()); await Promise.all(done);
});

test('a heavy deploy waits for everything ahead and runs alone', async () => {
  const s = createDeployScheduler({ limit: 3 });
  const log = [];
  const a = gate(log, 'a'), build = gate(log, 'build'), c = gate(log, 'c');
  const da = s.enqueue(a.work, { key: 'a', heavy: false }).done;
  const db = s.enqueue(build.work, { key: 'b', heavy: true }).done;
  const dc = s.enqueue(c.work, { key: 'c', heavy: false }).done;
  await tick();
  // c is light but queued behind the build: it does not overtake it.
  assert.deepStrictEqual(log, ['start a']);
  a.release(); await da; await tick();
  assert.deepStrictEqual(log.slice(-1), ['start build']);
  build.release(); await db; await tick();
  assert.deepStrictEqual(log.slice(-1), ['start c']);
  c.release(); await dc;
});

test('two deploys of one agent never overlap, and do not hold up other agents', async () => {
  const s = createDeployScheduler({ limit: 3 });
  const log = [];
  const a1 = gate(log, 'a1'), a2 = gate(log, 'a2'), b = gate(log, 'b');
  const d1 = s.enqueue(a1.work, { key: 'a', heavy: false }).done;
  const d2 = s.enqueue(a2.work, { key: 'a', heavy: false }).done;
  const d3 = s.enqueue(b.work, { key: 'b', heavy: false }).done;
  await tick();
  assert.deepStrictEqual(log, ['start a1', 'start b']);
  a1.release(); await d1; await tick();
  assert.ok(log.includes('start a2'));
  a2.release(); b.release(); await Promise.all([d2, d3]);
});

test('limit 1 is the old single file', async () => {
  const s = createDeployScheduler({ limit: 1 });
  const log = [];
  const a = gate(log, 'a'), b = gate(log, 'b');
  const da = s.enqueue(a.work, { key: 'a', heavy: false }).done;
  const db = s.enqueue(b.work, { key: 'b', heavy: false }).done;
  await tick();
  assert.deepStrictEqual(log, ['start a']);
  a.release(); b.release(); await Promise.all([da, db]);
});

test('a failed deploy rejects its own promise and lets the queue go on', async () => {
  const s = createDeployScheduler({ limit: 2 });
  const failed = s.enqueue(() => Promise.reject(new Error('boom')), { key: 'a', heavy: true }).done;
  const next = s.enqueue(() => 'ok', { key: 'b', heavy: false }).done;
  await assert.rejects(failed, /boom/);
  assert.strictEqual(await next, 'ok');
});

test('entries hold each agent\'s place until its deploy is over, for the health sweep', async () => {
  const s = createDeployScheduler({ limit: 3 });
  const log = [];
  const a = gate(log, 'a');
  const { entry, done } = s.enqueue(a.work, { key: 'a', heavy: false });
  await tick();
  assert.strictEqual(s.entries.get('a'), entry);
  assert.ok(entry.startedAt);
  a.release(); await done; await tick();
  assert.strictEqual(s.entries.has('a'), false);
});

test('the lock runs calls one at a time, in order', async () => {
  const lock = createLock();
  const log = [];
  let inside = 0;
  const call = n => lock(async () => {
    inside++; assert.strictEqual(inside, 1);
    await tick(); log.push(n); inside--;
  });
  await Promise.all([call(1), call(2), call(3)]);
  assert.deepStrictEqual(log, [1, 2, 3]);
});
