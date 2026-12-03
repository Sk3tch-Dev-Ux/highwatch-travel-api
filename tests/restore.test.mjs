// After a restore the database is back in time: a trip that landed after the backup reads committed again. It must
// never be offered or claimed again until staff look. And a stop on Windows asks the API first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { TRANSIT_MS } from '../src/store.mjs';

const GHOST = '76561202255230801', ROOK = '76561202255230802';

async function network(f) {
  const a = await f.api.store.addServer('Chernarus'), b = await f.api.store.addServer('Livonia');
  const id = (await f.staff('POST', '/v1/networks', { name: 'Cluster' })).body.network.id;
  await f.staff('POST', `/v1/networks/${id}/members`, { server: a.id, address: '10.0.0.1', port: 2302 });
  await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402 });
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60, version: '0.8.0' });
  return { id, a, b };
}
async function committed(f, a, b, steamId) {
  const r = (await f.mod(a.key, '/travel/transfers', { steamId, name: 'Ghost', to: b.id })).body;
  const text = JSON.stringify({ steamId, version: 1, items: [] });
  await f.mod(a.key, `/travel/transfers/${r.transferId}/part`, { n: 0, data: text });
  assert.equal((await f.mod(a.key, `/travel/transfers/${r.transferId}/commit`, { parts: 1, length: Buffer.byteLength(text) })).body.ok, true);
  return r.transferId;
}
const NAMES = ['transfers', 'characters', 'ledger', 'parts', 'counters', 'queue', 'members'];

test('a restore cannot offer a trip that landed after the backup: it is held until staff settle or resume it', async t => {
  const f = await fixture(t);
  const { id, a, b } = await network(f);
  const db = f.api.db;
  const trip = await committed(f, a, b, GHOST);
  const other = await committed(f, a, b, ROOK);
  await f.mod(a.key, '/travel/chat', { steamId: GHOST, name: 'Ghost', text: 'before' });
  const arrival = (await f.mod(b.key, '/travel/inbox', { wait: 0 })).body.arrivals.find(x => x.transferId === trip);
  // The backup: these collections as they are now.
  const backup = {};
  for (const n of NAMES) backup[n] = await db.collection(n).find({}).toArray();
  const queueBefore = (await db.collection('counters').findOne({ _id: 'queue' })).seq;
  // After it, B lands Ghost and more chat goes out.
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip}/land`, {})).body.ok, true);
  for (let i = 0; i < 3; i++) await f.mod(a.key, '/travel/chat', { steamId: GHOST, name: 'Ghost', text: `after ${i}` });
  const cursorB = (await f.mod(b.key, '/travel/inbox', { wait: 0 })).body.cursor;
  // The restore, then travel-admin restored.
  for (const n of NAMES) { await db.collection(n).deleteMany({}); if (backup[n].length) await db.collection(n).insertMany(backup[n]); }
  assert.equal((await db.collection('transfers').findOne({ _id: trip })).state, 'committed', 'the landed trip reads committed again');
  const r = await f.api.store.markRestored('Mara');
  assert.deepEqual(r.held.sort(), [trip, other].sort());
  assert.equal(r.closed.length, 2);
  assert.ok(r.queueCursor > cursorB, 'the queue moved past any cursor saved before the restore');

  // Nothing offers it or lands it.
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60, version: '0.8.0' });
  assert.deepEqual((await f.mod(b.key, '/travel/inbox', { wait: 0 })).body.arrivals, []);
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip}/land`, {})).body.code, 'quarantined');
  assert.equal((await fetch(f.base + arrival.path)).status, 404);
  f.clock.now += TRANSIT_MS + 1000;
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60, version: '0.8.0' });
  assert.deepEqual((await f.mod(a.key, '/travel/inbox', { wait: 0 })).body.returns, [], 'nor does the source get it back');
  assert.equal((await f.mod(a.key, `/travel/transfers/${trip}/reclaim`)).body.code, 'quarantined');
  assert.equal((await f.mod(a.key, `/travel/transfers/${trip}/land`, { as: 'return' })).body.code, 'quarantined');
  // Every server is closed to new trips until staff open them.
  assert.equal((await f.mod(b.key, '/travel/transfers', { steamId: '76561202255230803', name: 'Wren', to: a.id })).body.code, 'closed');
  // New chat lands after any old cursor.
  await f.mod(a.key, '/travel/chat', { steamId: GHOST, name: 'Ghost', text: 'after the restore' });
  assert.deepEqual((await f.mod(b.key, '/travel/inbox', { wait: 0, after: cursorB })).body.queue.map(q => q.text), ['after the restore']);
  const overview = (await f.staff('GET', '/v1/overview')).body.networks[0].transfers;
  assert.ok(overview.every(x => x.quarantined));

  // Staff know Ghost landed on Livonia: settle it there. Rook never arrived: resume it.
  assert.equal((await f.staff('POST', `/v1/networks/${id}/transfers/${trip}/settle`, { to: 'destination', reason: 'built on Livonia before the restore' })).body.character.home, b.id);
  assert.equal((await f.staff('POST', `/v1/networks/${id}/transfers/${trip}/settle`, { to: 'resume', reason: 'x' })).body.code, 'notQuarantined', 'a settled trip cannot be resumed');
  assert.equal((await f.staff('POST', `/v1/networks/${id}/transfers/${other}/settle`, { to: 'resume', reason: 'never arrived' })).status, 200);
  assert.equal((await f.staff('POST', `/v1/networks/${id}/transfers/${other}/settle`, { to: 'resume', reason: 'again' })).body.code, 'notQuarantined');
  assert.deepEqual((await f.mod(b.key, '/travel/inbox', { wait: 0 })).body.arrivals.map(x => x.transferId), [other]);
  assert.equal((await f.mod(b.key, `/travel/transfers/${other}/land`, {})).body.ok, true);
  const audit = (await f.staff('GET', `/v1/networks/${id}/audit`)).body.audit.map(x => x.action);
  assert.deepEqual(audit, ['transfer.resume', 'transfer.settle', 'restore']);
  // Opening the servers again.
  const opened = await f.api.store.setOpen(id, 'all', true, 'Mara');
  assert.ok(opened.servers.every(s => s.open));
});

test('the API stops gracefully when asked from its own machine, never through a proxy', async t => {
  let stops = 0;
  const f = await fixture(t, { onShutdown: () => { stops += 1; } });
  const post = headers => fetch(`${f.base}/v1/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${f.config.adminToken}`, ...headers } });
  assert.equal((await fetch(`${f.base}/v1/shutdown`, { method: 'POST' })).status, 401);
  assert.equal((await post({ 'x-forwarded-for': '203.0.113.9' })).status, 403);
  assert.equal((await post({ forwarded: 'for=203.0.113.9' })).status, 403);
  assert.equal(stops, 0);
  const ok = await post({});
  assert.equal(ok.status, 202); assert.equal((await ok.json()).status, 'stopping');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(stops, 1);
});
