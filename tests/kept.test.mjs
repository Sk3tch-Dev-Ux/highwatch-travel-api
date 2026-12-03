// A landed snapshot is kept for a day for the server that won the claim, so a crash before the game saved the arrival
// can be repaired once. Nobody else can read it, and it is deleted after its time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { KEEP_LANDED_MS, TRANSIT_MS } from '../src/store.mjs';

const GHOST = '76561202255230501';
// The keys of HwTravelStepReply in the mod (hw_travel_wire.c): a mod reads these answers with that class, so they may
// carry no other key.
const STEP_REPLY = new Set(['ok', 'code', 'error', 'n', 'transferId', 'sha256', 'expiresAt', 'home', 'steamId', 'state', 'transfer', 'path', 'length', 'created', 'who', 'groupReady', 'cancelled']);

async function network(f) {
  const a = await f.api.store.addServer('Chernarus'), b = await f.api.store.addServer('Livonia');
  const id = (await f.staff('POST', '/v1/networks', { name: 'Cluster' })).body.network.id;
  await f.staff('POST', `/v1/networks/${id}/members`, { server: a.id, address: '10.0.0.1', port: 2302 });
  await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402 });
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60, version: '0.8.0' });
  return { id, a, b };
}
async function committed(f, a, b) {
  const r = (await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body;
  const text = JSON.stringify({ steamId: GHOST, version: 1, name: 'Zoë', items: [] });
  await f.mod(a.key, `/travel/transfers/${r.transferId}/part`, { n: 0, data: text });
  assert.equal((await f.mod(a.key, `/travel/transfers/${r.transferId}/commit`, { parts: 1, length: Buffer.byteLength(text, 'utf8') })).body.ok, true);
  return { id: r.transferId, text };
}

test('the winner of a claim reads its kept copy for a day, rebuilds from it once, and nobody else can', async t => {
  const f = await fixture(t);
  const { a, b } = await network(f);
  const trip = await committed(f, a, b);
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip.id}/kept`)).body.code, 'notLanded');
  const arrival = (await f.mod(b.key, '/travel/inbox', { wait: 0 })).body.arrivals[0];
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip.id}/land`, {})).body.ok, true);
  // The winner's own token keeps answering the same text; the source's is spent.
  assert.equal(await (await fetch(f.base + arrival.path)).text(), trip.text, 'the arrival path still answers the winner');

  // The source did not win: refused, and told who did.
  const other = (await f.mod(a.key, `/travel/transfers/${trip.id}/kept`)).body;
  assert.equal(other.code, 'notYours'); assert.equal(other.who, b.id);

  const kept = (await f.mod(b.key, `/travel/transfers/${trip.id}/kept`)).body;
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.ok(Object.keys(kept).every(k => STEP_REPLY.has(k)), `only HwTravelStepReply keys: ${Object.keys(kept)}`);
  assert.equal(kept.state, 'landed'); assert.equal(kept.home, b.id); assert.equal(kept.steamId, GHOST);
  assert.equal(kept.length, Buffer.byteLength(trip.text, 'utf8'));
  assert.equal(Date.parse(kept.expiresAt), f.clock.now + KEEP_LANDED_MS);
  assert.equal(kept.path, arrival.path, 'kept answers the path the destination already holds');
  const got = await fetch(f.base + kept.path);
  assert.equal(got.status, 200); assert.equal(await got.text(), trip.text);
  assert.equal((await fetch(f.base + kept.path.replace(/[A-Za-z0-9_-]{43}$/, 'y'.repeat(43)))).status, 404);

  // One rebuild. The same attempt id is safe to send again; another is refused.
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip.id}/rebuild`, {})).body.code, '400');
  const first = (await f.mod(b.key, `/travel/transfers/${trip.id}/rebuild`, { attempt: 'boot-0001' })).body;
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.ok(Object.keys(first).every(k => STEP_REPLY.has(k)));
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip.id}/rebuild`, { attempt: 'boot-0001' })).body.ok, true, 'a lost answer is safe to repeat');
  const second = (await f.mod(b.key, `/travel/transfers/${trip.id}/rebuild`, { attempt: 'boot-0002' })).body;
  assert.equal(second.code, 'rebuilt'); assert.equal(second.who, b.id);
  assert.equal((await f.mod(a.key, `/travel/transfers/${trip.id}/rebuild`, { attempt: 'boot-0003' })).body.code, 'notYours');

  // After a day it is gone, and the next sweep deletes its parts.
  f.clock.now += KEEP_LANDED_MS + 1000;
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip.id}/kept`)).body.code, 'gone');
  assert.equal((await fetch(f.base + kept.path)).status, 404);
  await f.mod(a.key, '/travel/inbox', { wait: 0 });
  assert.equal(await f.api.store.c.parts.countDocuments({ transfer: trip.id }), 0);
  assert.equal((await f.api.store.c.transfers.findOne({ _id: trip.id })).keptUntil, undefined);
});

test('a trip the source took back is kept for the source', async t => {
  const f = await fixture(t);
  const { a, b } = await network(f);
  const trip = await committed(f, a, b);
  f.clock.now += TRANSIT_MS + 1000;
  assert.equal((await f.mod(a.key, `/travel/transfers/${trip.id}/land`, { as: 'return' })).body.ok, true);
  const kept = (await f.mod(a.key, `/travel/transfers/${trip.id}/kept`)).body;
  assert.equal(kept.state, 'returned'); assert.equal(kept.home, a.id);
  assert.equal(await (await fetch(f.base + kept.path)).text(), trip.text);
  const arrival = (await f.api.store.transfer(trip.id));
  assert.equal((await fetch(`${f.base}/travel/snapshot/${trip.id}/${arrival.destToken}`)).status, 404, 'the destination lost: its token is spent');
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip.id}/kept`)).body.who, a.id);
});

test('with no keep time a landed snapshot is deleted at once, as before', async t => {
  const f = await fixture(t, { config: { keepLandedMs: 0 } });
  const { a, b } = await network(f);
  const trip = await committed(f, a, b);
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip.id}/land`, {})).body.ok, true);
  assert.equal(await f.api.store.c.parts.countDocuments({ transfer: trip.id }), 0);
  assert.equal((await f.mod(b.key, `/travel/transfers/${trip.id}/kept`)).body.code, 'gone');
});
