// Writes that decide where a character is wait for the journal (and a majority on a replica set): an acknowledged
// land must survive a mongod crash or a power cut. Read from the commands the driver really sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createApi } from '../src/server.mjs';
import { MONGO_URL, BASE } from './fixture.mjs';

const GHOST = '76561202255230401';
const DECIDING = new Set(['transfers', 'characters', 'ledger', 'held', 'audit', 'counters']);
const WRITES = new Set(['insert', 'update', 'findAndModify']);

async function run(t, transactions) {
  const client = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 5000, monitorCommands: true });
  await client.connect();
  const dbName = `travel_test_${randomBytes(6).toString('hex')}`;
  const sent = [];
  client.on('commandStarted', e => { if (e.databaseName === dbName || e.commandName === 'commitTransaction') sent.push(e); });
  const config = { mongoUrl: MONGO_URL, dbName, adminToken: randomBytes(32).toString('base64url'), host: '127.0.0.1', port: 0, trustProxy: false, reconcileMs: 0, transactions };
  const clock = { now: BASE };
  const api = await createApi(config, { now: () => clock.now, client });
  const { port } = await api.listen(0, '127.0.0.1');
  t.after(async () => { await api.close(); await client.db(dbName).dropDatabase(); await client.close(); });
  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${config.adminToken}`, 'content-type': 'application/json' };
  const staff = (method, route, body) => fetch(base + route, { method, headers: auth, body: JSON.stringify(body) }).then(r => r.json());
  const mod = (key, route, body = {}) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey: key, ...body }) }).then(r => r.json());
  const a = await api.store.addServer('Chernarus'), b = await api.store.addServer('Livonia');
  const id = (await staff('POST', '/v1/networks', { name: 'Cluster' })).network.id;
  await staff('POST', `/v1/networks/${id}/members`, { server: a.id, address: '10.0.0.1', port: 2302 });
  await staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402 });
  for (const s of [a, b]) await mod(s.key, '/travel/beat', { maxPlayers: 60, version: '0.8.0' });
  sent.length = 0;
  const r = await mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id });
  const text = JSON.stringify({ steamId: GHOST, version: 1, items: [] });
  await mod(a.key, `/travel/transfers/${r.transferId}/part`, { n: 0, data: text });
  assert.equal((await mod(a.key, `/travel/transfers/${r.transferId}/commit`, { parts: 1, length: Buffer.byteLength(text) })).ok, true);
  assert.equal((await mod(b.key, `/travel/transfers/${r.transferId}/land`, { held: ['Unknown_Class'] })).ok, true);
  return { api, sent };
}

test('outside a transaction, every write that decides where a character is waits for the journal', async t => {
  const { sent } = await run(t, false);
  const writes = sent.filter(e => WRITES.has(e.commandName) && DECIDING.has(e.command[e.commandName]));
  assert.ok(writes.length >= 8, `reserve, commit, land and their ledger rows were seen (${writes.length})`);
  for (const e of writes) assert.equal(e.command.writeConcern?.j, true, `${e.commandName} ${e.command[e.commandName]} without the journal`);
});

test('on a replica set the trip commits in transactions that wait for a majority and the journal', async t => {
  const { api, sent } = await run(t, 'auto');
  if (!api.store.transactions) { t.skip('the test MongoDB is not a replica set'); return; }
  const commits = sent.filter(e => e.commandName === 'commitTransaction');
  assert.ok(commits.length >= 3, `reserve, commit and land each commit a transaction (${commits.length})`);
  for (const e of commits) assert.deepEqual({ w: e.command.writeConcern?.w, j: e.command.writeConcern?.j }, { w: 'majority', j: true });
  const writes = sent.filter(e => WRITES.has(e.commandName) && DECIDING.has(e.command[e.commandName]));
  for (const e of writes) assert.ok(e.command.txnNumber !== undefined || e.command.writeConcern?.j === true, `${e.commandName} ${e.command[e.commandName]} neither in a transaction nor journaled`);
});
