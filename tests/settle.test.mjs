// A trip's transfer, character and ledger row are one unit: a transaction on a replica set, and on a standalone
// mongod a reconciler that repairs what a crash left half written. Staff can settle a stuck trip by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { RECONCILE_GRACE_MS } from '../src/store.mjs';

const GHOST = '76561202255230101', ROOK = '76561202255230102';

async function network(f) {
  const a = await f.api.store.addServer('Chernarus'), b = await f.api.store.addServer('Livonia');
  const id = (await f.staff('POST', '/v1/networks', { name: 'Cluster' })).body.network.id;
  await f.staff('POST', `/v1/networks/${id}/members`, { server: a.id, address: '10.0.0.1', port: 2302, label: 'Chernarus' });
  await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402, label: 'Livonia' });
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { players: [], maxPlayers: 60, world: 'x', version: '0.8.0' });
  return { id, a, b };
}
// A committed solo trip from `from` to `to`.
async function trip(f, from, to, steamId) {
  const r = (await f.mod(from.key, '/travel/transfers', { steamId, name: 'Ghost', to: to.id })).body;
  assert.equal(r.ok, true, JSON.stringify(r));
  const text = JSON.stringify({ steamId, version: 1, items: [] });
  assert.equal((await f.mod(from.key, `/travel/transfers/${r.transferId}/part`, { n: 0, data: text })).body.ok, true);
  const c = (await f.mod(from.key, `/travel/transfers/${r.transferId}/commit`, { parts: 1, length: Buffer.byteLength(text, 'utf8') })).body;
  assert.equal(c.ok, true, JSON.stringify(c));
  return { id: r.transferId, text, length: Buffer.byteLength(text, 'utf8') };
}
const ledgerOf = (f, s, steamId) => f.mod(s.key, '/travel/ledger', { steamId }).then(r => r.body);

test('on a replica set a land is one transaction: a failure after the claim leaves the trip committed', async t => {
  const f = await fixture(t);
  if (!f.api.store.transactions) { t.skip('the test MongoDB is not a replica set'); return; }
  const { a, b } = await network(f);
  const tr = await trip(f, a, b, GHOST);
  const store = f.api.store, real = store.setCharacter;
  store.setCharacter = async () => { throw Object.assign(new Error('crash'), { name: 'Crash' }); };
  assert.equal((await f.mod(b.key, `/travel/transfers/${tr.id}/land`, {})).status, 503);
  store.setCharacter = real;
  assert.equal((await store.c.transfers.findOne({ _id: tr.id })).state, 'committed', 'the claim was rolled back with the rest');
  assert.equal((await ledgerOf(f, a, GHOST)).state, 'transit');
  assert.equal((await f.mod(b.key, `/travel/transfers/${tr.id}/land`, {})).body.ok, true, 'and can be claimed again');
  assert.equal((await ledgerOf(f, a, GHOST)).home, b.id);
});

test('standalone: the reconciler repairs a land that stopped after the claim, and a commit that stopped after the trip', async t => {
  const f = await fixture(t, { config: { transactions: false, reconcileMs: 0 } });
  assert.equal(f.api.store.transactions, false);
  const { a, b } = await network(f);
  const store = f.api.store;

  // A land that settled the transfer and stopped before the character moved.
  const tr = await trip(f, a, b, GHOST);
  assert.equal(await store.settleTransfer(tr.id, 'committed', { state: 'landed', settledBy: b.id }), true);
  assert.equal((await ledgerOf(f, a, GHOST)).state, 'transit', 'half settled');
  assert.equal((await f.api.reconcile()).repaired.length, 0, 'too young to touch');
  f.clock.now += RECONCILE_GRACE_MS + 1000;
  const fixed = await f.api.reconcile();
  assert.deepEqual(fixed.repaired.map(r => [r.kind, r.steamId, r.home, r.reason]), [['character', GHOST, b.id, 'arrived (repaired)']]);
  const row = await ledgerOf(f, a, GHOST);
  assert.equal(row.state, 'home'); assert.equal(row.home, b.id);
  // The mirrors hear about it: the newest ledger row says so.
  const last = await store.c.ledger.find({ steamId: GHOST }).sort({ seq: -1 }).limit(1).next();
  assert.equal(last.reason, 'arrived (repaired)');
  // And the character can travel again.
  await f.mod(b.key, '/travel/beat', { players: [], maxPlayers: 60, world: 'x', version: '0.8.0' });
  await f.mod(a.key, '/travel/beat', { players: [], maxPlayers: 60, world: 'x', version: '0.8.0' });
  assert.equal((await f.mod(b.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: a.id })).body.ok, true);

  // A commit that wrote the trip and stopped before the character went to transit.
  await f.mod(a.key, '/travel/home', { steamId: ROOK, name: 'Rook' });
  const r = (await f.mod(a.key, '/travel/transfers', { steamId: ROOK, name: 'Rook', to: b.id })).body;
  await store.c.transfers.updateOne({ _id: r.transferId }, { $set: { state: 'committed', committedAt: f.clock.now, expiresAt: f.clock.now + 900000, length: 2 } });
  assert.equal((await ledgerOf(f, a, ROOK)).state, 'home');
  f.clock.now += RECONCILE_GRACE_MS + 1000;
  const second = await f.api.reconcile();
  assert.ok(second.repaired.some(x => x.steamId === ROOK && x.reason === 'departed (repaired)'), JSON.stringify(second));
  const rook = await ledgerOf(f, a, ROOK);
  assert.equal(rook.state, 'transit'); assert.equal(rook.transfer, r.transferId);
  assert.equal((await f.api.reconcile()).repaired.length, 0, 'a second run finds nothing');
});

test('standalone: a character write whose ledger row never followed gets its row', async t => {
  const f = await fixture(t, { config: { transactions: false, reconcileMs: 0 } });
  const { id, a } = await network(f);
  const store = f.api.store;
  await store.c.characters.insertOne({ _id: `${id}:${GHOST}`, network: id, steamId: GHOST, name: 'Ghost', state: 'home', home: a.id, transfer: '', updatedAt: f.clock.now });
  f.clock.now += RECONCILE_GRACE_MS + 1000;
  const out = await f.api.reconcile();
  assert.deepEqual(out.repaired.map(r => [r.kind, r.steamId]), [['ledger', GHOST]]);
  const changes = (await f.mod(a.key, '/travel/inbox', { wait: 0, ledgerAfter: 0 })).body.ledger.changes;
  assert.deepEqual(changes.map(c => [c.steamId, c.state, c.home]), [[GHOST, 'home', a.id]]);
});

test('staff force-settle a committed trip to its source or its destination, with a reason in the audit and ledger', async t => {
  const f = await fixture(t, { config: { reconcileMs: 0 } });
  const { id, a, b } = await network(f);
  const back = await trip(f, a, b, GHOST);
  const path = tr => `/v1/networks/${id}/transfers/${tr}/settle`;
  const as = { authorization: `Bearer ${f.config.adminToken}`, 'content-type': 'application/json', 'x-travel-staff': 'Mara' };

  assert.equal((await f.staff('POST', path(back.id), { to: 'source' })).body.field, 'reason', 'a reason is required');
  assert.equal((await f.staff('POST', path(back.id), { to: 'sideways', reason: 'x' })).body.field, 'to');
  const out = await f.staff('POST', path(back.id), { to: 'source', reason: 'Livonia is gone for good' }, as);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.transfer.state, 'returned'); assert.equal(out.body.transfer.settledBy, a.id);
  assert.equal(out.body.character.state, 'home'); assert.equal(out.body.character.home, a.id);
  // The destination may no longer claim it, and is told the source has it.
  const late = (await f.mod(b.key, `/travel/transfers/${back.id}/land`, {})).body;
  assert.equal(late.code, 'claimed'); assert.equal(late.who, a.id);
  const audit = (await f.staff('GET', `/v1/networks/${id}/audit`)).body.audit;
  assert.equal(audit[0].action, 'transfer.settle'); assert.equal(audit[0].staffName, 'Mara');
  assert.equal(audit[0].detail.reason, 'Livonia is gone for good'); assert.equal(audit[0].detail.to, 'source');
  const history = (await f.staff('GET', `/v1/networks/${id}/characters/${GHOST}`)).body;
  assert.match(history.ledger[0].reason, /forced by Mara: Livonia is gone for good/);
  assert.equal((await f.staff('POST', path(back.id), { to: 'source', reason: 'again' })).body.code, 'settled');

  // To the destination: landed there.
  const there = await trip(f, a, b, ROOK);
  const landed = (await f.staff('POST', path(there.id), { to: 'destination', reason: 'staff saw it built' })).body;
  assert.equal(landed.transfer.state, 'landed'); assert.equal(landed.character.home, b.id);

  // A reserved trip only goes back to its source.
  const r = (await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body;
  assert.equal((await f.staff('POST', path(r.transferId), { to: 'destination', reason: 'x' })).body.code, 'notCommitted');
  assert.equal((await f.staff('POST', path(r.transferId), { to: 'source', reason: 'player gave up' })).body.transfer.state, 'cancelled');
  // A trip of another network is unknown here.
  const other = (await f.staff('POST', '/v1/networks', { name: 'Other' })).body.network.id;
  assert.equal((await f.staff('POST', `/v1/networks/${other}/transfers/${there.id}/settle`, { to: 'source', reason: 'x' })).status, 404);
});

test('a trip that settled but left its character in transit can be put right by force-settle or by staff', async t => {
  const f = await fixture(t, { config: { transactions: false, reconcileMs: 0 } });
  const { id, a, b } = await network(f);
  const tr = await trip(f, a, b, GHOST);
  await f.api.store.settleTransfer(tr.id, 'committed', { state: 'landed', settledBy: b.id });
  // It landed on the destination, so it cannot be put on the source.
  assert.equal((await f.staff('POST', `/v1/networks/${id}/transfers/${tr.id}/settle`, { to: 'source', reason: 'x' })).body.code, 'settled');
  const ok = (await f.staff('POST', `/v1/networks/${id}/transfers/${tr.id}/settle`, { to: 'destination', reason: 'repair' })).body;
  assert.equal(ok.character.state, 'home'); assert.equal(ok.character.home, b.id);
  assert.equal(ok.transfer.state, 'landed', 'the trip itself is not changed');

  // setState also accepts a character in transit on a trip that is no longer live.
  const two = await trip(f, b, a, GHOST);
  await f.api.store.settleTransfer(two.id, 'committed', { state: 'landed', settledBy: a.id });
  const set = await f.staff('POST', `/v1/networks/${id}/characters/${GHOST}`, { state: 'home', home: a.id });
  assert.equal(set.status, 200, JSON.stringify(set.body)); assert.equal(set.body.home, a.id);
  // But not one on a live trip.
  const three = await trip(f, a, b, GHOST);
  assert.ok(three.id);
  assert.equal((await f.staff('POST', `/v1/networks/${id}/characters/${GHOST}`, { state: 'held' })).body.code, 'transit');
});
