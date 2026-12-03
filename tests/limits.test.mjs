// Rate limits per server key, a log line for every refusal a game server is told, and /v1/metrics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';

const GHOST = '76561202255230601', ROOK = '76561202255230602', WREN = '76561202255230603';

async function network(f) {
  const a = await f.api.store.addServer('Chernarus'), b = await f.api.store.addServer('Livonia');
  const id = (await f.staff('POST', '/v1/networks', { name: 'Cluster' })).body.network.id;
  await f.staff('POST', `/v1/networks/${id}/members`, { server: a.id, address: '10.0.0.1', port: 2302 });
  await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402 });
  return { id, a, b };
}
const lines = logs => logs.map(l => JSON.parse(l));

test('a server key over its request limit gets 429, logged, and other servers are not slowed', async t => {
  const logs = [];
  const f = await fixture(t, { log: l => logs.push(l), config: { limits: { perSecond: 0.001, burst: 3, chatPerMinute: 0, newPerHour: 0 } } });
  const { a, b } = await network(f);
  for (let i = 0; i < 3; i++) assert.equal((await f.mod(a.key, '/travel/beat', { maxPlayers: 60 })).status, 200);
  const over = await f.mod(a.key, '/travel/beat', { maxPlayers: 60 });
  assert.equal(over.status, 429); assert.equal(over.body.code, 'rateLimited');
  assert.equal((await f.mod(b.key, '/travel/beat', { maxPlayers: 60 })).status, 200, 'per key, not across the API');
  const refusal = lines(logs).find(l => l.code === 'rateLimited');
  assert.deepEqual({ msg: refusal.msg, route: refusal.route, server: refusal.server }, { msg: 'Refused a game server.', route: '/travel/beat', server: a.id });
});

test('global chat and new characters have their own limits, refused in the body so the mod can say so', async t => {
  const f = await fixture(t, { config: { limits: { perSecond: 0, burst: 0, chatPerMinute: 4, newPerHour: 2 } } });
  const { a, b } = await network(f);
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60 });
  assert.equal((await f.mod(a.key, '/travel/chat', { steamId: GHOST, name: 'Ghost', text: 'hello' })).body.ok, true);
  const chat = (await f.mod(a.key, '/travel/chat', { steamId: GHOST, name: 'Ghost', text: 'hello again' })).body;
  assert.equal(chat.ok, false); assert.equal(chat.code, 'rateLimited');
  assert.equal((await f.mod(b.key, '/travel/chat', { steamId: ROOK, name: 'Rook', text: 'hi' })).body.ok, true, 'per server');

  assert.equal((await f.mod(a.key, '/travel/home', { steamId: GHOST, name: 'Ghost' })).body.created, true);
  assert.equal((await f.mod(a.key, '/travel/home', { steamId: ROOK, name: 'Rook' })).body.created, true);
  const third = (await f.mod(a.key, '/travel/home', { steamId: WREN, name: 'Wren' })).body;
  assert.equal(third.ok, false); assert.equal(third.code, 'rateLimited');
  assert.equal((await f.mod(a.key, '/travel/transfers', { steamId: WREN, name: 'Wren', to: b.id })).body.code, 'rateLimited', 'a reserve that would create one too');
  assert.equal((await f.mod(a.key, '/travel/home', { steamId: GHOST, name: 'Ghost' })).body.ok, true, 'a known character is still answered');
  assert.equal((await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body.ok, true, 'and may travel');
});

test('every refusal a game server is told is one log line with ids and the code, never a Steam64 or a body', async t => {
  const logs = [];
  const f = await fixture(t, { log: l => logs.push(l) });
  const { id, a, b } = await network(f);
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60 });
  await f.staff('POST', `/v1/networks/${id}/members`, { server: b.id, address: '10.0.0.2', port: 2402, open: false });
  const r = await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id });
  assert.equal(r.body.code, 'closed');
  // An unknown transfer: the mod has always been told this one as its status number, in the body.
  assert.equal((await f.mod(a.key, '/travel/transfers/aaaaaaaaaaaaaaaaaaaaaaaa/land', {})).body.code, '404');
  assert.equal((await f.mod('hwt_' + 'q'.repeat(43), '/travel/beat', {})).status, 401);
  const got = lines(logs).filter(l => l.msg === 'Refused a game server.');
  assert.deepEqual(got.map(l => [l.route, l.code, l.server]), [['/travel/transfers', 'closed', a.id], ['/travel/transfers/{transfer}/land', '404', a.id], ['/travel/beat', 'unknownKey', '']]);
  assert.ok(got.every(l => /^[a-f0-9]{8,64}$/.test(l.requestId)));
  for (const l of logs) assert.ok(!/\d{17}/.test(l) && !l.includes('hwt_') && !l.includes('Ghost'), l);
});

test('/v1/metrics: Prometheus text behind the admin token, with no Steam64 in it', async t => {
  const f = await fixture(t);
  const { id, a, b } = await network(f);
  for (const s of [a, b]) await f.mod(s.key, '/travel/beat', { maxPlayers: 60 });
  const r = (await f.mod(a.key, '/travel/transfers', { steamId: GHOST, name: 'Ghost', to: b.id })).body;
  const text = JSON.stringify({ steamId: GHOST, version: 1, items: [] });
  await f.mod(a.key, `/travel/transfers/${r.transferId}/part`, { n: 0, data: text });
  await f.mod(a.key, `/travel/transfers/${r.transferId}/commit`, { parts: 1, length: Buffer.byteLength(text) });
  await f.mod(b.key, `/travel/transfers/${r.transferId}/land`, {});
  await f.mod(b.key, `/travel/transfers/${r.transferId}/land`, {});

  assert.equal((await fetch(`${f.base}/v1/metrics`)).status, 401);
  const res = await fetch(`${f.base}/v1/metrics`, { headers: { authorization: `Bearer ${f.config.adminToken}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
  const body = await res.text();
  assert.match(body, /^# TYPE travel_requests_total counter$/m);
  assert.match(body, /^travel_requests_total\{outcome="ok",route="\/travel\/beat"\} 2$/m);
  assert.match(body, /^travel_refusals_total\{code="claimed",route="\/travel\/transfers\/\{transfer\}\/land"\} 1$/m);
  for (const outcome of ['reserved', 'committed', 'landed']) assert.match(body, new RegExp(`^travel_trips_total\\{outcome="${outcome}"\\} 1$`, 'm'));
  assert.match(body, new RegExp(`^travel_characters\\{network="${id}",state="home"\\} 1$`, 'm'));
  assert.match(body, new RegExp(`^travel_servers_online\\{network="${id}"\\} 2$`, 'm'));
  assert.match(body, /^travel_request_seconds_count\{route="\/travel\/beat"\} 2$/m);
  assert.match(body, /^travel_queue_depth 0$/m);
  assert.match(body, /^travel_transactions [01]$/m);
  assert.ok(!/\d{17}/.test(body), 'no Steam64');
  assert.ok(!body.includes(r.transferId), 'no transfer id');
});
