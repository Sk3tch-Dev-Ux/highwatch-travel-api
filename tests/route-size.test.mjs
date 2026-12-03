// A route is one row of the departures board, one RPC string the game delivers whole only up to 1023 bytes. The
// mod leaves a row over 1000 bytes off the board (0.8.0, HW-NET-01); the API refuses a route over 900 when it is
// saved, by the owner or by in-game admin, and a server name that would push a route to it over.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { BOARD_ROW_MAX, boardRowBytes } from '../src/store.mjs';

async function network(f) {
  const a = await f.api.store.addServer('Chernarus'), b = await f.api.store.addServer('Livonia');
  const id = (await f.staff('POST', '/v1/networks', { name: 'Board' })).body.network.id;
  await f.staff('POST', `/v1/networks/${id}/members`, { server: a.id, address: '10.0.0.1', port: 2302, label: 'Chernarus' });
  await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402, label: 'Livonia' });
  return { id, a, b };
}

// Eight 64-character fare classes and 40-character labels: well over a row.
const heavy = (a, b) => ({ name: 'N'.repeat(48), code: 'ABCD', from: a.id, to: b.id, terminal: { x: 12989.5, z: 10244.5, radius: 60, label: 'T'.repeat(40) }, landing: { x: 1640.5, z: 7470.5, radius: 40, label: 'L'.repeat(40) }, cost: Array.from({ length: 8 }, (_, i) => ({ type: `${'C'.repeat(63)}${i}`, count: 100 })) });

test('a route over a board row is refused when the owner saves it, and one that fits is saved', async t => {
  const f = await fixture(t);
  const { id, a, b } = await network(f);
  const big = await f.staff('POST', `/v1/networks/${id}/routes`, heavy(a, b));
  assert.equal(big.status, 400);
  assert.equal(big.body.code, 'invalid');
  assert.match(big.body.error, /bytes on the departures board, over the 900/);
  const fits = await f.staff('POST', `/v1/networks/${id}/routes`, { name: 'To Livonia', code: 'LV', from: a.id, to: b.id, terminal: { x: 12989, z: 10244, radius: 60, label: 'Berezino station' }, cost: [{ type: 'BandageDressing', count: 1 }] });
  assert.equal(fits.status, 200);
  assert.ok(boardRowBytes(fits.body.routes[0], 'Livonia', 'enoch') <= BOARD_ROW_MAX);
});

test('in-game admin gets the same refusal for a route over a board row', async t => {
  const f = await fixture(t);
  const { id, a, b } = await network(f);
  await f.staff('POST', `/v1/networks/${id}`, { inGameAdmin: true });
  const staff = { steamId: '76561202255230001', name: 'Lab' };
  const out = await f.mod(a.key, '/travel/admin', { action: 'route.save', staff, route: heavy(a, b) });
  assert.equal(out.body.ok, false);
  assert.match(out.body.error, /over the 900/);
});

test('a server name that would push a route to it over a board row is refused', async t => {
  const f = await fixture(t);
  const { id, a, b } = await network(f);
  // Just under the limit with the name Livonia.
  const body = { ...heavy(a, b), cost: [] };
  for (let n = 8; n >= 0; n--) {
    body.cost = Array.from({ length: n }, (_, i) => ({ type: `${'C'.repeat(63)}${i}`, count: 100 }));
    if (boardRowBytes({ ...body, id: 'aaaaaaaa' }, 'Livonia', '') <= BOARD_ROW_MAX - 40) break;
  }
  assert.equal((await f.staff('POST', `/v1/networks/${id}/routes`, body)).status, 200);
  const rename = await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402, label: 'L'.repeat(64) });
  assert.equal(rename.status, 400);
  assert.equal(rename.body.field, 'label');
  assert.match(rename.body.error, /Choose a shorter server name/);
  assert.equal((await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402, label: 'Livonia North' })).status, 200);
});
