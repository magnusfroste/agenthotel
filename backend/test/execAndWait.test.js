const { test } = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const { execAndWait } = require('../lib/agentExec');

// A container whose exec writes `bytes` of output, ends, and exits `code`.
function fakeContainer(bytes, code = 0) {
  return {
    async exec() {
      return {
        async start() {
          const s = new PassThrough();
          setImmediate(() => { s.write(Buffer.alloc(bytes, 'x')); s.end(); });
          return s;
        },
        async inspect() { return { ExitCode: code }; }
      };
    }
  };
}

const quiet = { warn() { throw new Error('timed out'); } };

test('a step with lots of output is seen to finish, not timed out', async () => {
  const t0 = Date.now();
  await execAndWait(fakeContainer(1024 * 1024), ['true'], 'step', 2000, quiet);
  assert.ok(Date.now() - t0 < 1000);
});

test('a non-zero exit is an error', async () => {
  await assert.rejects(execAndWait(fakeContainer(10, 3), ['false'], 'step', 2000, quiet), /step exited with 3/);
});
