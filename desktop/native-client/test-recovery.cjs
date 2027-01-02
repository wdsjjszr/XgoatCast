// The native test simulates only the already-established RTC state and the passage of backoff time.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {spawn} = require('node:child_process');
const exe = path.resolve(process.argv[2]);
const output = path.resolve(process.argv[3]);
fs.mkdirSync(output, {recursive: true});
const log = path.join(output, 'recovery.jsonl');
const offset = fs.existsSync(log) ? fs.statSync(log).size : 0;
const clientId = 'fixture-owner';
const active = {status: 'active', publisherClientId: clientId, graceReason: null};
const grace = {...active, status: 'grace'};
const ok = ['heartbeat', {ok: true}];
const steps = [
  ['info', 'timeout'], ['info', active], ['heartbeat', 429], ['info', 503],
  ['info', {...grace, graceReason: 'heartbeat'}], ok,
  ['info', 502], ['info', {...grace, graceReason: 'stopped'}],
  ['info', {...active, publisherClientId: 'other'}],
  ['info', active], ['heartbeat', {ok: false}],
  ['info', 403], ['info', {status: 'ended', publisherClientId: null}],
  ['info', active], ok, ['token', 504],
  ['info', active], ok, ['token', {appId: 'different', channel: 'test', uid: 1}],
  ['info', 503], ['info', {...active, status: 'auto_paused', viewerCount: 0}], ok,
  ['info', 503], ['info', 503], ['stop', {ok: true}],
];
const server = http.createServer(async (req, res) => {
  const [endpoint, body] = steps.shift() || [];
  const url = new URL(req.url, 'http://localhost');
  assert.equal(url.pathname, '/api/share/' + endpoint);
  assert.equal(url.searchParams.get('t'), 'fixture-secret');
  if (endpoint === 'heartbeat' || endpoint === 'stop') {
    assert.equal(req.method, 'POST');
    let data = '';
    for await (const chunk of req) data += chunk;
    assert.deepEqual(JSON.parse(data), {clientId});
  }
  if (body === 'timeout') return; // Real WinHTTP receive timeout.
  const error = typeof body === 'number';
  res.writeHead(error ? body : 200, {'Content-Type': 'application/json'});
  res.end(JSON.stringify(error ? {message: 'private-response'} : body));
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const child = spawn(exe, ['--recovery-test', origin, log], {windowsHide: true, timeout: 20000});
    const code = await new Promise((resolve, reject) => child.once('error', reject).once('exit', resolve));
    assert.equal(code, 0);
    assert.equal(steps.length, 0);
    const raw = fs.readFileSync(log).subarray(offset).toString('utf8');
    assert.doesNotMatch(raw, /fixture-secret|fixture-owner|private-response|127\.0\.0\.1/);
    const rows = raw.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(rows.filter(r => r.event === 'retry').map(r => [r.operation, r.code, r.reason, r.attempt]), [
      ['info', 0, 12002, 1], ['heartbeat', 429, 0, 2], ['info', 503, 0, 3],
      ['info', 502, 0, 1], ['token', 504, 0, 1], ['info', 503, 0, 1], ['info', 503, 0, 1], ['info', 503, 0, 1],
    ]);
    assert.deepEqual(rows.filter(r => !['retry', 'halt'].includes(r.event)).map(r => r.event), [
      'rtc_state', 'recovered', 'rtc_state', 'server_stopped', 'owner_lost', 'heartbeat_rejected', 'request_rejected',
      'session_ended', 'identity_changed', 'recovered', 'retry_timeout', 'user_stop', 'test_passed',
    ]);
    console.log('Session recovery, refusal, timeout, cancellation and event log passed');
  } finally {
    server.closeAllConnections();
    server.close();
  }
})().catch(error => {console.error(error);process.exitCode = 1;});
