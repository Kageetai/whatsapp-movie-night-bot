const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const test = require('node:test');
const { sendDeviceRemovedEmail } = require('../dist/services/alerts.js');

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter();
  child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
  child.stdin = new EventEmitter(); child.stdin.end = () => {}; child.stdin.destroy = () => {};
  const signals = [];
  child.kill = signal => { signals.push(signal); return true; };
  t.mock.method(childProcess, 'spawn', () => child);
  return { child, signals };
}
for (const mode of ['success', 'nonzero', 'spawn error', 'EPIPE', 'timeout']) {
  test(`sendmail ${mode} settles once and clears timers`, async (t) => {
    const h = fixture(t);
    const sending = sendDeviceRemovedEmail('owner@example.com');
    const result = mode === 'success' ? sending : assert.rejects(sending, /sendmail|spawn|EPIPE|timed out/i);
    if (mode === 'success') h.child.emit('close', 0);
    if (mode === 'nonzero') { h.child.stderr.emit('data', 'x'.repeat(100000)); h.child.emit('close', 1); }
    if (mode === 'spawn error') h.child.emit('error', new Error('spawn failed'));
    if (mode === 'EPIPE') { h.child.stdin.emit('error', new Error('EPIPE')); h.child.emit('close', 1); }
    if (mode === 'timeout') {
      t.mock.timers.tick(15000);
      assert.deepEqual(h.signals, ['SIGTERM']);
      t.mock.timers.tick(1000);
      assert.deepEqual(h.signals, ['SIGTERM', 'SIGKILL']);
      h.child.emit('close', null);
    }
    await result;
    h.child.emit('close', 0);
    h.child.emit('error', new Error('late spawn error'));
    const count = h.signals.length; t.mock.timers.tick(60000);
    assert.equal(h.signals.length, count);
  });
}

test('real child ignoring SIGTERM is killed after the timeout grace', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { once } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-stall-'));
  const script = path.join(dir, 'sendmail');
  const ready = path.join(dir, 'ready');
  fs.writeFileSync(script, `#!/usr/bin/env node\nprocess.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`);
  fs.chmodSync(script, 0o700);
  const previous = process.env.SENDMAIL_PATH; process.env.SENDMAIL_PATH = script;
  const spawn = childProcess.spawn; let child;
  t.mock.method(childProcess, 'spawn', (...args) => { child = spawn(...args); return child; });
  t.after(() => {
    child?.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.SENDMAIL_PATH; else process.env.SENDMAIL_PATH = previous;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = assert.rejects(sendDeviceRemovedEmail('owner@example.com'), /timed out/);
  const until = Date.now() + 5000;
  while (!fs.existsSync(ready) && Date.now() < until) await new Promise(resolve => setImmediate(resolve));
  assert.ok(fs.existsSync(ready), 'child installed its SIGTERM handler');
  const closed = once(child, 'close');
  t.mock.timers.tick(15000); t.mock.timers.tick(1000);
  await result;
  const [code, signal] = await closed;
  assert.equal(code, null); assert.equal(signal, 'SIGKILL');
});
