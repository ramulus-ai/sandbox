// SPDX-License-Identifier: AGPL-3.0-only
// Run with node --test client.test.mjs. No browser or server required.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { TerminalLog } from './static/terminal.js';
import { Sandbox, APIError, Unconfirmed, jobSpec, followJob, uploadLimit, pairDevice } from './static/client.js';

function server(t, steps, options) {
  const keys = new Set();
  const token = 'test-only-token';
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const [expected, payload, result, status = 200] = steps.shift();
    assert.equal(request.method + ' ' + url, expected);
    assert.equal(request.headers.Authorization, 'Bearer ' + token);
    assert.equal(request.redirect, 'error');
    assert.equal(request.mode, 'same-origin');
    assert.equal(request.cache, 'no-store');
    assert.equal(request.credentials, 'omit');
    assert.ok(!url.includes(token));
    const key = request.headers['Idempotency-Key'];
    if (request.method !== 'GET') {
      assert.match(key, /^[A-Za-z0-9_.:-]{8,128}$/);
      assert.ok(!keys.has(key));
      keys.add(key);
      if (payload instanceof Blob) {
        assert.equal(request.headers['Content-Type'], 'application/octet-stream');
        assert.equal(request.body, payload);
      } else {
        assert.equal(request.headers['Content-Type'], 'application/json');
        assert.deepEqual(JSON.parse(request.body), payload);
      }
    } else {
      assert.equal(key, undefined);
      assert.equal(request.body, undefined);
    }
    if (result instanceof Error) throw result;
    if (result instanceof Blob) return new Response(result);
    return Response.json(result, { status, headers: key ? { 'X-Operation-Id': 'op-' + keys.size } : {} });
  });
  t.after(() => assert.deepEqual(steps, []));
  return new Sandbox(token, options);
}

test('login, invalidated device token and structured failure', async t => {
  let expired = false;
  const api = server(t, [
    ['GET /v1/info', null, { admin: false, volumeId: 'v1' }],
    ['GET /v1/volumes/v1', null, { id: 'v1' }],
    ['GET /v1/jobs', null, { error: { code: 'revoked', message: 'Expired' } }, 401],
  ], { expired: () => { expired = true; } });
  assert.equal((await api.info()).volumeId, 'v1');
  assert.equal((await api.volume('v1')).id, 'v1');
  await assert.rejects(api.jobs(), { status: 401, code: 'revoked', message: 'Expired' });
  assert.ok(expired);
  api.close();
});

test('command lines become argv with optional integer limits and no automatic shell', () => {
  assert.deepEqual(jobSpec({ command: 'echo "Hello from Sandbox"', volumeId: '', timeoutSeconds: '' }),
    { command: ['echo', 'Hello from Sandbox'] });
  assert.deepEqual(jobSpec({ command: "tool 'two words' \"\" foo\\ bar $HOME *", volumeId: 'v', cpus: '2', memoryMB: '256', timeoutSeconds: '45' }),
    { volumeId: 'v', command: ['tool', 'two words', '', 'foo bar', '$HOME', '*'], cpus: 2, memoryMB: 256, timeoutSeconds: 45 });
  for (const command of [' ', 'echo "broken', 'foo\\', '""']) {
    assert.throws(() => jobSpec({ command }), SyntaxError);
  }
});

test('blank memory uses the server default and a supplied limit starts at 32 MB', () => {
  for (const memoryMB of ['', undefined]) assert.deepEqual(jobSpec({ command: 'ls', memoryMB }), { command: ['ls'] });
  for (const memoryMB of ['1', '31', '32.5']) assert.throws(() => jobSpec({ command: 'ls', memoryMB }), RangeError);
  assert.equal(jobSpec({ command: 'ls', memoryMB: '32' }).memoryMB, 32);
});

test('workspace lifecycle, stopped file access, binary upload and exact delete confirmation', async t => {
  const file = new Blob([new Uint8Array([0, 255, 2])]);
  const path = 'test/报告 & 1#?.txt';
  const url = '/v1/volumes/v1/file?path=' + encodeURIComponent(path);
  const metadata = { path, size: 3 };
  const api = server(t, [
    ['GET /v1/volumes', null, { items: [] }],
    ['POST /v1/volumes', { name: 'demo' }, { id: 'v1', state: 'stopped' }, 201],
    ['POST /v1/volumes/v1/wake', {}, { state: 'ready' }],
    ['POST /v1/volumes/v1/stop', {}, { state: 'stopped' }],
    ['PUT ' + url, file, metadata],
    ['GET /v1/volumes/v1/files', null, { items: [metadata] }],
    ['GET ' + url, null, file],
    ['POST /v1/volumes/v1/delete', { confirm: 'v1' }, { id: 'v1', deleted: true }],
  ]);
  assert.deepEqual(await api.volumes(), []);
  const { id } = await api.create('demo');
  assert.equal((await api.wake(id)).state, 'ready');
  assert.equal((await api.stop(id)).state, 'stopped');
  assert.throws(() => api.upload(id, path, { size: uploadLimit + 1 }), RangeError);
  assert.deepEqual(await api.upload(id, path, file), metadata);
  assert.deepEqual(await api.files(id), [metadata]);
  assert.deepEqual(await (await api.download(id, path)).bytes(), await file.bytes());
  assert.ok((await api.removeVolume(id)).deleted);
});

test('polling recovers from a disconnect and gets full logs from job detail without replay', async t => {
  const summary = { id: 'j', state: 'running' };
  const report = { id: 'j', state: 'succeeded', stdout: 'report', stderr: 'warning', cleanup: true };
  const api = server(t, [
    ['POST /v1/jobs', { command: ['build'] }, summary, 202],
    ['GET /v1/jobs', null, { items: [summary] }],
    ['GET /v1/jobs/j', null, new TypeError('offline')],
    ['GET /v1/jobs/j', null, summary],
    ['GET /v1/jobs/j', null, report],
  ]);
  await api.run({ command: ['build'] });
  const [initial] = await api.jobs();
  const queue = [], results = [];
  const clock = { setTimeout(fn) { queue.push(fn); } };
  followJob(api, initial.id, {
    update: job => results.push(job),
    failed: (err, retry) => results.push([err.message, retry]),
  }, initial, clock);
  while (queue.length) await queue.shift()();
  assert.deepEqual(results, [summary, ['offline', true], summary, report]);
});

test('switching task ignores a late response, missing IDs do not spin, cancellation is explicit', async t => {
  const api = server(t, [
    ['GET /v1/jobs/old', null, { id: 'old', state: 'succeeded' }],
    ['GET /v1/jobs/unknown', null, { error: { message: 'Missing' } }, 404],
    ['POST /v1/jobs/active/cancel', {}, { id: 'active', state: 'canceled' }],
  ]);
  let calls = 0;
  const stop = followJob(api, 'old', { update: () => calls++, failed: assert.fail });
  stop();
  followJob(api, 'unknown', {
    update: assert.fail,
    failed(error, retry) { assert.equal(error.status, 404); assert.equal(retry, false); calls++; },
  });
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal((await api.cancel('active')).state, 'canceled');
});

test('snapshot, restore to new workspace, deletion and raw encrypted migration', async t => {
  const archive = new Blob(['opaque bytes']);
  const api = server(t, [
    ['POST /v1/volumes/v/snapshots', {}, { id: 's' }],
    ['GET /v1/snapshots', null, { items: [{ id: 's' }] }],
    ['POST /v1/snapshots/s/restore', { name: 'new' }, { id: 'v2' }],
    ['POST /v1/snapshots/s/delete', { confirm: 's' }, { deleted: true }],
    ['GET /v1/volumes/v/export', null, archive],
    ['POST /v1/volumes/import?name=copy%20%26%202', archive, { id: 'v3' }],
  ]);
  assert.equal((await api.backup('v')).id, 's');
  const [snapshot] = await api.snapshots();
  assert.equal((await api.restore(snapshot.id, 'new')).id, 'v2');
  assert.equal((await api.removeSnapshot(snapshot.id)).deleted, true);
  assert.equal(await (await api.exportVolume('v')).text(), 'opaque bytes');
  assert.equal((await api.importVolume('copy & 2', archive)).id, 'v3');
});

test('scoped and full device credentials, one-time token excluded from receipts, revocation', async t => {
  const tracked = [];
  const api = server(t, [
    ['POST /v1/credentials', { name: 'device', ttlSeconds: 60, volumeId: 'v' }, { id: 'd', token: 'once' }, 201],
    ['POST /v1/credentials', { name: 'all', ttlSeconds: 2592000 }, { id: 'd2' }],
    ['GET /v1/credentials', null, { items: [{ id: 'd', volumeId: 'v' }] }],
    ['POST /v1/credentials/d/revoke', {}, { revoked: true }],
  ], { track: (stage, entry) => tracked.push([stage, entry]) });
  assert.equal((await api.issue('device', 60, 'v')).token, 'once');
  assert.equal((await api.issue('all', 2592000, '')).token, undefined);
  assert.equal((await api.credentials())[0].volumeId, 'v');
  assert.ok((await api.revoke('d')).revoked);
  assert.equal(tracked[1][1].id, 'op-1');
  assert.ok(!JSON.stringify(tracked).includes('once'));
});

test('lost response recovered by original idempotency key, without a second POST', async t => {
  const events = [];
  const steps = [['POST /v1/jobs', { command: ['build'] }, new TypeError('offline')]];
  const api = server(t, steps, { track: (stage, entry) => events.push([stage, entry]) });
  await assert.rejects(api.run({ command: ['build'] }), Unconfirmed);
  const key = events[0][1].key;
  assert.deepEqual(events, [['pending', { key, kind: 'run' }], ['unknown', { key, kind: 'run' }]]);
  const receipt = { id: 'op', resourceId: 'j', state: 'succeeded' };
  steps.push(['GET /v1/operations/by-key/' + key, null, receipt],
    ['GET /v1/operations/op', null, receipt], ['GET /v1/operations', null, { items: [receipt] }]);
  assert.equal((await api.byKey(key)).resourceId, 'j');
  assert.deepEqual(await api.operation('op'), receipt);
  assert.deepEqual(await api.operations(), [receipt]);
});

test('conflict has a receipt, no retry and no path escape', async t => {
  const api = server(t, [
    ['POST /v1/volumes/v/stop', {}, { error: { code: 'busy', message: 'Cancel first' } }, 409],
  ]);
  await assert.rejects(api.stop('v'), e => e instanceof APIError && e.operationId === 'op-1' && e.code === 'busy');
  for (const id of ['..', '/v1/jobs', 'a?token', 'a#b']) assert.throws(() => api.job(id), TypeError);
});

test('anonymous device pairing sends only the verifier every two seconds', async t => {
  const challenge = { code: 'A123BCDE', verifier: 'private', expiresAt: '2026-12-30T00:00:00Z' };
  const replies = [[201, challenge], [202, { pending: true }], [200, { token: 'device' }]];
  const delays = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const first = replies.length === 3;
    assert.equal(url, '/v1/pairing/' + (first ? 'start' : 'poll'));
    assert.equal(options.method, 'POST');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
    assert.deepEqual(JSON.parse(options.body), first ? {} : { verifier: 'private' });
    const [status, value] = replies.shift();
    return Response.json(value, { status });
  });
  const token = await pairDevice(new AbortController().signal, (...visible) => {
    assert.deepEqual(visible, [challenge.code, challenge.expiresAt]);
  }, ms => delays.push(ms));
  assert.equal(token, 'device');
  assert.deepEqual(delays, [2000, 2000]);
});

test('pairing stops on expiration and when the dialog closes', async t => {
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async path => {
    if (path.endsWith('/start')) return Response.json({ code: 'DEADBEEF', verifier: 'private' }, { status: 201 });
    polls++;
    return new Response(null, { status: 410 });
  });
  const controller = new AbortController();
  await assert.rejects(pairDevice(controller.signal, () => {}, () => {}), { status: 410 });
  await assert.rejects(pairDevice(controller.signal, () => controller.abort()), { name: 'AbortError' });
  assert.equal(polls, 1);
});

test('approval uses admin auth, idempotency and optional workspace scope', async t => {
  const api = server(t, [
    ['POST /v1/pairing/approve', { code: '12ABCDEF', name: 'tablet', ttlSeconds: 3600, volumeId: 'v' }, { id: 'device' }, 201],
  ]);
  assert.deepEqual(await api.approve('12ABCDEF', 'tablet', 3600, 'v'), { id: 'device' });
});

test('plain shell opens once, sends a newline, resumes byte cursor and decodes split UTF-8', async t => {
  const data = Buffer.from('中文\n');
  const api = server(t, [
    ['POST /v1/jobs/j/terminal', { input: '' }, { accepted: true }],
    ['POST /v1/jobs/j/terminal', { input: 'echo 中文\n' }, { accepted: true }],
    ['GET /v1/jobs/j/terminal?cursor=0', null, { cursor: 2, data: data.subarray(0, 2).toString('base64') }],
    ['GET /v1/jobs/j/terminal?cursor=2', null, { cursor: 7, data: data.subarray(2).toString('base64') }],
    ['GET /v1/jobs/j/terminal?cursor=7', null, { cursor: 99, data: 'ZW5k', truncated: true, closed: true }],
  ]);
  await api.writeTerminal('j', '');
  assert.throws(() => api.writeTerminal('j', '中'.repeat(1366)), RangeError);
  await api.writeTerminal('j', 'echo 中文\n');
  const log = new TerminalLog();
  log.append(await api.terminal('j', log.cursor));
  assert.equal(log.text, '');
  log.append(await api.terminal('j', log.cursor));
  assert.equal(log.text, '中文\n');
  log.append(await api.terminal('j', log.cursor));
  assert.equal(log.text, 'end');
  assert.equal(log.truncated, true);
  assert.equal(log.cursor, 99);
});
