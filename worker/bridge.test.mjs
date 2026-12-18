import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Duplex, PassThrough } from 'node:stream';
import { finished } from 'node:stream/promises';
import { test } from 'node:test';
import { pipeRpc } from './bridge.mjs';

test('bridge terminates abandoned streams only', async t => {
  for (const event of ['close', 'error', 'normal']) {
    const stream = new Duplex({ read() {}, write(_, __, done) { done(); } });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: t.mock.fn() });
    pipeRpc(stream, child);
    stream.push(null);
    if (event === 'normal') {
      child.stdout.end('response');
      child.emit('exit', 0);
    } else stream.destroy(event === 'error' ? Error('disconnect') : undefined);
    await finished(stream).catch(() => {});
    assert.equal(child.kill.mock.callCount(), event === 'normal' ? 0 : 1, event);
    assert.ok(child.stdout.destroyed);
  }
});
