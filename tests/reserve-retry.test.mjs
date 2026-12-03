// A reserve whose answer was lost is sent again by the mod. The same trip from the same server answers the same
// reservation, emptied of parts, instead of "already travelling" for five minutes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { RESERVE_MS } from '../src/store.mjs';

const GHOST = '76561202255230201', TWO = '76561202255230202', THREE = '76561202255230203';

async function network(f) {
  const a = await f.api.store.addServer('Chernarus'), b = await f.api.store.addServer('Livonia'), c = await f.api.store.addServer('Sakhal');
  const id = (await f.staff('POST', '/v1/networks', { name: 'Cluster' })).body.network.id;
  for (const [s, port] of [[a, 2302], [b, 2402], [c, 2502]]) await f.staff('POST', `/v1/networks/${id}/members`, { server: s.id, address: '10.0.0.1', port, label: s.name });
  for (const s of [a, b, c]) await f.mod(s.key, '/travel/beat', { players: [], maxPlayers: 60, world: 'x', version: '0.8.0' });
  return { id, a, b, c };
}

test('a repeated solo reserve answers the same reservation, emptied of parts, and the trip then commits', async t => {
  const f = await fixture(t);
  const { a, b, c } = await network(f);
  const first = (await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body;
  assert.equal(first.ok, true);
  // A part from an attempt the mod gave up on.
  assert.equal((await f.mod(a.key, `/travel/transfers/${first.transferId}/part`, { n: 3, data: 'stale' })).body.ok, true);
  f.clock.now += 60000;
  const again = (await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body;
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.transferId, first.transferId, 'the same reservation');
  assert.deepEqual(Object.keys(again).sort(), Object.keys(first).sort(), 'the same answer shape a 0.8 mod reads');
  assert.equal(Date.parse(again.expiresAt), f.clock.now + RESERVE_MS, 'with its full time again');
  assert.equal(await f.api.store.c.parts.countDocuments({ transfer: first.transferId }), 0, 'and no stale part');
  const text = JSON.stringify({ steamId: GHOST, version: 1, items: [] });
  await f.mod(a.key, `/travel/transfers/${again.transferId}/part`, { n: 0, data: text });
  assert.equal((await f.mod(a.key, `/travel/transfers/${again.transferId}/commit`, { parts: 1, length: Buffer.byteLength(text, 'utf8') })).body.ok, true);
  assert.equal(await f.api.store.c.transfers.countDocuments({}), 1, 'one trip, never two');

  // Once committed, a reserve is a new trip and the character is travelling.
  assert.equal((await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body.code, 'transit');

  // Another destination, or another source, is not a repeat.
  const other = (await f.mod(a.key, '/travel/transfers', { steamId: TWO, name: 'Two', to: b.id })).body;
  assert.equal(other.ok, true);
  assert.equal((await f.mod(a.key, '/travel/transfers', { steamId: TWO, name: 'Two', to: c.id })).body.code, 'transit');
  assert.equal((await f.mod(b.key, '/travel/transfers', { steamId: TWO, name: 'Two', to: c.id })).body.ok, false);

  // After the reservation lapsed, a reserve is a new one.
  f.clock.now += RESERVE_MS + 1000;
  for (const s of [a, b, c]) await f.mod(s.key, '/travel/beat', { players: [], maxPlayers: 60, world: 'x', version: '0.8.0' });
  const fresh = (await f.mod(a.key, '/travel/transfers', { steamId: TWO, name: 'Two', to: b.id })).body;
  assert.equal(fresh.ok, true); assert.notEqual(fresh.transferId, other.transferId);
});

test('a repeated party reserve answers the same group, with the vehicle only when asked the same way', async t => {
  const f = await fixture(t);
  const { a, b } = await network(f);
  const members = [{ steamId: GHOST, name: 'Ghost' }, { steamId: TWO, name: 'Two' }];
  const first = (await f.mod(a.key, '/travel/groups', { members, to: b.id, vehicle: true })).body;
  assert.equal(first.ok, true, JSON.stringify(first));
  const again = (await f.mod(a.key, '/travel/groups', { members: [...members].reverse(), to: b.id, vehicle: true })).body;
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.group, first.group);
  assert.equal(again.vehicleTransferId, first.vehicleTransferId);
  assert.deepEqual(Object.keys(again).sort(), Object.keys(first).sort());
  const ids = list => Object.fromEntries(list.map(x => [x.steamId, x.transferId]));
  assert.deepEqual(ids(again.transfers), ids(first.transfers));
  // Without the vehicle, or with another member, it is not the same trip.
  assert.equal((await f.mod(a.key, '/travel/groups', { members, to: b.id })).body.code, 'transit');
  assert.equal((await f.mod(a.key, '/travel/groups', { members: [...members, { steamId: THREE, name: 'Three' }], to: b.id, vehicle: true })).body.code, 'transit');
  // A solo reserve of a party member is not a repeat either.
  assert.equal((await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body.code, 'transit');
  // Once one member committed, the party is on its way and a reserve is refused.
  const text = JSON.stringify({ steamId: GHOST, version: 1, items: [] });
  await f.mod(a.key, `/travel/transfers/${ids(first.transfers)[GHOST]}/part`, { n: 0, data: text });
  assert.equal((await f.mod(a.key, `/travel/transfers/${ids(first.transfers)[GHOST]}/commit`, { parts: 1, length: Buffer.byteLength(text, 'utf8') })).body.ok, true);
  assert.equal((await f.mod(a.key, '/travel/groups', { members, to: b.id, vehicle: true })).body.ok, false);
});
