// A second writer on the same database (another API process, travel-admin) cannot make a ledger reader skip a row,
// create a character twice, overwrite a trip that started meanwhile, or leave a party never shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { TravelStore, LEDGER_GAP_MS } from '../src/store.mjs';

const GHOST = '76561202255230701', ROOK = '76561202255230702';

async function network(f) {
  const a = await f.api.store.addServer('Chernarus'), b = await f.api.store.addServer('Livonia');
  const id = (await f.staff('POST', '/v1/networks', { name: 'Cluster' })).body.network.id;
  await f.staff('POST', `/v1/networks/${id}/members`, { server: a.id, address: '10.0.0.1', port: 2302 });
  await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402 });
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60, version: '0.8.0' });
  return { id, a, b };
}

test('a ledger reader stops at a row another writer has numbered but not written, and passes a hole that never fills', async t => {
  const f = await fixture(t);
  const { id, a } = await network(f);
  const store = f.api.store;
  await f.mod(a.key, '/travel/home', { steamId: GHOST, name: 'Ghost' });
  const start = (await f.mod(a.key, '/travel/inbox', { wait: 0 })).body.ledger.cursor;
  // Another writer takes the next number and has not inserted its row yet; this process writes the one after it.
  const taken = await store.next(`ledger:${id}`);
  await f.mod(a.key, '/travel/home', { steamId: ROOK, name: 'Rook' });
  const early = (await f.mod(a.key, '/travel/inbox', { wait: 0, ledgerAfter: start })).body.ledger;
  assert.deepEqual(early.changes, [], 'nothing past the hole');
  assert.equal(early.cursor, start, 'and the cursor stays before it');
  // The other writer finishes: both rows arrive in order.
  await store.c.ledger.insertOne({ _id: `${id}:${taken}`, network: id, seq: taken, steamId: GHOST, state: 'held', home: a.id, toServer: '', reason: 'held by travel-admin', at: f.clock.now });
  const both = (await f.mod(a.key, '/travel/inbox', { wait: 0, ledgerAfter: start })).body.ledger;
  assert.deepEqual(both.changes.map(c => c.steamId), [GHOST, ROOK]);
  assert.equal(both.cursor, taken + 1);
  // A writer that crashed after taking a number leaves a hole for good: passed once it is old.
  const lost = await store.next(`ledger:${id}`);
  await f.mod(a.key, '/travel/home', { steamId: '76561202255230703', name: 'Wren' });
  assert.deepEqual((await f.mod(a.key, '/travel/inbox', { wait: 0, ledgerAfter: both.cursor })).body.ledger.changes, []);
  f.clock.now += LEDGER_GAP_MS + 1000;
  const later = (await f.mod(a.key, '/travel/inbox', { wait: 0, ledgerAfter: both.cursor })).body.ledger;
  assert.equal(later.changes.length, 1); assert.equal(later.cursor, lost + 1);
});

test('two writers that both see a new character create it once', async t => {
  const f = await fixture(t);
  const { id, a } = await network(f);
  const other = await new TravelStore(f.api.db, { now: () => f.clock.now }).init();
  const server = { id: a.id, name: 'Chernarus' };
  const out = await Promise.all([f.api.store.claimHome(server, { steamId: GHOST, name: 'Ghost' }), other.claimHome(server, { steamId: GHOST, name: 'Ghost' }), other.claimHome(server, { steamId: GHOST, name: 'Ghost' })]);
  assert.equal(out.filter(x => x.created).length, 1, JSON.stringify(out));
  assert.ok(out.every(x => x.home === a.id && x.state === 'home'));
  assert.equal(await f.api.db.collection('ledger').countDocuments({ network: id, steamId: GHOST }), 1, 'one first-seen row');
});

test('a staff change never overwrites a character that changed after it was read', async t => {
  const f = await fixture(t);
  const { id, a, b } = await network(f);
  const store = f.api.store;
  await f.mod(a.key, '/travel/home', { steamId: GHOST, name: 'Ghost' });
  // travel-admin reads Ghost at home; then a trip starts on the API before its hold is written.
  const stale = await store.character(id, GHOST);
  const r = (await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body;
  const text = JSON.stringify({ steamId: GHOST, version: 1, items: [] });
  await f.mod(a.key, `/travel/transfers/${r.transferId}/part`, { n: 0, data: text });
  assert.equal((await f.mod(a.key, `/travel/transfers/${r.transferId}/commit`, { parts: 1, length: Buffer.byteLength(text) })).body.ok, true);
  const cli = await new TravelStore(f.api.db, { now: () => f.clock.now }).init();
  cli.character = async () => stale;
  await assert.rejects(cli.setState(id, GHOST, { state: 'held' }, 'travel-admin'), e => e.apiCode === 'changed');
  const now = await store.character(id, GHOST);
  assert.equal(now.state, 'transit', 'the trip stands');
});

// A character's commit writes a ledger row and a vehicle's does not, so a member and the vehicle are the pair whose
// transactions share no other document.
test('the last member and the vehicle of a party committed at once, by two writers, still show the party', async t => {
  const f = await fixture(t);
  const { a, b } = await network(f);
  const other = await new TravelStore(f.api.db, { now: () => f.clock.now }).init();
  const server = { id: a.id, name: 'Chernarus' };
  const party = (await f.mod(a.key, '/travel/groups', { members: [{ steamId: GHOST, name: 'Ghost' }], to: b.id, vehicle: true })).body;
  assert.equal(party.ok, true, JSON.stringify(party));
  const trips = [party.transfers[0], { steamId: party.vehicleId, transferId: party.vehicleTransferId }];
  const texts = trips.map(x => JSON.stringify({ steamId: x.steamId, version: 1, items: [] }));
  for (const [i, x] of trips.entries()) await f.mod(a.key, `/travel/transfers/${x.transferId}/part`, { n: 0, data: texts[i] });
  // Each writer, once it has counted the party's other transfers, waits for the other to count too (or 1.5 s, when
  // the other cannot get there before this one finishes). Without the fix both count the other as reserved.
  let waiting = [];
  const gate = () => new Promise(resolve => { waiting.push(resolve); if (waiting.length === 2) { waiting.forEach(r => r()); waiting = []; } else setTimeout(resolve, 1500); });
  for (const s of [f.api.store, other]) {
    const count = s.c.transfers.countDocuments.bind(s.c.transfers);
    let first = true;
    s.c.transfers.countDocuments = async (...args) => { const n = await count(...args); if (first && args[0]?.group) { first = false; await gate(); } return n; };
  }
  const commits = await Promise.all(trips.map((x, i) => (i ? other : f.api.store).commit(server, x.transferId, { parts: 1, length: Buffer.byteLength(texts[i]) })));
  assert.ok(commits.some(c => c.groupReady), JSON.stringify(commits));
  assert.equal((await f.mod(b.key, '/travel/inbox', { wait: 0 })).body.arrivals.length, 2);
});
