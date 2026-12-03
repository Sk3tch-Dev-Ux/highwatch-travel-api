// A game server's start: the whole ledger a page at a time (the old unpaged answer still works), the tail after a
// cursor in bounded answers, the indexes the hot reads need, and retention that never touches what is still in use.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { KEEP_TRANSFERS_MS, KEEP_LANDED_MS } from '../src/store.mjs';

const ids = Array.from({ length: 5 }, (_, i) => `7656120225523090${i}`);

async function network(f) {
  const a = await f.api.store.addServer('Chernarus'), b = await f.api.store.addServer('Livonia');
  const id = (await f.staff('POST', '/v1/networks', { name: 'Cluster' })).body.network.id;
  await f.staff('POST', `/v1/networks/${id}/members`, { server: a.id, address: '10.0.0.1', port: 2302 });
  await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402 });
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60, version: '0.8.0' });
  return { id, a, b };
}
async function committed(f, a, b, steamId) {
  const r = (await f.mod(a.key, '/travel/transfers', { steamId, name: 'P', to: b.id })).body;
  const text = JSON.stringify({ steamId, version: 1, items: [] });
  await f.mod(a.key, `/travel/transfers/${r.transferId}/part`, { n: 0, data: text });
  assert.equal((await f.mod(a.key, `/travel/transfers/${r.transferId}/commit`, { parts: 1, length: Buffer.byteLength(text) })).body.ok, true);
  return r.transferId;
}

test('the ledger in pages matches the unpaged answer, with the destination of a character in transit', async t => {
  const f = await fixture(t);
  const { a, b } = await network(f);
  for (const s of ids) await f.mod(a.key, '/travel/home', { steamId: s, name: 'P' });
  await committed(f, a, b, ids[2]);
  const full = (await f.mod(b.key, '/travel/inbox', { wait: 0 })).body.ledger;
  assert.equal(full.full, true);
  const pages = [];
  let from = '', first = null;
  for (let i = 0; i < 10; i++) {
    const page = (await f.mod(b.key, '/travel/ledger/page', { from, limit: 2 })).body;
    assert.equal(page.ok, true, JSON.stringify(page));
    first ??= page.cursor;
    pages.push(page);
    if (!page.more) break;
    from = page.next;
  }
  assert.deepEqual(pages.map(p => p.changes.length), [2, 2, 1]);
  assert.deepEqual(pages.map(p => p.more), [true, true, false]);
  assert.equal(first, full.cursor);
  const byId = list => Object.fromEntries(list.map(c => [c.steamId, c]));
  assert.deepEqual(byId(pages.flatMap(p => p.changes)), byId(full.changes));
  assert.equal(byId(full.changes)[ids[2]].to, b.id);
  assert.equal((await f.mod(b.key, '/travel/ledger/page', { limit: 5000 })).body.code, '400');
  assert.equal((await f.mod(b.key, '/travel/ledger/page', { from: 'x' })).body.code, '400');
});

test('the tail after a cursor comes in bounded answers, and the next answer goes on from the cursor', async t => {
  const f = await fixture(t);
  const { id, a } = await network(f);
  const start = (await f.mod(a.key, '/travel/inbox', { wait: 0 })).body.ledger.cursor;
  const rows = Array.from({ length: 2100 }, (_, i) => ({ _id: `${id}:${start + 1 + i}`, network: id, seq: start + 1 + i, steamId: ids[i % 5], state: 'home', home: a.id, toServer: '', reason: 'seed', at: f.clock.now }));
  await f.api.db.collection('ledger').insertMany(rows);
  const one = (await f.mod(a.key, '/travel/inbox', { wait: 0, ledgerAfter: start })).body.ledger;
  assert.equal(one.changes.length, 2000); assert.equal(one.cursor, start + 2000);
  const two = (await f.mod(a.key, '/travel/inbox', { wait: 0, ledgerAfter: one.cursor })).body.ledger;
  assert.equal(two.changes.length, 100); assert.equal(two.cursor, start + 2100);
});

test('the indexes the cooldown, the overview and the reconciler read are made', async t => {
  const f = await fixture(t);
  const keys = async name => (await f.api.db.collection(name).listIndexes().toArray()).map(i => JSON.stringify(i.key));
  const transfers = await keys('transfers');
  for (const k of [{ network: 1, steamId: 1, committedAt: -1 }, { network: 1, state: 1, createdAt: 1 }, { state: 1, settledAt: 1 }]) assert.ok(transfers.includes(JSON.stringify(k)), JSON.stringify(k));
  assert.ok((await keys('characters')).includes(JSON.stringify({ network: 1, state: 1 })));
  // The quote's last departure uses its index.
  const plan = await f.api.db.collection('transfers').find({ network: 'n', steamId: ids[0], committedAt: { $gt: 0 } }).sort({ committedAt: -1 }).limit(1).explain();
  assert.match(JSON.stringify(plan.queryPlanner.winningPlan), /network_1_steamId_1_committedAt_-1/);
});

test('retention removes old settled trips and stray parts, never a live, held, kept or pointed-at trip, nor the ledger', async t => {
  const f = await fixture(t);
  const { id, a, b } = await network(f);
  const store = f.api.store;
  const landed = await committed(f, a, b, ids[0]);
  assert.equal((await f.mod(b.key, `/travel/transfers/${landed}/land`, {})).body.ok, true);
  const live = await committed(f, b, a, ids[1]);
  // A stray part of a transfer that no longer exists.
  await store.c.parts.insertOne({ _id: 'gone:0', transfer: 'gone', n: 0, body: 'x' });
  const ledgerBefore = await store.c.ledger.countDocuments({});

  // Still within the kept day: nothing goes.
  assert.deepEqual(await store.prune(), { transfers: 0, parts: 1 });
  assert.ok(await store.c.transfers.findOne({ _id: landed }));

  // Past the kept day and the retention: the landed trip and its parts go; the live one stays.
  f.clock.now += KEEP_LANDED_MS + KEEP_TRANSFERS_MS + 1000;
  await store.pruneKept();
  const out = await store.prune();
  assert.equal(out.transfers, 1);
  assert.equal(await store.c.transfers.findOne({ _id: landed }), null);
  assert.ok(await store.c.transfers.findOne({ _id: live }), 'a live trip is never pruned');
  assert.equal(await store.c.parts.countDocuments({ transfer: live }), 1, 'nor its snapshot');
  assert.equal(await store.c.ledger.countDocuments({}), ledgerBefore, 'nor the ledger');
  const history = (await f.staff('GET', `/v1/networks/${id}/characters/${ids[0]}`)).body;
  assert.equal(history.character.home, b.id);
});

test('retention of 0 keeps settled trips for ever', async t => {
  const f = await fixture(t, { config: { keepTransfersMs: 0, keepLandedMs: 0 } });
  const { a, b } = await network(f);
  const landed = await committed(f, a, b, ids[0]);
  await f.mod(b.key, `/travel/transfers/${landed}/land`, {});
  f.clock.now += 10 * KEEP_TRANSFERS_MS;
  assert.deepEqual(await f.api.store.prune(), { transfers: 0, parts: 0 });
  assert.ok(await f.api.store.c.transfers.findOne({ _id: landed }));
});
