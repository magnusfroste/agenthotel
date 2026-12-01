const test = require('node:test');
const assert = require('node:assert');
const { resolvePidsLimit, parsePids, DEFAULT_PIDS, MIN_PIDS } = require('../lib/pidsLimit');
const { appendUnknownEnv } = require('../lib/envPassthrough');

test('no setting anywhere gives the old fixed 512', () => {
  assert.strictEqual(resolvePidsLimit(undefined, undefined), 512);
  assert.strictEqual(DEFAULT_PIDS, 512);
});

test('the per-guest value wins over the host default', () => {
  assert.strictEqual(resolvePidsLimit('1024', '768'), 1024);
  assert.strictEqual(resolvePidsLimit(2048, undefined), 2048);
});

test('the host default applies when the guest has none', () => {
  assert.strictEqual(resolvePidsLimit(undefined, '768'), 768);
  assert.strictEqual(resolvePidsLimit('', '768'), 768);
});

test('junk or a value too low to boot is ignored, not obeyed', () => {
  assert.strictEqual(resolvePidsLimit('lots', undefined), 512);
  assert.strictEqual(resolvePidsLimit('10', '768'), 768);
  assert.strictEqual(resolvePidsLimit('0', '-1'), 512);
  assert.strictEqual(parsePids(MIN_PIDS - 1), null);
  assert.strictEqual(parsePids(MIN_PIDS), MIN_PIDS);
});

test('PIDS_LIMIT is a panel setting, never passed to the guest as env', () => {
  const env = appendUnknownEnv([], { PIDS_LIMIT: '1024', SOME_VAR: 'x' }, []);
  assert.deepStrictEqual(env, ['SOME_VAR=x']);
});
