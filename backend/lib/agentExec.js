// Run one command inside an agent's container.
//
// Extracted so the MCP tool, the panel's template actions and anything else
// that needs a shell in a guest share one implementation — the output demux,
// the timeout, the size cap and the "run as the runtime's own user" rule are
// each easy to get subtly wrong, and two copies drift.

const { demuxDockerBuffer } = require('./demux');

const OUTPUT_CAP = 256 * 1024; // a runaway command must not flood the caller
const MAX_TIMEOUT_MS = 300000;

async function execInAgent(docker, agentId, command, { timeoutMs = 60000, user = null, container: containerName = null } = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('command is required');

  const container = docker.getContainer(containerName || `agenthotel-${agentId}`);
  const info = await container.inspect().catch(() => null);
  if (!info || !info.State.Running) throw new Error('Agent is not running');

  // Run as the runtime's own user where it declares one. OpenClaw's state
  // volumes belong to `node`; a root shell there leaves root-owned files it
  // can no longer write.
  const exec = await container.exec({
    Cmd: ['/bin/sh', '-c', cmd],
    AttachStdout: true, AttachStderr: true, Tty: false,
    ...(user ? { User: user } : {})
  });
  const stream = await exec.start({ Tty: false });

  const chunks = [];
  let size = 0;
  const limit = Math.min(parseInt(timeoutMs) || 60000, MAX_TIMEOUT_MS);
  const reason = await new Promise((resolve) => {
    const timer = setTimeout(() => { try { stream.destroy(); } catch (_) {} resolve('timeout'); }, limit);
    // The cap applies within a chunk too: a single large write from the
    // container would otherwise come through whole, cap or no cap.
    stream.on('data', (c) => {
      if (size >= OUTPUT_CAP) return;
      const room = OUTPUT_CAP - size;
      const part = c.length > room ? c.subarray(0, room) : c;
      chunks.push(part); size += part.length;
    });
    stream.on('end', () => { clearTimeout(timer); resolve('end'); });
    stream.on('error', () => { clearTimeout(timer); resolve('error'); });
  });

  const details = await exec.inspect().catch(() => ({}));
  return {
    exitCode: details.ExitCode ?? null,
    timedOut: reason === 'timeout',
    truncated: size >= OUTPUT_CAP,
    output: demuxDockerBuffer(Buffer.concat(chunks)).toString('utf8')
  };
}

// Wait for an exec to finish, but never for ever. These were fire-and-forget
// until they were awaited so their failures would show — and an awaited exec
// with no deadline does not fail, it hangs, holding the deploy queue behind it.
// A timeout is a failure to confirm rather than a failure to apply, so it warns
// and lets the deploy finish; a non-zero exit is still an error.
//
// Its output is not kept, but it is read and dropped: a stream nobody reads
// stays paused and never ends, and the wait ran out its whole timeout on a
// step that had long finished (the screen install waited 10 minutes, the
// SOUL.md patch its 30 seconds; found 2026-12-10).
async function execAndWait(container, cmd, what, timeoutMs = 30000, log = console) {
  const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start();
  const timedOut = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(true), timeoutMs);
    stream.on('end', () => { clearTimeout(timer); resolve(false); });
    stream.on('error', err => { clearTimeout(timer); reject(err); });
    stream.resume();
  });
  if (timedOut) {
    log.warn(`[Hermes] ${what} did not finish within ${timeoutMs / 1000}s — continuing without confirming it`);
    return;
  }
  const { ExitCode } = await exec.inspect();
  if (ExitCode !== 0) throw new Error(`${what} exited with ${ExitCode}`);
}

module.exports = { execInAgent, execAndWait };
