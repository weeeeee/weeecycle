'use strict';
// Local integration test. Starts the real server against a temporary SQLite DB.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const assert = require('assert/strict');
const { spawn } = require('child_process');

const repo = path.join(__dirname, '..');
const deps = path.join(repo, 'node_modules');
if (!fs.existsSync(path.join(deps, 'better-sqlite3'))) throw new Error('Install dependencies first.');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weeecycle-cal-test-'));
const dbPath = path.join(root, 'test.db');
const secret = 'local-test-secret-0123456789abcdef0123456789';
let child = null, base = '', logs = '', passed = 0;
let clock = Date.parse('2026-12-30T16:00:00Z');

function tick() { clock += 1000; return new Date(clock).toISOString(); }
async function check(name, fn) {
  await fn();
  passed++;
  console.log('ok ' + passed + ' - ' + name);
}
function port() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const p = server.address().port;
      server.close(() => resolve(p));
    });
  });
}
async function start(withSecret) {
  const p = await port();
  base = 'http://127.0.0.1:' + p;
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    DB_PATH: dbPath,
    PORT: String(p),
    SESSION_SECRET: 'local-session-secret',
    MECHANIC_USER: 'tester',
    MECHANIC_PASS: 'local-test-password'
  };
  if (withSecret) env.CALENDAR_SYNC_SECRET = secret;
  child = spawn(process.execPath, [path.join(repo, 'server.js')], {
    cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error('Server exited:\n' + logs);
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Server did not start:\n' + logs);
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const c = child;
  await new Promise(resolve => { c.once('exit', resolve); c.kill('SIGTERM'); });
  child = null;
}
async function request(method, url, body, headers = {}) {
  const r = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: r.status, data };
}
const sync = (body, hdr = secret) => request('POST', '/api/calendar-sync', body, hdr ? { 'X-Calendar-Sync-Secret': hdr } : {});
function booking(id, answer, extra = {}) {
  return {
    eventId: id,
    status: 'confirmed',
    updated: tick(),
    title: extra.title || 'WeeeCycle Bike Drop-off, Pickup or Donation (Test Customer)',
    description: [
      "What's the issue, or is this a donation?: " + answer,
      ...(extra.visit ? ['Visit type (start with REPAIR, PICKUP, or DONATION): ' + extra.visit] : [])
    ].join('<br>'),
    start: extra.start || '2027-01-02T23:00:00Z',
    end: extra.end || '2027-01-02T23:15:00Z',
    name: 'Test Customer',
    email: (extra.who || id) + '@example.test'
  };
}

async function main() {
  await start(false);
  await check('unset secret returns 503', async () => {
    const r = await sync(booking('disabled', 'REPAIR flat tire'));
    assert.equal(r.status, 503);
  });
  await stop();

  await start(true);
  await check('wrong or missing secret returns 401', async () => {
    assert.equal((await request('POST', '/api/calendar-sync', booking('unauth', 'REPAIR'))).status, 401);
    assert.equal((await sync(booking('unauth', 'REPAIR'), 'wrong-secret')).status, 401);
  });

  let repair;
  await check('new repair creates one intake job', async () => {
    const r = await sync(booking('repair1', 'REPAIR flat tire'));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.kind, 'repair');
    assert.ok(r.data.jobId);
    repair = r.data;
  });

  await check('duplicate sync does not create another job', async () => {
    const again = await sync(booking('repair1', 'REPAIR flat tire'));
    assert.equal(again.status, 200);
    assert.equal(again.data.result, 'unchanged');
    assert.equal(again.data.kind, 'repair');
  });

  await check('reschedule updates the same job', async () => {
    const moved = booking('repair1', 'REPAIR flat tire', { start: '2027-01-03T23:00:00Z', end: '2027-01-03T23:15:00Z' });
    const r = await sync(moved);
    assert.equal(r.data.jobId, repair.jobId);
    assert.equal(r.data.result, 'updated');
  });

  let donation;
  await check('calendar donation stays off the public tracker until received', async () => {
    const before = await request('GET', '/api/public/donation-tracker');
    const r = await sync(booking('donation1', 'DONATION mountain bike'));
    assert.equal(r.data.kind, 'donation');
    donation = r.data;
    const pub = await request('GET', '/api/public/donation-tracker');
    assert.equal(pub.status, 200);
    assert.equal(pub.data.bikes, before.data.bikes);
    assert.equal(pub.data.donors, before.data.donors);
    assert.equal(pub.data.thisYear, before.data.thisYear);
    assert.equal(pub.data.stages.scheduled, undefined);
    assert.equal(pub.data.recent.some(item => item.stage === 'Scheduled'), false);
    const text = JSON.stringify(pub.data);
    assert.equal(text.includes('Test Customer'), false);
    assert.equal(text.includes('@example.test'), false);
  });

  await check('received calendar donation counts publicly like other donations', async () => {
    const Database = require(path.join(repo, 'node_modules', 'better-sqlite3'));
    const db = new Database(dbPath);
    db.prepare("UPDATE jobs SET stage='Received' WHERE id=?").run(donation.jobId);
    db.close();
    const pub = await request('GET', '/api/public/donation-tracker');
    const row = pub.data.recent.find(item => item.stage === 'Received' && item.bikeType === 'Bike');
    assert.ok(row, JSON.stringify(pub.data.recent));
    assert.equal(pub.data.stages.received >= 1, true);
  });

  await check('leading keyword beats conflicting free text', async () => {
    const r = await sync(booking('visit1', 'Donation of an old bike', { visit: 'REPAIR' }));
    assert.equal(r.data.kind, 'repair');
  });

  let pickup;
  await check('pickup creates its own intake job', async () => {
    const pickupRes = await sync(booking('pickup1', 'PICKUP my bike'));
    assert.equal(pickupRes.data.kind, 'pickup');
    assert.ok(pickupRes.data.jobId);
    pickup = pickupRes.data;
    const Database = require(path.join(repo, 'node_modules', 'better-sqlite3'));
    const db = new Database(dbPath);
    const job = db.prepare('SELECT title, stage FROM jobs WHERE id=?').get(pickup.jobId);
    db.close();
    assert.match(job.title, /^Pickup/);
    assert.equal(job.stage, 'Intake');
  });

  await check('pickup duplicate and reschedule reuse the same job', async () => {
    const again = await sync(booking('pickup1', 'PICKUP my bike'));
    assert.equal(again.data.result, 'unchanged');
    const moved = await sync(booking('pickup1', 'PICKUP my bike', { start: '2027-01-04T23:00:00Z', end: '2027-01-04T23:15:00Z' }));
    assert.equal(moved.data.jobId, pickup.jobId);
    assert.equal(moved.data.result, 'updated');
  });

  await check('cancel marks the pickup job cancelled', async () => {
    const r = await sync({ eventId: 'pickup1', status: 'cancelled', updated: tick() });
    assert.equal(r.data.result, 'cancelled');
    const Database = require(path.join(repo, 'node_modules', 'better-sqlite3'));
    const db = new Database(dbPath);
    assert.equal(db.prepare('SELECT stage FROM jobs WHERE id=?').get(pickup.jobId).stage, 'Cancelled');
    db.close();
  });

  await check('cancel keeps an unreceived calendar donation off the public tracker', async () => {
    const created = await sync(booking('donation-cancel', 'DONATION road bike'));
    assert.equal(created.data.kind, 'donation');
    const before = await request('GET', '/api/public/donation-tracker');
    const r = await sync({ eventId: 'donation-cancel', status: 'cancelled', updated: tick() });
    assert.equal(r.status, 200);
    const pub = await request('GET', '/api/public/donation-tracker');
    assert.equal(pub.data.bikes, before.data.bikes);
    assert.equal(pub.data.recent.some(item => item.stage === 'Scheduled'), false);
  });

  await check('cancel marks the repair job cancelled', async () => {
    const r = await sync({ eventId: 'repair1', status: 'cancelled', updated: tick() });
    assert.equal(r.data.result, 'cancelled');
  });

  await stop();
  console.log('\n' + passed + ' tests passed.');
}

main().catch(err => {
  console.error(err);
  console.error(logs.slice(-4000));
  process.exitCode = 1;
}).finally(async () => {
  await stop();
  fs.rmSync(root, { recursive: true, force: true });
});
