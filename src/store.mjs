// Copyright (c) 2026 Highwatch. Source-available, not open source: see LICENSE.
// The Highwatch Travel store: one character across a network of DayZ servers, kept in MongoDB.
//
// The ledger owns every character. Each character in a network has one record that says where it lives: home on
// one server, in transit between two, or held by staff. A server may only build a character the ledger gives it,
// and a stored snapshot can be claimed exactly once. That one rule stops duplicated and lost characters, whatever
// order crashes and reconnects happen in. The protocol is in docs/api.md.
//
// How the rule holds on MongoDB:
// - Every state change of a transfer or a character is one conditional update (`{_id, state: 'committed'}` and so
//   on). Of two callers, exactly one sees modifiedCount 1; the other is refused and must not build the character.
// - A unique partial index on transfers {network, steamId} where `live` is true allows one live trip per character.
// - A change of where a character is (the transfer, the character and its ledger row) is one transaction when
//   MongoDB is a replica set (a single-node one is enough, docs/mongodb-setup.md). A crash then leaves all of it or
//   none. On a standalone mongod there are no transactions: the writes go in turn, and reconcile() repairs a trip a
//   crash left half settled, at start and every minute.
// - Inside this process every write runs through `serial()`, so reads that decide a write never interleave with
//   another write here.
// - Another writer (a second process, travel-admin) is safe too: a character write is conditional on what it read
//   (`expect` in setCharacter), and a ledger reader stops at a sequence number that is taken but not yet written
//   (ledgerAfter), so its cursor never skips a row.
// Run one API process per database all the same. Long-polls wait in memory, and a wake reaches only this process.

import { createHash, randomBytes } from 'node:crypto';

const STEAM64 = /^\d{17}$/;
export const SERVER_ID = /^[a-f0-9]{16}$/;
export const NETWORK_ID = /^[a-f0-9]{16}$/;
export const TRANSFER_ID = /^[a-f0-9]{24}$/;
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const SERVER_KEY = /^hwt_[A-Za-z0-9_-]{43}$/;
const ADDRESS = /^[A-Za-z0-9.-]{1,253}$/;
// Snapshot parts. A part is a plain JSON string field; 128 parts of 32 KB is a 4 MB character, about ten times a
// full kit. The mod sends far smaller parts (an Enforce string built by appending stops at 8191 bytes).
export const PART_CHARS = 32768;
export const PARTS_MAX = 128;
// A reservation the source never commits (it crashed, the player logged out) lapses after this.
export const RESERVE_MS = 5 * 60000;
// A committed snapshot waits this long for the destination. After it, the source may take the character back.
export const TRANSIT_MS = 15 * 60000;
// A server whose last beat is older than this is offline for routing.
export const BEAT_STALE_MS = 90000;
// Long-poll: the inbox answers at once when it has something, else after this long.
export const WAIT_MAX_MS = 20000;
const QUEUE_KEEP_MS = 3600000;
// The ledger rows one inbox answer carries after a cursor; the mod asks again from the cursor it is given.
const LEDGER_TAIL_MAX = 2000;
// A page of POST /travel/ledger/page.
const LEDGER_PAGE = 500;
const LEDGER_PAGE_MAX = 2000;
// Retention (prune): settled trips and their parts after KEEP_TRANSFERS_MS; 0 keeps them for ever. The ledger is
// never pruned.
export const KEEP_TRANSFERS_MS = 180 * 86400000;
const PRUNE_BATCH = 1000;
const SETTLED = ['landed', 'returned', 'cancelled', 'lapsed'];
const CHAT_CHARS = 256;
const ROUTE_ID = /^[a-f0-9]{8}$/;
const CLASS_NAME = /^[A-Za-z0-9_]{1,64}$/;
const HOURS = /^(\d{1,2})-(\d{1,2})$/;
const ROUTE_CODE = /^[A-Z0-9]{2,4}$/;
// Mods before 0.3.0 read routes and landing zones into classes without `code` and `label`, so they never get them.
const LABELS_FROM = [0, 3, 0];
// Mods from 0.5.0 charge a route's money fare (Expansion Market) and carry the ATM balance.
const MONEY_FROM = [0, 5, 0];
// Mods from 0.6.0 travel as a party, and with a vehicle (`/travel/groups`).
const GROUPS_FROM = [0, 6, 0];
export const PARTY_MAX = 4;
const MONEY_MAX = 10000000;
export const ROUTES_MAX = 64;
// A route is one row of the departures board, sent to the player as one JSON string. The game delivers an RPC string
// whole only up to 1023 bytes, and the mod (0.8.0 on, HwTravelAsks.HW_PIECE_MAX) leaves a row over 1000 bytes off
// the board. A route is refused here above 900 bytes, which leaves room for the numbers the mod fills in per player.
export const BOARD_ROW_MAX = 900;
const HELD_MAX = 200;
const LIVE = ['reserved', 'committed'];
// The reconciler leaves a disagreement alone until it is this old, so it never races a write still on its way (from
// another process, or the travel-admin CLI).
export const RECONCILE_GRACE_MS = 30000;
// How far back the first reconcile after a start looks for a character write with no ledger row.
const RECONCILE_LOOKBACK_MS = 24 * 3600000;
const RECONCILE_BATCH = 2000;
const REASON_CHARS = 200;
// After a restore the queue counter jumps this far, past any cursor a game server saved before it. Mods read the
// cursor as a 32-bit int, so the jump is large for a night's chat and small against that range.
const QUEUE_JUMP = 1000000;
// setCharacter's `expect` for a record that must not exist yet.
export const NEW = Symbol('new character');
// A ledger reader stops at a missing sequence number (a row another writer has taken a number for and not yet
// inserted), so its cursor never passes a row it has not seen. A hole older than this is a writer that crashed between
// the two steps, and is passed.
export const LEDGER_GAP_MS = 10000;
// A landed trip's snapshot is kept this long for the server that won the claim, for crash repair (`kept`).
export const KEEP_LANDED_MS = 24 * 3600000;

const str = v => typeof v === 'string' ? v : '';
const iso = v => v === null || v === undefined ? '' : new Date(v).toISOString();
export const failure = (status, message, code = '', who = '') => Object.assign(new Error(message), { status, code, who });
// A refusal with a stable code for the owner API (`apiCode`) and, for a bad field, which one. `code` stays empty, so the
// mod keeps seeing exactly what it always did (the status number) and nothing on its wire changes.
export const refuse = (status, message, apiCode, field = '') => Object.assign(failure(status, message), { apiCode, field });
const token = () => randomBytes(32).toString('base64url');
const clean = (v, max) => str(v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const atLeast = (version, min) => { const v = str(version).split('.').map(n => Number.parseInt(n, 10) || 0); for (let i = 0; i < min.length; i++) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i]; return true; };
// The UTF-8 bytes of a route as the mod writes it on the departures board (HwTravelBoardRoute, its keys in that
// order), with the destination's name and world, and the per-player numbers at their widest.
export const boardRowBytes = (r, toName = '', toWorld = '') => {
  const area = z => ({ x: z?.x ?? 0, z: z?.z ?? 0, radius: z?.radius ?? 0, label: z?.label ?? '' });
  const row = { id: r.id, code: r.code ?? '', name: r.name, to: r.to, toName, toWorld, online: false, open: false, players: 1000, slots: 1000, enabled: false, here: false, distanceM: 99999, terminal: area(r.terminal), landing: area(r.landing), cost: (r.cost ?? []).map(c => ({ type: c.type, count: c.count })), money: r.money ?? 0, moneyFromAtm: false, maxWeightKg: r.maxWeightKg ?? 0, hours: r.hours ?? '', cooldownMin: r.cooldownMin ?? 0, waitSeconds: r.waitSeconds ?? 0, cooldownLeftSec: 604800, vehicles: false };
  return Buffer.byteLength(JSON.stringify(row), 'utf8');
};
const tooBig = bytes => `This route is ${bytes} bytes on the departures board, over the ${BOARD_ROW_MAX} one row can carry. Shorten its name, its zone labels or its fare classes.`;
export const hashKey = key => createHash('sha256').update(str(key)).digest('hex');
const charId = (network, steamId) => `${network}:${steamId}`;

export class TravelStore {
  // `transactions`: 'auto' uses them when MongoDB can (a replica set or mongos); false never does (tests of the
  // standalone path). `client` is the MongoClient a transaction's session comes from.
  constructor(db, { now = Date.now, client = null, transactions = 'auto', keepLandedMs = KEEP_LANDED_MS, keepTransfersMs = KEEP_TRANSFERS_MS, keepQueueMs = QUEUE_KEEP_MS } = {}) {
    this.keepTransfersMs = keepTransfersMs;
    this.keepQueueMs = keepQueueMs;
    this.db = db; this.now = now;
    this.keepLandedMs = keepLandedMs;
    this.client = client ?? db?.client ?? null;
    this.wantTransactions = transactions;
    this.transactions = false;
    this.replicaSet = '';
    this.reconciledAt = 0;
    const c = name => db.collection(name);
    this.c = { servers: c('servers'), networks: c('networks'), members: c('members'), characters: c('characters'), ledger: c('ledger'), transfers: c('transfers'), parts: c('parts'), queue: c('queue'), routes: c('routes'), held: c('held'), counters: c('counters'), audit: c('audit') };
    // server id -> set of resolvers waiting on its inbox.
    this.waiters = new Map();
    this.tail = Promise.resolve();
    // Jobs waiting in the write queue, for /v1/metrics.
    this.pending = 0;
    // Set by the server: counters (src/metrics.mjs) and the cap on new characters per server.
    this.metrics = null;
    this.limitNew = null;
  }
  bump(outcome) { this.metrics?.inc('travel_trips_total', { outcome }); }
  // A cap on the characters one server may create in an hour, so a buggy mod or a stolen key cannot fill the ledger
  // with Steam64 ids nobody plays.
  allowNew(serverId, n = 1) { if (n > 0 && this.limitNew && !this.limitNew(serverId, n)) throw failure(409, 'This server made too many new characters in the last hour. Try again later.', 'rateLimited'); }

  // One write at a time in this process: see the header.
  serial(fn) { this.pending += 1; const run = this.tail.then(() => fn()).finally(() => { this.pending -= 1; }); this.tail = run.catch(() => {}); return run; }

  // Whether this MongoDB runs transactions: a replica set member (even a single node) or a mongos. A standalone
  // mongod does not.
  async detectTransactions() {
    let hello = null;
    try { hello = await this.db.command({ hello: 1 }); } catch { try { hello = await this.db.command({ isMaster: 1 }); } catch { hello = null; } }
    this.replicaSet = typeof hello?.setName === 'string' ? hello.setName : '';
    const capable = !!hello && (!!this.replicaSet || hello.msg === 'isdbgrid') && Number.isFinite(hello.logicalSessionTimeoutMinutes);
    this.transactions = this.wantTransactions !== false && capable && typeof this.client?.startSession === 'function';
    return this.transactions;
  }

  // A transaction cannot create a collection on every MongoDB version, so the ones it writes exist beforehand.
  async ensureCollections() {
    let have;
    try { have = new Set((await this.db.listCollections({}, { nameOnly: true }).toArray()).map(x => x.name)); } catch { return; }
    for (const name of Object.keys(this.c)) {
      if (have.has(name)) continue;
      try { await this.db.createCollection(name); } catch (error) { if (error?.code !== 48) throw error; }
    }
  }

  // One change of where a character is, as one unit. On a replica set `fn` runs in a transaction (and may run again
  // when MongoDB asks for a retry), so it writes only through `tx` and leaves waking inboxes to `tx.wakes`, which go
  // out once the transaction is committed. On a standalone mongod `fn` runs once, write by write.
  async atomic(fn) {
    const tx = { session: undefined, wakes: new Set() };
    if (!this.transactions) { const out = await fn(tx); this.flush(tx); return out; }
    const session = this.client.startSession();
    try {
      const out = await session.withTransaction(async s => { tx.session = s; tx.wakes.clear(); return fn(tx); }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority', j: true } });
      this.flush(tx);
      return out;
    } finally { await session.endSession(); }
  }
  flush(tx) { for (const s of tx.wakes) this.wake(s); tx.wakes.clear(); }
  // Options for one operation that is part of `tx`.
  o(tx, extra = {}) { return tx?.session ? { ...extra, session: tx.session } : extra; }
  // The same for a write that decides where a character is (a claim, a commit, a settle, a ledger row): outside a
  // transaction it waits for the journal, and on a replica set for a majority, so an acknowledged land survives a
  // mongod crash or a power cut. Inside a transaction the commit carries that write concern (atomic).
  w(tx, extra = {}) { return tx?.session ? { ...extra, session: tx.session } : { ...extra, writeConcern: this.durable() }; }
  durable() { return this.replicaSet ? { w: 'majority', j: true } : { w: 1, j: true }; }

  async init() {
    const { c } = this;
    await this.ensureCollections();
    await Promise.all([
      c.servers.createIndex({ keyHash: 1 }, { unique: true }),
      c.members.createIndex({ network: 1 }),
      c.characters.createIndex({ network: 1, updatedAt: -1 }),
      c.characters.createIndex({ network: 1, state: 1 }),
      c.transfers.createIndex({ network: 1, state: 1, createdAt: 1 }),
      c.ledger.createIndex({ network: 1, seq: 1 }, { unique: true }),
      c.ledger.createIndex({ network: 1, steamId: 1, seq: -1 }),
      c.transfers.createIndex({ network: 1, steamId: 1 }, { unique: true, partialFilterExpression: { live: true }, name: 'one_live_trip' }),
      c.transfers.createIndex({ network: 1, steamId: 1, createdAt: -1 }),
      c.transfers.createIndex({ toServer: 1, state: 1 }),
      c.transfers.createIndex({ fromServer: 1, state: 1, expiresAt: 1 }),
      c.transfers.createIndex({ state: 1, expiresAt: 1 }),
      c.transfers.createIndex({ network: 1, steamId: 1, committedAt: -1 }),
      c.transfers.createIndex({ state: 1, settledAt: 1 }),
      c.transfers.createIndex({ group: 1 }, { partialFilterExpression: { group: { $type: 'string' } } }),
      c.transfers.createIndex({ keptUntil: 1 }, { partialFilterExpression: { keptUntil: { $type: 'number' } } }),
      c.parts.createIndex({ transfer: 1, n: 1 }, { unique: true }),
      c.queue.createIndex({ server: 1, _id: 1 }),
      c.queue.createIndex({ at: 1 }),
      c.routes.createIndex({ network: 1, createdAt: 1 }),
      c.held.createIndex({ network: 1, steamId: 1, _id: -1 }),
      c.audit.createIndex({ network: 1, at: -1 }),
    ]);
    await this.detectTransactions();
    return this;
  }

  async next(name, tx = null) { const d = await this.c.counters.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, this.w(tx, { upsert: true, returnDocument: 'after' })); return d.seq; }

  // --- servers and their keys -------------------------------------------------------------------------
  // A server key is shown once, when the server is added or its key rotated. Only its SHA-256 is stored.
  async addServer(name) {
    const label = clean(name, 64);
    if (!label) throw refuse(400, 'Name the server.', 'invalid', 'name');
    const id = randomBytes(8).toString('hex'), key = `hwt_${token()}`;
    await this.c.servers.insertOne({ _id: id, name: label, keyHash: hashKey(key), createdAt: this.now() });
    return { id, name: label, key };
  }
  async rotateKey(id) {
    const key = `hwt_${token()}`;
    const r = await this.c.servers.updateOne({ _id: str(id) }, { $set: { keyHash: hashKey(key) } });
    if (!r.matchedCount) throw refuse(404, 'Unknown server.', 'unknownServer');
    return { id, key };
  }
  async removeServer(id) {
    if (await this.c.members.findOne({ _id: str(id) })) throw refuse(409, 'Remove the server from its network first.', 'member');
    const r = await this.c.servers.deleteOne({ _id: str(id) });
    if (!r.deletedCount) throw refuse(404, 'Unknown server.', 'unknownServer');
  }
  async servers() { return (await this.c.servers.find({}, { projection: { keyHash: 0 } }).sort({ name: 1 }).toArray()).map(s => ({ id: s._id, name: s.name, createdAt: iso(s.createdAt) })); }
  async serverByKey(key) { if (!SERVER_KEY.test(str(key))) return null; const s = await this.c.servers.findOne({ keyHash: hashKey(key) }); return s ? { id: s._id, name: s.name } : null; }
  async serverRecord(id) { const s = SERVER_ID.test(str(id)) ? await this.c.servers.findOne({ _id: id }) : null; if (!s) throw refuse(404, 'Unknown server.', 'unknownServer', 'server'); return s; }

  // --- routes ----------------------------------------------------------------------------------------
  // A route is how a player travels on their own: from one server to another, from an optional terminal zone,
  // to an optional landing zone, for a cost in items, under a weight cap, in opening hours (in-game time), with
  // a cooldown and a wait. Staff sends ignore routes. Hours are "08-20" (08:00 to 20:00) or "22-04" (overnight).
  async parseRoute(networkId, p) {
    const id = p?.id === undefined || p.id === '' ? randomBytes(4).toString('hex') : str(p.id);
    if (!ROUTE_ID.test(id)) throw refuse(400, 'Invalid route id.', 'invalid', 'id');
    const member = async s => !!(await this.c.members.findOne({ _id: s, network: networkId }));
    const from = str(p?.from), to = str(p?.to);
    if (!(await member(from)) || !(await member(to)) || from === to) throw refuse(400, 'A route goes from one member server to another.', 'invalid', from && from === to ? 'to' : 'from');
    const name = clean(p?.name, 48);
    if (!name) throw refuse(400, 'Name the route.', 'invalid', 'name');
    // A zone's label is the name players see ("Berezino station"); the screens fall back to a grid reference.
    const zone = (z, what) => {
      if (z === null || z === undefined || z === '') return null;
      const x = Number(z.x), zz = Number(z.z), radius = Number(z.radius ?? 0);
      if (![x, zz, radius].every(Number.isFinite) || x < 0 || zz < 0 || x > 40960 || zz > 40960 || radius < 0 || radius > 2000) throw refuse(400, `Invalid ${what}: x and z in metres, radius 0 to 2000.`, 'invalid', what);
      return { x, z: zz, radius, label: clean(z.label, 40) };
    };
    // The short code on the departures board ("NL"). Optional; the screens number routes without one.
    const code = str(p?.code).trim().toUpperCase();
    if (code && !ROUTE_CODE.test(code)) throw refuse(400, 'A route code is 2 to 4 letters or digits.', 'invalid', 'code');
    const cost = (Array.isArray(p?.cost) ? p.cost : []).map(c => ({ type: str(c?.type).trim(), count: Number(c?.count ?? 1) }));
    if (cost.length > 8 || cost.some(c => !CLASS_NAME.test(c.type) || !Number.isInteger(c.count) || c.count < 1 || c.count > 100)) throw refuse(400, 'A cost is up to 8 item classes, each 1 to 100 items.', 'invalid', 'cost');
    const hours = str(p?.hours).trim();
    const hm = HOURS.exec(hours);
    if (hours && (!hm || Number(hm[1]) > 23 || Number(hm[2]) > 24)) throw refuse(400, 'Hours are "08-20" in in-game time, or empty for always.', 'invalid', 'hours');
    const int = (v, min, max, what, field) => { const n = v === undefined || v === null || v === '' ? 0 : Number(v); if (!Number.isInteger(n) || n < min || n > max) throw refuse(400, `Invalid ${what}.`, 'invalid', field); return n; };
    // A fare in Expansion Market money, in the value its traders use; moneyFromAtm lets the bank pay what the player
    // does not carry.
    const money = int(p?.money, 0, MONEY_MAX, `money fare: a whole amount from 0 to ${MONEY_MAX}`, 'money');
    return { id, name, code, from, to, terminal: zone(p?.terminal, 'terminal'), landing: zone(p?.landing, 'landing'), cost, money, moneyFromAtm: money > 0 && p?.moneyFromAtm === true, vehicles: p?.vehicles === true, maxWeightKg: int(p?.maxWeightKg, 0, 1000, 'weight cap', 'maxWeightKg'), hours, cooldownMin: int(p?.cooldownMin, 0, 10080, 'cooldown', 'cooldownMin'), waitSeconds: int(p?.waitSeconds, 0, 120, 'wait', 'waitSeconds'), enabled: p?.enabled !== false };
  }
  // No zone goes out as radius 0, never null: the mod reads routes into fixed classes. With labels false (a mod
  // older than 0.3.0) the route carries no `code` and its zones no `label`, the keys that mod has no member for.
  // With money false (older than 0.5.0) it carries no `money` or `moneyFromAtm`; such a mod cannot take a money route
  // (reserve refuses it), so it never runs one for free.
  async routes(networkId, labels = true, money = true, groups = true) {
    return (await this.c.routes.find({ network: networkId }).sort({ createdAt: 1, _id: 1 }).toArray()).map(d => {
      const { code = '', money: fare = 0, moneyFromAtm = false, vehicles = false, ...rest } = d.body;
      const out = { ...rest, terminal: this.zoneOut(d.body.terminal, labels), landing: this.zoneOut(d.body.landing, labels) };
      if (labels) out.code = code;
      if (money) { out.money = fare; out.moneyFromAtm = moneyFromAtm; }
      // `vehicles`: a car may take this route (0.6.0). An older mod has no member for it and cannot send a car.
      if (groups) out.vehicles = vehicles;
      return out;
    });
  }
  zoneOut(z, labels) {
    const out = { x: z?.x ?? 0, z: z?.z ?? 0, radius: z?.radius ?? 0 };
    if (labels) out.label = z?.label ?? '';
    return out;
  }
  // Whether a member server's mod reads route codes and zone labels (its last beat said 0.3.0 or later).
  async readsLabels(serverId) { const m = await this.c.members.findOne({ _id: serverId }); return atLeast(m?.beat?.version, LABELS_FROM); }
  async readsMoney(serverId) { const m = await this.c.members.findOne({ _id: serverId }); return atLeast(m?.beat?.version, MONEY_FROM); }
  async readsGroups(serverId) { const m = await this.c.members.findOne({ _id: serverId }); return atLeast(m?.beat?.version, GROUPS_FROM); }
  async route(networkId, id) { const r = await this.c.routes.findOne({ _id: id, network: networkId }); return r ? r.body : null; }

  // --- helpers ---------------------------------------------------------------------------------------
  async membership(server) {
    const m = await this.c.members.findOne({ _id: server });
    if (!m) throw failure(409, 'This server is not in a travel network. Add it with travel-admin or the admin API first.', 'notMember');
    return m;
  }
  online(m) { return !!m.beatAt && this.now() - m.beatAt < BEAT_STALE_MS; }
  async character(network, steamId) { return await this.c.characters.findOne({ _id: charId(network, steamId) }); }
  // Writes the character and appends one ledger row, as part of `tx` (see atomic). Only ever called inside serial(),
  // so ledger rows are inserted in sequence order and a reader's cursor never jumps a row that is not written yet.
  // With `expect`, the write happens only while the record still matches it (and never creates one): false when it
  // did not, and then no ledger row is written either. `expect` NEW writes only a record that does not exist yet (a
  // first sighting), so two writers that both read "none" cannot both create it.
  async setCharacter(network, steamId, name, state, home, transfer, reason, toServer = '', tx = null, expect = null) {
    const at = this.now();
    const set = { network, steamId, state, home, transfer, updatedAt: at };
    if (expect === NEW) {
      const r = await this.c.characters.updateOne({ _id: charId(network, steamId) }, { $setOnInsert: { ...set, name: name || '' } }, this.w(tx, { upsert: true }));
      if (!r.upsertedCount) return false;
      await this.appendLedger(network, steamId, state, home, toServer, reason, at, tx);
      return true;
    }
    // A name only replaces the stored one when given; a new record without one starts with ''. (MongoDB refuses an
    // empty $setOnInsert, so it is only sent when it has something.)
    const update = { $set: set };
    if (name) set.name = name;
    else if (!expect) update.$setOnInsert = { name: '' };
    const r = await this.c.characters.updateOne({ ...(expect ?? {}), _id: charId(network, steamId) }, update, this.w(tx, { upsert: !expect }));
    if (expect && !r.matchedCount) return false;
    await this.appendLedger(network, steamId, state, home, toServer, reason, at, tx);
    return true;
  }
  // One ledger row. Every member mirrors the ledger, so each one is woken with the change.
  async appendLedger(network, steamId, state, home, toServer, reason, at, tx = null) {
    const seq = await this.next(`ledger:${network}`, tx);
    await this.c.ledger.insertOne({ _id: `${network}:${seq}`, network, seq, steamId, state, home, toServer, reason, at }, this.w(tx));
    const members = (await this.c.members.find({ network }, this.o(tx, { projection: { _id: 1 } })).toArray()).map(r => r._id);
    if (tx) for (const id of members) tx.wakes.add(id); else for (const id of members) this.wake(id);
  }
  async transfer(id, tx = null) {
    if (!TRANSFER_ID.test(str(id))) throw refuse(400, 'Invalid transfer.', 'invalid', 'transfer');
    const t = await this.c.transfers.findOne({ _id: id }, this.o(tx));
    if (!t) throw refuse(404, 'Unknown transfer.', 'unknownTransfer');
    return t;
  }
  async settleTransfer(id, fromState, set, tx = null) {
    const r = await this.c.transfers.updateOne({ _id: id, state: fromState }, { $set: { ...set, settledAt: this.now() }, $unset: { live: '', quarantined: '' } }, this.w(tx));
    return r.modifiedCount === 1;
  }
  // Reservations past their time lapse; committed transfers nobody claimed only become reclaimable (the ledger keeps
  // them in transit until a server claims them).
  async sweep() {
    const now = this.now();
    for (const t of await this.c.transfers.find({ state: 'reserved', expiresAt: { $lt: now } }, { projection: { _id: 1 } }).toArray()) {
      if (await this.atomic(async tx => { if (!(await this.settleTransfer(t._id, 'reserved', { state: 'lapsed', reason: 'not committed in time' }, tx))) return false; await this.c.parts.deleteMany({ transfer: t._id }, this.o(tx)); return true; })) this.bump('lapsed');
    }
    await this.c.queue.deleteMany({ at: { $lt: now - this.keepQueueMs } });
    await this.pruneKept();
  }
  wake(server) { const set = this.waiters.get(server); if (!set) return; this.waiters.delete(server); for (const r of set) r(); }
  async enqueue(server, kind, body) { const seq = await this.next('queue'); await this.c.queue.insertOne({ _id: seq, server, kind, body, at: this.now() }); this.wake(server); }
  async serverView(m) {
    const beat = m.beat ?? {};
    let name = m.label;
    if (!name) { const s = await this.c.servers.findOne({ _id: m._id }); name = s?.name ?? m._id; }
    return { id: m._id, name, address: m.address, port: m.port, open: !!m.open, online: this.online(m), players: Array.isArray(beat.players) ? beat.players.length : 0, slots: Number.isInteger(beat.maxPlayers) ? beat.maxPlayers : 0, world: str(beat.world), terje: str(beat.terje), modset: str(beat.modset), beatAt: iso(m.beatAt) };
  }

  // --- mod facing ------------------------------------------------------------------------------------
  // Heartbeat: who is on this server, its slots and fingerprints. Answers with the network as this server sees it.
  async beat(server, p) {
    const m = await this.membership(server.id);
    const players = (Array.isArray(p?.players) ? p.players : []).slice(0, 512).filter(x => STEAM64.test(str(x?.steamId))).map(x => ({ steamId: x.steamId, name: clean(x.name, 64) }));
    const beat = { players, maxPlayers: Number.isInteger(p?.maxPlayers) && p.maxPlayers >= 0 && p.maxPlayers <= 1000 ? p.maxPlayers : 0, world: clean(p?.world, 64), modset: clean(p?.modset, 128), terje: clean(p?.terje, 128), version: clean(p?.version, 32) };
    await this.c.members.updateOne({ _id: server.id }, { $set: { beatAt: this.now(), beat } });
    return this.network(m.network, server.id);
  }
  async network(networkId, self = '') {
    const n = await this.c.networks.findOne({ _id: networkId });
    if (!n) throw refuse(404, 'Unknown travel network.', 'unknownNetwork');
    const members = await this.c.members.find({ network: networkId }).sort({ label: 1, _id: 1 }).toArray();
    const servers = [];
    for (const m of members) servers.push({ ...(await this.serverView(m)), self: m._id === self });
    const roster = [];
    for (const m of members) {
      if (!this.online(m)) continue;
      for (const pl of m.beat?.players ?? []) roster.push({ steamId: pl.steamId, name: pl.name, server: m._id });
    }
    const groups = self === '' || await this.readsGroups(self);
    // inGameAdmin is a 0.6.0 key: an older mod reads settings into a class without it.
    const { inGameAdmin = false, ...older } = n.settings ?? {};
    const settings = groups ? { ...older, inGameAdmin } : older;
    return { network: { id: n._id, name: n.name, settings }, servers, players: roster, routes: await this.routes(networkId, self === '' || await this.readsLabels(self), self === '' || await this.readsMoney(self), groups) };
  }

  // The inbox: arrivals for this server, queued messages after its cursor and ledger changes after its ledger
  // cursor. Empty answers wait up to WAIT_MAX_MS (or `wait` ms) for something to arrive. A server asks for the
  // whole ledger with ledgerAfter -1 (or by leaving it out); 0 is a real cursor, the one an empty network has.
  async inboxNow(server, p) {
    await this.sweep();
    const m = await this.membership(server.id);
    const after = Number.isSafeInteger(p?.after) && p.after >= 0 ? p.after : 0;
    const ledgerAfter = Number.isSafeInteger(p?.ledgerAfter) && p.ledgerAfter >= 0 ? p.ledgerAfter : -1;
    const now = this.now();
    // The landing zone comes from the route; radius 0 means none, so the server's own landing points apply.
    const labels = await this.readsLabels(server.id);
    const groups = atLeast(m.beat?.version, GROUPS_FROM);
    const arrivals = [];
    // A party's transfers wait here until every one of them is committed (groupReady).
    for (const t of await this.c.transfers.find({ toServer: server.id, state: 'committed', quarantined: { $ne: true }, $or: [{ group: { $in: [null, ''] } }, { groupReady: true }] }).sort({ committedAt: 1 }).toArray()) {
      const route = t.route ? await this.route(t.network, t.route) : null;
      const a = { transferId: t._id, steamId: t.steamId, name: t.name, from: t.fromServer, expiresAt: iso(t.expiresAt), expired: t.expiresAt < now, path: `/travel/snapshot/${t._id}/${t.destToken}`, length: t.length, route: t.route ?? '', landing: this.zoneOut(route?.landing, labels) };
      // A mod older than 0.6.0 reads arrivals into a class without these keys; it is never sent a party anyway.
      if (groups) { a.group = t.group ?? ''; a.kind = t.kind ?? 'character'; }
      arrivals.push(a);
    }
    // Committed transfers this server sent that nobody claimed in time: it may take them back.
    const returns = (await this.c.transfers.find({ fromServer: server.id, state: 'committed', quarantined: { $ne: true }, expiresAt: { $lt: now } }).sort({ committedAt: 1 }).toArray())
      .map(t => ({ transferId: t._id, steamId: t.steamId, name: t.name, to: t.toServer }));
    const queue = (await this.c.queue.find({ server: server.id, _id: { $gt: after } }).sort({ _id: 1 }).limit(200).toArray()).map(r => ({ id: r._id, kind: r.kind, ...r.body }));
    const topDoc = await this.c.ledger.find({ network: m.network }).sort({ seq: -1 }).limit(1).next();
    const top = topDoc?.seq ?? 0;
    const full = ledgerAfter < 0 || ledgerAfter > top;
    let changes, ledgerCursor = ledgerAfter;
    if (full) {
      // Unpaged, as mods before the paged route read it. The destinations of characters in transit in one read.
      const all = await this.c.characters.find({ network: m.network }, { projection: { steamId: 1, state: 1, home: 1, transfer: 1 } }).toArray();
      const to = await this.destinations(all);
      changes = all.map(ch => ({ steamId: ch.steamId, state: ch.state, home: ch.home, to: to.get(ch.transfer) ?? '' }));
    } else {
      ({ changes, cursor: ledgerCursor } = await this.ledgerAfter(m.network, ledgerAfter));
    }
    return { arrivals, returns, queue, cursor: queue.length ? queue.at(-1).id : after, ledger: { full, cursor: full ? top : ledgerCursor, changes } };
  }
  // Ledger rows after a cursor, in order, up to the first hole that may still fill (see LEDGER_GAP_MS). The cursor
  // answered is the last row given, so a game server never moves past a row it did not get.
  async ledgerAfter(network, after) {
    const rows = await this.c.ledger.find({ network, seq: { $gt: after } }).sort({ seq: 1 }).limit(LEDGER_TAIL_MAX).toArray();
    const changes = [];
    let cursor = after;
    for (const r of rows) {
      if (r.seq !== cursor + 1 && !(r.at < this.now() - LEDGER_GAP_MS)) break;
      changes.push({ steamId: r.steamId, state: r.state, home: r.home, to: r.toServer });
      cursor = r.seq;
    }
    return { changes, cursor };
  }
  // transfer id -> destination, for the characters in transit among `chars`.
  async destinations(chars) {
    const ids = chars.filter(c => c.state === 'transit' && c.transfer).map(c => c.transfer);
    if (!ids.length) return new Map();
    return new Map((await this.c.transfers.find({ _id: { $in: ids } }, { projection: { toServer: 1 } }).toArray()).map(t => [t._id, t.toServer]));
  }
  // POST /travel/ledger/page: the whole ledger a page at a time, for a game server's start. Characters in Steam64
  // order after `from`. `cursor` is the ledger's newest row when the page was read: keep the cursor of the FIRST page,
  // and after the last page ask the inbox for changes after it, which covers anything that changed while paging.
  async ledgerPage(server, p) {
    const m = await this.membership(server.id);
    const from = str(p?.from);
    if (from && !STEAM64.test(from) && !/^v[a-f0-9]{24}$/.test(from)) throw refuse(400, 'from is the steamId of the last row of the page before, or empty.', 'invalid', 'from');
    const limit = p?.limit === undefined ? LEDGER_PAGE : Number(p.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > LEDGER_PAGE_MAX) throw refuse(400, `limit is 1 to ${LEDGER_PAGE_MAX}.`, 'invalid', 'limit');
    const topDoc = await this.c.ledger.find({ network: m.network }, { projection: { seq: 1 } }).sort({ seq: -1 }).limit(1).next();
    const filter = { network: m.network };
    if (from) filter._id = { $gt: charId(m.network, from) };
    const rows = await this.c.characters.find(filter, { projection: { steamId: 1, state: 1, home: 1, transfer: 1 } }).sort({ _id: 1 }).limit(limit + 1).toArray();
    const page = rows.slice(0, limit);
    const to = await this.destinations(page);
    return { cursor: topDoc?.seq ?? 0, changes: page.map(ch => ({ steamId: ch.steamId, state: ch.state, home: ch.home, to: to.get(ch.transfer) ?? '' })), next: page.at(-1)?.steamId ?? '', more: rows.length > limit };
  }
  async inbox(server, p) {
    const first = await this.serial(() => this.inboxNow(server, p));
    // Arrivals and returns stay listed until they settle, so they only count as news when the mod does not hold
    // them yet (`seen`, the transfer ids it is already downloading or holds). Otherwise a pending arrival would
    // answer every poll at once for its whole transit time.
    const seen = new Set((Array.isArray(p?.seen) ? p.seen : []).slice(0, 200).filter(id => typeof id === 'string'));
    const quiet = r => r.arrivals.every(a => seen.has(a.transferId)) && r.returns.every(a => seen.has(a.transferId)) && !r.queue.length && !r.ledger.changes.length;
    if (!quiet(first) || first.ledger.full) return first;
    const wait = Number.isInteger(p?.wait) ? Math.max(0, Math.min(WAIT_MAX_MS, p.wait)) : WAIT_MAX_MS;
    if (!wait) return first;
    await new Promise(resolve => {
      const set = this.waiters.get(server.id) ?? new Set();
      const done = () => { clearTimeout(timer); set.delete(done); if (!set.size && this.waiters.get(server.id) === set) this.waiters.delete(server.id); resolve(); };
      const timer = setTimeout(done, wait);
      if (timer.unref) timer.unref();
      set.add(done); this.waiters.set(server.id, set);
    });
    return this.serial(() => this.inboxNow(server, p));
  }
  closeWaiters() { for (const id of [...this.waiters.keys()]) this.wake(id); }

  // Where a character lives. A server asks on connect when its mirror has no row yet.
  async ledgerOf(server, p) {
    const m = await this.membership(server.id);
    if (!STEAM64.test(str(p?.steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
    const c = await this.character(m.network, p.steamId);
    return { steamId: p.steamId, state: c?.state ?? 'none', home: c?.home ?? '', transfer: c?.transfer ?? '' };
  }
  // The time left on each route's cooldown from this server, for the departures board. Seconds, so the two clocks
  // never need to agree. The same rule reserve applies: minutes since the last departure on any trip.
  async quote(server, p) {
    const m = await this.membership(server.id);
    if (!STEAM64.test(str(p?.steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
    // The last departure is read once for every route on the board.
    const last = await this.lastDeparture(m.network, p.steamId);
    const out = [];
    for (const r of (await this.routes(m.network)).filter(x => x.from === server.id)) out.push({ id: r.id, cooldownLeftSec: Math.max(0, Math.ceil((await this.cooldownLeft(m.network, p.steamId, r, last)) / 1000)) });
    return { ok: true, routes: out };
  }
  // When the character last departed (a commit), by the {network, steamId, committedAt} index; 0 when never.
  async lastDeparture(network, steamId) {
    const last = await this.c.transfers.find({ network, steamId, committedAt: { $gt: 0 } }, { projection: { committedAt: 1 } }).sort({ committedAt: -1 }).limit(1).next();
    return last?.committedAt ?? 0;
  }
  async cooldownLeft(network, steamId, route, last = undefined) {
    if (!route?.cooldownMin) return 0;
    const at = last === undefined ? await this.lastDeparture(network, steamId) : last;
    return at ? at + route.cooldownMin * 60000 - this.now() : 0;
  }
  // First sight of a character with no record: it lives where it first played, unless the network names a start server.
  async claimHome(server, p) {
    const m = await this.membership(server.id);
    if (!STEAM64.test(str(p?.steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
    const existing = await this.character(m.network, p.steamId);
    if (existing) return { steamId: p.steamId, state: existing.state, home: existing.home, created: false };
    const settings = (await this.c.networks.findOne({ _id: m.network }))?.settings ?? {};
    if (settings.startServer && settings.startServer !== server.id) throw failure(409, 'New characters start on the network start server.', 'startServer');
    this.allowNew(server.id);
    // Another process may create it between the read above and this write: then its record stands.
    if (!(await this.atomic(tx => this.setCharacter(m.network, p.steamId, clean(p.name, 64), 'home', server.id, '', 'first seen', '', tx, NEW)))) {
      const now = await this.character(m.network, p.steamId);
      return { steamId: p.steamId, state: now.state, home: now.home, created: false };
    }
    return { steamId: p.steamId, state: 'home', home: server.id, created: true };
  }

  async reserve(server, p) {
    await this.sweep();
    const m = await this.membership(server.id);
    if (!STEAM64.test(str(p?.steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
    const dest = await this.destination(server, m, p?.to, 1);
    const c = await this.characterFree(m, server, p.steamId);
    const routeId = await this.routeFor(m, server, p, p.steamId);
    // A vehicle route runs between vehicle terminals and takes cars only (owner, 2026-10-24): nobody goes on foot.
    if (routeId && (await this.route(m.network, routeId))?.vehicles) throw failure(409, 'This is a vehicle route. Drive up to its vehicle terminal.', 'vehicleOnly');
    // A reserve whose answer was lost, sent again: the same reservation, not "already travelling".
    const repeat = async () => {
      const again = await this.repeatReserve(m, server, [p.steamId], dest._id, routeId, false);
      return again ? { transferId: again.transfers[0].transferId, expiresAt: again.expiresAt, partChars: PART_CHARS, partsMax: PARTS_MAX } : null;
    };
    const first = await repeat();
    if (first) { this.bump('reserve repeated'); return first; }
    if (!c) this.allowNew(server.id);
    let id;
    try {
      id = await this.atomic(async tx => {
        const made = await this.insertTransfer(m, server, dest, { steamId: p.steamId, name: clean(p.name, 64), route: routeId, kind: 'character', group: null }, tx);
        // A character the ledger never saw lives here from now on, so the commit has a record to move.
        if (!c && !(await this.setCharacter(m.network, p.steamId, clean(p.name, 64), 'home', server.id, '', 'first seen', '', tx, NEW))) {
          // Another writer made the character meanwhile: it must still live here, free.
          const now = await this.c.characters.findOne({ _id: charId(m.network, p.steamId) }, this.o(tx));
          if (now?.state !== 'home' || now.home !== server.id) { if (!tx.session) await this.settleTransfer(made, 'reserved', { state: 'cancelled', reason: 'the character changed while reserving' }); throw failure(409, 'This character does not live on this server.', 'notHome'); }
        }
        return made;
      });
    } catch (error) {
      // The same reserve from another process got there first: the same answer it got.
      if (error?.code === 'transit') { const raced = await repeat(); if (raced) { this.bump('reserve repeated'); return raced; } }
      throw error;
    }
    this.bump('reserved');
    return { transferId: id, expiresAt: iso(this.now() + RESERVE_MS), partChars: PART_CHARS, partsMax: PARTS_MAX };
  }
  // A reserve, solo or party, that repeats one this server already holds: the same characters, from here, to the same
  // server, on the same route, every transfer still reserved (nothing committed) and in time. The mod never got the
  // first answer, so it holds no transfer id and has sent no part; any part stored is from an attempt it gave up.
  // The reservation is handed out again, emptied of parts and with its full time. Anything else is not a repeat and
  // answers as before (`transit`).
  async repeatReserve(m, server, steamIds, to, routeId, vehicle) {
    const now = this.now();
    const live = await this.c.transfers.find({ network: m.network, steamId: { $in: steamIds }, live: true }).toArray();
    if (live.length !== steamIds.length) return null;
    const group = live[0].group ?? null;
    const same = t => t.state === 'reserved' && t.fromServer === server.id && t.toServer === to && (t.route ?? '') === routeId && t.kind === 'character' && (t.group ?? null) === group && t.expiresAt >= now;
    if (!live.every(same)) return null;
    let all = live;
    if (group) {
      // Every transfer of the party is part of this repeat: the same members, and a vehicle only when asked again.
      all = await this.c.transfers.find({ group }).toArray();
      const cars = all.filter(t => t.kind === 'vehicle');
      if (all.length !== live.length + cars.length || cars.length !== (vehicle ? 1 : 0) || !cars.every(t => t.state === 'reserved' && t.expiresAt >= now)) return null;
    } else if (steamIds.length !== 1 || vehicle) return null;
    const expiresAt = now + RESERVE_MS;
    const ok = await this.atomic(async tx => {
      for (const t of all) {
        const r = await this.c.transfers.updateOne({ _id: t._id, state: 'reserved' }, { $set: { expiresAt } }, this.w(tx));
        if (!r.modifiedCount && !r.matchedCount) return false;
        await this.c.parts.deleteMany({ transfer: t._id }, this.o(tx));
      }
      return true;
    });
    if (!ok) return null;
    const byId = new Map(live.map(t => [t.steamId, t._id]));
    const car = all.find(t => t.kind === 'vehicle');
    return { group: group ?? '', transfers: steamIds.map(s => ({ steamId: s, transferId: byId.get(s) })), vehicleTransferId: car?._id ?? '', vehicleId: car?.steamId ?? '', expiresAt: iso(expiresAt) };
  }
  // The destination must be in the network, open, online, on the same Terje settings, with room for `seats`.
  async destination(server, m, to, seats) {
    if (!SERVER_ID.test(str(to)) || to === server.id) throw refuse(400, 'Choose another server in the network.', 'invalid', 'to');
    const dest = await this.c.members.findOne({ _id: to, network: m.network });
    if (!dest) throw failure(404, 'That server is not in this network.', 'unknownServer');
    if (!dest.open) throw failure(409, 'That server is closed for travel.', 'closed');
    if (!this.online(dest)) throw failure(409, 'That server is offline.', 'offline');
    const beat = dest.beat ?? {}, mine = m.beat ?? {};
    if (beat.terje && mine.terje && beat.terje !== mine.terje) throw failure(409, 'Terje settings differ between the two servers.', 'terje');
    const online = Array.isArray(beat.players) ? beat.players.length : 0;
    if (beat.maxPlayers && online + seats > beat.maxPlayers) throw failure(409, seats > 1 ? `That server has room for ${Math.max(0, beat.maxPlayers - online)} more, not ${seats}.` : 'That server is full.', 'full');
    return dest;
  }
  // The character lives here and is free to go. Returns its record, or null when the ledger never saw it.
  async characterFree(m, server, steamId, who = '') {
    const c = await this.character(m.network, steamId);
    if (c && c.state === 'held') throw failure(409, 'This character is held by staff.', 'held', who);
    if (c && c.state === 'transit') throw failure(409, 'This character is already travelling.', 'transit', who);
    if (c && c.home !== server.id) throw failure(409, 'This character does not live on this server.', 'notHome', who);
    return c;
  }
  // A route, when the mod names one, must run from here to there and be open. Its cooldown counts from the
  // character's last departure on any route or send.
  async routeFor(m, server, p, steamId, who = '') {
    if (p?.route === undefined || p.route === '') return '';
    const r = ROUTE_ID.test(str(p.route)) ? await this.route(m.network, p.route) : null;
    if (!r || r.from !== server.id || r.to !== p.to) throw failure(404, 'That route does not run from here to there.', 'unknownRoute');
    if (!r.enabled) throw failure(409, 'That route is closed.', 'routeClosed');
    if (r.money > 0 && !atLeast(m.beat?.version, MONEY_FROM)) throw failure(409, 'This route charges money, which needs Highwatch Travel 0.5.0 or later on this server.', 'upgrade');
    if (r.cooldownMin) {
      const left = await this.cooldownLeft(m.network, steamId, r);
      if (left > 0) throw failure(409, `You can travel again in ${Math.ceil(left / 60000)} minutes.`, 'cooldown', who);
    }
    return r.id;
  }
  async insertTransfer(m, server, dest, { steamId, name, route, kind, group }, tx = null) {
    const id = randomBytes(12).toString('hex');
    const now = this.now();
    try {
      // `live` and the unique partial index allow one reserved or committed trip per character, across processes too.
      await this.c.transfers.insertOne({ _id: id, network: m.network, steamId, name, fromServer: server.id, toServer: dest._id, state: 'reserved', live: true, createdAt: now, committedAt: null, expiresAt: now + RESERVE_MS, settledAt: null, settledBy: '', parts: 0, length: 0, sha256: '', destToken: '', backToken: '', reason: '', route, kind, group, groupReady: false }, this.w(tx));
    } catch (error) {
      if (error?.code === 11000) throw failure(409, 'This character is already travelling.', 'transit', steamId);
      throw error;
    }
    return id;
  }
  // A party, and its vehicle, as one trip: a transfer per member (and one for the vehicle) under one group id.
  // Every member is checked before anything is written, so a refusal names who and writes nothing. The destination
  // sees none of the group's arrivals until every transfer in it is committed (commit marks the group ready).
  async reserveGroup(server, p) {
    await this.sweep();
    const m = await this.membership(server.id);
    if (!atLeast(m.beat?.version, GROUPS_FROM)) throw failure(409, 'Travelling as a party needs Highwatch Travel 0.6.0 or later on this server.', 'upgrade');
    const list = Array.isArray(p?.members) ? p.members : [];
    if (!list.length || list.length > PARTY_MAX) throw refuse(400, `A party is 1 to ${PARTY_MAX} players.`, 'invalid', 'members');
    const members = list.map(x => ({ steamId: str(x?.steamId), name: clean(x?.name, 64) }));
    if (members.some(x => !STEAM64.test(x.steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'members');
    if (new Set(members.map(x => x.steamId)).size !== members.length) throw refuse(400, 'A player is in the party twice.', 'invalid', 'members');
    const dest = await this.destination(server, m, p?.to, members.length);
    if (!atLeast(dest.beat?.version, GROUPS_FROM)) throw failure(409, 'The destination needs Highwatch Travel 0.6.0 or later to take a party.', 'upgrade');
    const known = new Map();
    let routeId = '';
    for (const x of members) {
      known.set(x.steamId, await this.characterFree(m, server, x.steamId, x.steamId));
      routeId = await this.routeFor(m, server, p, x.steamId, x.steamId);
    }
    const vehicleRoute = routeId ? (await this.route(m.network, routeId))?.vehicles === true : false;
    if (p?.vehicle === true && routeId && !vehicleRoute) throw failure(409, 'This route does not take vehicles. Use a vehicle terminal.', 'noVehicles');
    if (p?.vehicle !== true && vehicleRoute) throw failure(409, 'This is a vehicle route. Drive up to its vehicle terminal.', 'vehicleOnly');
    const again = await this.repeatReserve(m, server, members.map(x => x.steamId), dest._id, routeId, p?.vehicle === true);
    if (again) { this.bump('reserve repeated'); return { ...again, partChars: PART_CHARS, partsMax: PARTS_MAX }; }
    this.allowNew(server.id, members.filter(x => !known.get(x.steamId)).length);
    const group = randomBytes(12).toString('hex');
    // In a transaction a refusal leaves nothing behind; without one, what was inserted is cancelled again.
    let made = [];
    try {
      made = await this.atomic(async tx => {
        made = [];
        for (const x of members) made.push({ steamId: x.steamId, transferId: await this.insertTransfer(m, server, dest, { steamId: x.steamId, name: x.name, route: routeId, kind: 'character', group }, tx) });
        if (p?.vehicle === true) made.push({ steamId: `v${group}`, transferId: await this.insertTransfer(m, server, dest, { steamId: `v${group}`, name: 'Vehicle', route: routeId, kind: 'vehicle', group }, tx), vehicle: true });
        for (const x of members) {
          if (known.get(x.steamId) || await this.setCharacter(m.network, x.steamId, x.name, 'home', server.id, '', 'first seen', '', tx, NEW)) continue;
          const now = await this.c.characters.findOne({ _id: charId(m.network, x.steamId) }, this.o(tx));
          if (now?.state !== 'home' || now.home !== server.id) throw failure(409, 'This character does not live on this server.', 'notHome', x.steamId);
        }
        return made;
      });
    } catch (error) {
      if (!this.transactions) for (const t of made) if (await this.settleTransfer(t.transferId, 'reserved', { state: 'cancelled', reason: 'the party could not reserve' })) await this.c.parts.deleteMany({ transfer: t.transferId });
      throw error;
    }
    this.bump('reserved');
    const vehicle = made.find(t => t.vehicle);
    return { group, transfers: made.filter(t => !t.vehicle).map(({ steamId, transferId }) => ({ steamId, transferId })), vehicleTransferId: vehicle?.transferId ?? '', vehicleId: vehicle?.steamId ?? '', expiresAt: iso(this.now() + RESERVE_MS), partChars: PART_CHARS, partsMax: PARTS_MAX };
  }
  // Calls a party trip off: every transfer of the group that the destination has not been shown yet, committed ones
  // too, and their characters back home here. Once the group is ready (shown to the destination) it is too late.
  async cancelGroup(server, group) {
    const all = await this.c.transfers.find({ group, fromServer: server.id }).toArray();
    if (!all.length) throw refuse(404, 'Unknown party trip.', 'unknownGroup');
    if (all.some(t => t.groupReady)) throw failure(409, 'The party is already on its way.', 'departed');
    let cancelled = 0;
    for (const t of all) {
      const was = t.state;
      if (was !== 'reserved' && was !== 'committed') continue;
      const done = await this.atomic(async tx => {
        if (!(await this.settleTransfer(t._id, was, { state: 'cancelled', reason: 'the party trip was called off' }, tx))) return false;
        await this.c.parts.deleteMany({ transfer: t._id }, this.o(tx));
        if (was === 'committed' && t.kind !== 'vehicle') await this.setCharacter(t.network, t.steamId, t.name, 'home', server.id, '', 'trip called off', '', tx);
        return true;
      });
      if (done) { cancelled++; this.bump('cancelled'); }
    }
    return { ok: true, cancelled };
  }
  async ownTransfer(server, id, state) {
    const t = await this.transfer(id);
    if (t.fromServer !== server.id) throw refuse(403, 'This transfer belongs to another server.', 'notYours');
    if (state && t.state !== state) throw failure(409, `This transfer is ${t.state}.`, t.state);
    return t;
  }
  async part(server, id, p) {
    const t = await this.ownTransfer(server, id, 'reserved');
    if (t.expiresAt < this.now()) throw failure(409, 'The reservation lapsed.', 'lapsed');
    if (!Number.isInteger(p?.n) || p.n < 0 || p.n >= PARTS_MAX) throw refuse(400, `A part number is 0 to ${PARTS_MAX - 1}.`, 'invalid', 'n');
    if (typeof p?.data !== 'string' || !p.data.length || Buffer.byteLength(p.data, 'utf8') > PART_CHARS) throw refuse(400, `A part is 1 to ${PART_CHARS} bytes.`, 'invalid', 'data');
    await this.c.parts.updateOne({ _id: `${t._id}:${p.n}` }, { $set: { transfer: t._id, n: p.n, body: p.data } }, { upsert: true });
    return { ok: true, n: p.n };
  }
  async joined(id) { return (await this.c.parts.find({ transfer: id }).sort({ n: 1 }).toArray()).map(r => r.body).join(''); }
  async commit(server, id, p) {
    const t = await this.ownTransfer(server, id, 'reserved');
    if (t.expiresAt < this.now()) throw failure(409, 'The reservation lapsed.', 'lapsed');
    const parts = await this.c.parts.find({ transfer: t._id }, { projection: { n: 1 } }).sort({ n: 1 }).toArray();
    if (!Number.isInteger(p?.parts) || p.parts < 1 || p.parts !== parts.length || parts.some((x, i) => x.n !== i)) throw failure(409, 'Parts are missing. Send every part, then commit.', 'parts');
    const text = await this.joined(t._id);
    // Lengths are UTF-8 bytes on both sides: Enforce counts bytes, and the destination compares what it downloaded.
    const bytes = Buffer.byteLength(text, 'utf8');
    if (!Number.isInteger(p?.length) || p.length !== bytes) throw failure(409, `The snapshot length does not match what was sent (${bytes} bytes arrived, ${Number.isInteger(p?.length) ? p.length : 'no length'} declared).`, 'length');
    let doc = null;
    try { doc = JSON.parse(text); } catch { doc = null; }
    if (!doc || typeof doc !== 'object' || doc.steamId !== t.steamId) throw failure(400, 'The snapshot is not a character snapshot for this player.', 'snapshot');
    const vehicle = t.kind === 'vehicle';
    if (!vehicle) {
      const c = await this.character(t.network, t.steamId);
      if (!c || c.home !== server.id || c.state !== 'home') throw failure(409, 'This character does not live on this server.', 'notHome');
    }
    const now = this.now();
    const sha256 = createHash('sha256').update(text).digest('hex');
    const groupReady = await this.atomic(async tx => {
      const r = await this.c.transfers.updateOne({ _id: t._id, state: 'reserved' }, { $set: { state: 'committed', committedAt: now, expiresAt: now + TRANSIT_MS, parts: parts.length, length: bytes, sha256, destToken: token(), backToken: token() } }, this.w(tx));
      if (r.modifiedCount !== 1) throw refuse(409, 'This transfer changed while committing.', 'changed');
      if (!vehicle) await this.setCharacter(t.network, t.steamId, t.name, 'transit', server.id, t._id, 'departed', t.toServer, tx);
      // A party is shown to the destination only when every transfer in it is committed, and together.
      let ready = !t.group;
      // Every commit of a party touches all of its transfers first. Two commits at once then conflict, and the one that
      // runs again sees the other: without it, each could see the other still reserved and nobody marks the party ready.
      if (t.group) await this.c.transfers.updateMany({ group: t.group }, { $inc: { groupRev: 1 } }, this.w(tx));
      if (t.group && !(await this.c.transfers.countDocuments({ group: t.group, state: { $ne: 'committed' } }, this.o(tx)))) {
        await this.c.transfers.updateMany({ group: t.group }, { $set: { groupReady: true } }, this.w(tx));
        ready = true;
      }
      if (ready) tx.wakes.add(t.toServer);
      return ready;
    });
    this.bump('committed');
    return { ok: true, transferId: t._id, sha256, expiresAt: iso(now + TRANSIT_MS), groupReady };
  }
  async cancel(server, id) {
    const t = await this.ownTransfer(server, id, 'reserved');
    if (await this.atomic(async tx => { if (!(await this.settleTransfer(t._id, 'reserved', { state: 'cancelled', reason: 'cancelled by the source' }, tx))) return false; await this.c.parts.deleteMany({ transfer: t._id }, this.o(tx)); return true; })) this.bump('cancelled');
    return { ok: true };
  }
  // The snapshot download. Only the right token for the right side: the destination's while committed, the
  // source's once the transfer is past its time. Answers the snapshot text exactly as committed.
  async snapshot(id, tok) {
    const t = await this.transfer(id);
    if (!TOKEN.test(str(tok))) throw refuse(404, 'Unknown snapshot.', 'unknownSnapshot');
    // A settled trip's kept copy answers the winning side's own token only: the destination's for an arrival, the
    // source's for a return. The other side's token is spent.
    if (this.keptLive(t)) { if (tok === this.winnerToken(t)) return this.joined(t._id); throw refuse(404, 'Unknown snapshot.', 'unknownSnapshot'); }
    if (t.state !== 'committed' || t.quarantined) throw refuse(404, 'Unknown snapshot.', 'unknownSnapshot');
    const dest = tok === t.destToken, back = tok === t.backToken && t.expiresAt < this.now();
    if (!dest && !back) throw refuse(404, 'Unknown snapshot.', 'unknownSnapshot');
    return this.joined(t._id);
  }

  // --- crash repair: the kept copy of a landed snapshot -----------------------------------------------------------
  // A land keeps its snapshot for keepLandedMs (a day by default) instead of deleting it. Only the server that won the
  // claim can read it, with the token it already holds (GET /travel/snapshot/:id/:token answers the same text as
  // before the claim), and only to repair an arrival a crash lost before the game saved it. `kept` answers that same
  // path again, with keys HwTravelStepReply already has, for a server that lost the path too.
  keepFields() { return this.keepLandedMs > 0 ? { keptUntil: this.now() + this.keepLandedMs } : {}; }
  winnerToken(t) { return t.state === 'landed' ? t.destToken : t.backToken; }
  keptLive(t) { return (t.state === 'landed' || t.state === 'returned') && Number.isFinite(t.keptUntil) && t.keptUntil > this.now() && TOKEN.test(str(this.winnerToken(t))); }
  async keptFor(server, id) {
    const t = await this.transfer(id);
    if (t.state === 'reserved' || t.state === 'committed') throw failure(409, 'This trip has not landed yet.', 'notLanded');
    if (t.settledBy !== server.id) throw failure(409, 'Another server won this claim; only it may read the kept copy.', 'notYours', t.settledBy ?? '');
    if (!this.keptLive(t)) throw failure(409, 'The kept copy of this trip is gone.', 'gone');
    return t;
  }
  // POST /travel/transfers/:id/kept: where to download the kept copy (GET path), its length and sha256.
  async kept(server, id) {
    const t = await this.keptFor(server, id);
    return { transferId: t._id, steamId: t.steamId, state: t.state, home: t.settledBy, path: `/travel/snapshot/${t._id}/${this.winnerToken(t)}`, length: t.length, sha256: t.sha256, expiresAt: iso(t.keptUntil) };
  }
  // POST /travel/transfers/:id/rebuild {attempt}: the one repair build of a kept copy, recorded once. The same attempt
  // id answers ok again (a lost answer is safe to repeat); another one answers `rebuilt`, so a crash loop never builds a
  // character twice.
  async rebuild(server, id, p) {
    const attempt = str(p?.attempt);
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(attempt)) throw refuse(400, 'Give an attempt id: 8 to 64 letters, digits, _ or -.', 'invalid', 'attempt');
    const t = await this.keptFor(server, id);
    const r = await this.c.transfers.updateOne({ _id: t._id, settledBy: server.id, rebuiltAt: null }, { $set: { rebuiltAt: this.now(), rebuildAttempt: attempt } }, this.w(null));
    if (!r.modifiedCount) {
      const now = await this.transfer(id);
      if (now.rebuildAttempt !== attempt) throw failure(409, 'This trip was already rebuilt once from its kept copy.', 'rebuilt', now.settledBy ?? '');
    }
    return { transferId: t._id, steamId: t.steamId, state: t.state, home: t.settledBy };
  }
  // Deletes kept copies past their time. Runs with the sweep.
  async pruneKept() {
    const now = this.now();
    for (const t of await this.c.transfers.find({ keptUntil: { $lt: now } }, { projection: { _id: 1 } }).limit(500).toArray()) {
      await this.c.parts.deleteMany({ transfer: t._id });
      await this.c.transfers.updateOne({ _id: t._id }, { $unset: { keptUntil: '' } });
    }
  }
  // The source asks to take an unclaimed character back. Gives it the download path for its own snapshot.
  async reclaim(server, id) {
    const t = await this.ownTransfer(server, id, 'committed');
    if (t.quarantined) throw failure(409, 'This trip is held for review after a database restore. Staff settle it.', 'quarantined');
    if (t.expiresAt >= this.now()) throw failure(409, 'The destination still has time to claim this character.', 'notExpired');
    return { transferId: t._id, steamId: t.steamId, path: `/travel/snapshot/${t._id}/${t.backToken}`, length: t.length };
  }
  // The one claim. The destination may claim while the transfer is committed; the source only after it expired.
  // Exactly one conditional update wins; every other caller gets 409 and must not build the character.
  async land(server, id, p) {
    const t = await this.transfer(id);
    const asReturn = p?.as === 'return';
    if (asReturn ? t.fromServer !== server.id : t.toServer !== server.id) throw refuse(403, 'This transfer is not yours to claim.', 'notYours');
    if (asReturn && t.expiresAt >= this.now()) throw failure(409, 'The destination still has time to claim this character.', 'notExpired');
    if (Number.isInteger(p?.length) && p.length !== t.length) throw failure(409, 'The snapshot you hold is not the one committed.', 'length');
    if (!asReturn && t.group && !t.groupReady) throw failure(409, 'The rest of the party has not left yet.', 'notReady');
    // After a restore a committed trip may already have landed; staff look first (markRestored).
    if (t.state === 'committed' && t.quarantined) throw failure(409, 'This trip is held for review after a database restore. Do not build it; staff settle it.', 'quarantined');
    // Held luggage: classes this server has no config for, so they could not be built. Kept, never deleted.
    const held = new Map();
    for (const cl of (Array.isArray(p?.held) ? p.held : []).slice(0, HELD_MAX)) if (CLASS_NAME.test(str(cl))) held.set(cl, (held.get(cl) ?? 0) + 1);
    // The claim, the character's new home, its ledger row and the held luggage are one unit (see atomic).
    const won = await this.atomic(async tx => {
      // The snapshot is kept for a day for the winner alone (`kept`), so a crash before the game saved the arrival
      // can be repaired. Without a keep time it goes now, as it always did.
      const keep = this.keepFields();
      if (!(await this.settleTransfer(t._id, 'committed', { state: asReturn ? 'returned' : 'landed', settledBy: server.id, ...keep }, tx))) return false;
      if (t.kind !== 'vehicle') await this.setCharacter(t.network, t.steamId, t.name, 'home', server.id, '', asReturn ? 'returned' : 'arrived', '', tx);
      if (!keep.keptUntil) await this.c.parts.deleteMany({ transfer: t._id }, this.o(tx));
      for (const [className, count] of held) await this.c.held.insertOne({ _id: await this.next('held', tx), network: t.network, steamId: t.steamId, transfer: t._id, server: server.id, className, count, at: this.now(), releasedAt: null }, this.w(tx));
      return true;
    });
    // A claim that lost says who won it (`who`): a server whose first claim answer was lost asks again and must
    // tell its own win from the source taking the character or vehicle back (mod 0.8.0 on, FA-TRAVEL-06).
    if (!won) {
      const now = await this.transfer(id);
      throw failure(409, `This transfer is ${now.state}; do not build the character.`, 'claimed', now.settledBy ?? '');
    }
    this.bump(asReturn ? 'returned' : 'landed');
    return { ok: true, home: server.id };
  }
  // Global chat: queued for every other member of the network.
  async chat(server, p) {
    const m = await this.membership(server.id);
    if (!STEAM64.test(str(p?.steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
    const text = clean(p?.text, CHAT_CHARS);
    if (!text) throw refuse(400, 'Empty message.', 'invalid', 'text');
    const body = { steamId: p.steamId, name: clean(p?.name, 64), text, from: server.id, at: iso(this.now()) };
    for (const r of await this.c.members.find({ network: m.network, _id: { $ne: server.id } }, { projection: { _id: 1 } }).toArray()) await this.enqueue(r._id, 'chat', body);
    return { ok: true };
  }

  // --- admin facing (/v1, travel-admin) ---------------------------------------------------------------
  async networks() {
    const out = [];
    for (const n of await this.c.networks.find({}).sort({ name: 1 }).toArray()) {
      const counts = {};
      for (const r of await this.c.characters.aggregate([{ $match: { network: n._id } }, { $group: { _id: '$state', n: { $sum: 1 } } }]).toArray()) counts[r._id] = r.n;
      out.push({ ...(await this.network(n._id)), characters: counts });
    }
    return { networks: out };
  }
  // Everything the console's landing page shows, in one read: every registered server and which network it is in,
  // and per network its servers (with mod version and beat age), routes, character counts by state, held characters,
  // held luggage still kept, and every live trip. A committed trip past its transit time is `stuck`: nobody claimed it,
  // and only the server it left can take it back. A reservation past its time is `lapsing`: the next sweep ends it.
  async overview() {
    const now = this.now();
    const members = await this.c.members.find({}).toArray();
    const memberOf = new Map(members.map(m => [m._id, m]));
    const servers = (await this.c.servers.find({}, { projection: { keyHash: 0 } }).sort({ name: 1 }).toArray())
      .map(s => ({ id: s._id, name: s.name, createdAt: iso(s.createdAt), network: memberOf.get(s._id)?.network ?? '' }));
    const networks = [];
    for (const n of await this.c.networks.find({}).sort({ name: 1 }).toArray()) {
      const view = await this.network(n._id);
      for (const s of view.servers) {
        const m = memberOf.get(s.id);
        s.version = str(m?.beat?.version);
        s.beatAgeSec = m?.beatAt ? Math.max(0, Math.round((now - m.beatAt) / 1000)) : null;
      }
      const characters = { home: 0, transit: 0, held: 0 };
      for (const r of await this.c.characters.aggregate([{ $match: { network: n._id } }, { $group: { _id: '$state', n: { $sum: 1 } } }]).toArray()) characters[r._id] = r.n;
      const transfers = (await this.c.transfers.find({ network: n._id, state: { $in: LIVE } }).sort({ createdAt: 1 }).limit(200).toArray())
        .map(t => ({ id: t._id, steamId: t.steamId, name: t.name, from: t.fromServer, to: t.toServer, route: t.route ?? '', state: t.state, kind: t.kind ?? 'character', group: t.group ?? '', createdAt: iso(t.createdAt), committedAt: iso(t.committedAt), expiresAt: iso(t.expiresAt), quarantined: !!t.quarantined, stuck: t.state === 'committed' && t.expiresAt < now, lapsing: t.state === 'reserved' && t.expiresAt < now }));
      const held = (await this.c.characters.find({ network: n._id, state: 'held' }).sort({ updatedAt: -1 }).limit(100).toArray())
        .map(c => ({ steamId: c.steamId, name: c.name, state: c.state, home: c.home, updatedAt: iso(c.updatedAt) }));
      const luggage = await this.c.held.countDocuments({ network: n._id, releasedAt: null });
      networks.push({ ...view, characters, transfers, held, luggage });
    }
    return { at: iso(now), servers, networks };
  }
  async createNetwork(p) {
    const name = clean(p?.name, 64);
    if (!name) throw refuse(400, 'Name the network.', 'invalid', 'name');
    const id = randomBytes(8).toString('hex');
    await this.c.networks.insertOne({ _id: id, name, settings: {}, createdAt: this.now() });
    return this.network(id);
  }
  async netOrFail(id) { if (!NETWORK_ID.test(str(id)) || !(await this.c.networks.findOne({ _id: id }, { projection: { _id: 1 } }))) throw refuse(404, 'Unknown travel network.', 'unknownNetwork'); return id; }
  async settings(id, p) {
    await this.netOrFail(id);
    const cur = (await this.c.networks.findOne({ _id: id })).settings ?? {};
    const set = {};
    if (p?.name !== undefined) { const name = clean(p.name, 64); if (!name) throw refuse(400, 'Name the network.', 'invalid', 'name'); set.name = name; }
    if (p?.startServer !== undefined) {
      const s = str(p.startServer);
      if (s && !(await this.c.members.findOne({ _id: s, network: id }))) throw refuse(400, 'The start server must be a member of this network.', 'invalid', 'startServer');
      cur.startServer = s;
    }
    // In-game admin: the member servers' admins may set up routes, servers and characters from the game's admin panel.
    // Only the network's owner turns it on (owner API or travel-admin), never a game server.
    if (p?.inGameAdmin !== undefined) cur.inGameAdmin = p.inGameAdmin === true;
    await this.c.networks.updateOne({ _id: id }, { $set: { ...set, settings: cur } });
    return this.network(id);
  }
  async addMember(id, p) {
    await this.netOrFail(id);
    const server = str(p?.server);
    await this.serverRecord(server);
    const address = str(p?.address).trim(), port = p?.port;
    if (!ADDRESS.test(address)) throw refuse(400, 'Give the address players connect to (IP or host name).', 'invalid', 'address');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw refuse(400, 'Give the game port.', 'invalid', 'port');
    const other = await this.c.members.findOne({ _id: server });
    if (other && other.network !== id) throw refuse(409, 'That server is in another travel network.', 'otherNetwork');
    // A new name is on the departures board of every route to this server: each must still fit one row.
    const label = clean(p?.label, 64);
    const name = label || (await this.serverRecord(server)).name;
    for (const d of await this.c.routes.find({ network: id, 'body.to': server }).toArray()) {
      const bytes = boardRowBytes(d.body, name, str(other?.beat?.world));
      if (bytes > BOARD_ROW_MAX) throw refuse(400, `With this name the route ${d.body.name} is ${bytes} bytes on the departures board, over the ${BOARD_ROW_MAX} one row can carry. Choose a shorter server name, or shorten that route's name, zone labels or fare classes first.`, 'invalid', 'label');
    }
    await this.c.members.updateOne({ _id: server }, { $set: { network: id, label: clean(p?.label, 64), address, port, open: p?.open !== false }, $setOnInsert: { beatAt: null, beat: {} } }, { upsert: true });
    return this.network(id);
  }
  async removeMember(id, server) {
    await this.netOrFail(id);
    if (await this.c.transfers.findOne({ network: id, state: { $in: LIVE }, $or: [{ fromServer: server }, { toServer: server }] })) throw refuse(409, 'A character is travelling to or from that server. Wait for it to land.', 'travelling');
    // A route to or from a server that is not a member would show on the board and fail on every reserve.
    const routes = (await this.c.routes.find({ network: id, $or: [{ 'body.from': server }, { 'body.to': server }] }).toArray()).map(r => r.body.name);
    if (routes.length) throw failure(409, `Remove its routes first: ${routes.join(', ')}.`, 'routes');
    await this.c.members.deleteOne({ _id: server, network: id });
    return this.network(id);
  }
  async characters(id, { q = '', limit = 100, home = '' } = {}) {
    await this.netOrFail(id);
    const filter = { network: id };
    if (home) filter.home = home;
    const needle = str(q).replace(/[^A-Za-z0-9 _-]/g, '');
    if (needle) filter.$or = [{ steamId: { $regex: needle } }, { name: { $regex: needle, $options: 'i' } }];
    return { characters: (await this.c.characters.find(filter).sort({ updatedAt: -1 }).limit(limit).toArray()).map(c => ({ steamId: c.steamId, name: c.name, state: c.state, home: c.home, transfer: c.transfer, updatedAt: iso(c.updatedAt) })) };
  }
  async history(id, steamId) {
    await this.netOrFail(id);
    if (!STEAM64.test(str(steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
    // The character's own record too (null when the network never saw it), so one call is enough for a detail page.
    const c = await this.character(id, steamId);
    const transfers = await this.c.transfers.find({ network: id, steamId }).sort({ createdAt: -1 }).limit(50).toArray();
    // A party's vehicle travels under the group's vehicle id (v<group>) and has no character of its own, so a vehicle
    // the destination could not place is held under that id. Every member of the party sees it on their own record.
    const vehicleIds = [...new Set(transfers.filter(t => t.group).map(t => `v${t.group}`))];
    return {
      character: c ? { steamId: c.steamId, name: c.name, state: c.state, home: c.home, transfer: c.transfer, updatedAt: iso(c.updatedAt) } : null,
      ledger: (await this.c.ledger.find({ network: id, steamId }).sort({ seq: -1 }).limit(100).toArray()).map(r => ({ state: r.state, home: r.home, to: r.toServer, reason: r.reason, at: iso(r.at) })),
      transfers: transfers.map(t => ({ id: t._id, from: t.fromServer, to: t.toServer, route: t.route ?? '', state: t.state, createdAt: iso(t.createdAt), committedAt: iso(t.committedAt), expiresAt: iso(t.expiresAt), settledAt: iso(t.settledAt), settledBy: t.settledBy, length: t.length, sha256: t.sha256, reason: t.reason })),
      held: (await this.c.held.find({ network: id, steamId: { $in: [steamId, ...vehicleIds] } }).sort({ _id: -1 }).limit(200).toArray()).map(h => ({ id: h._id, transfer: h.transfer, server: h.server, className: h.className, count: h.count, at: iso(h.at), releasedAt: iso(h.releasedAt), vehicle: h.steamId !== steamId, group: h.steamId !== steamId ? h.steamId.slice(1) : '' })),
    };
  }
  // Staff hold or release a character, or move its home (only while it is not travelling).
  async setState(id, steamId, p, actor = 'Staff') {
    await this.netOrFail(id);
    if (!STEAM64.test(str(steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
    const c = await this.character(id, steamId);
    // In transit on a live trip: wait, or force-settle the trip. In transit on a trip that already settled (a crash
    // between the two writes on a standalone mongod): staff may put it right here.
    if (c?.state === 'transit') {
      const t = c.transfer ? await this.c.transfers.findOne({ _id: c.transfer }, { projection: { state: 1 } }) : null;
      if (t && LIVE.includes(t.state)) throw refuse(409, 'This character is travelling. Wait for it to land or return, or force-settle its trip.', 'transit');
    }
    const state = p?.state === 'held' ? 'held' : 'home';
    const home = str(p?.home) || c?.home || '';
    if (!(await this.c.members.findOne({ _id: home, network: id }))) throw refuse(400, 'Choose a home server in this network.', 'invalid', 'home');
    // Only while the record is still what was read above: a trip that started meanwhile, or another writer (a second
    // process, travel-admin), is never overwritten.
    const expect = c ? { state: c.state, home: c.home, transfer: c.transfer, updatedAt: c.updatedAt } : NEW;
    if (!(await this.atomic(tx => this.setCharacter(id, steamId, c?.name ?? '', state, home, '', `${state === 'held' ? 'held' : 'set'} by ${clean(actor, 64) || 'Staff'}`, '', tx, expect)))) throw refuse(409, 'This character changed meanwhile. Look at it again.', 'changed');
    const now = await this.character(id, steamId);
    return { steamId: now.steamId, name: now.name, state: now.state, home: now.home, transfer: now.transfer, updatedAt: iso(now.updatedAt) };
  }
  // Staff settle a trip by hand, to its source or to its destination, with a reason that goes in the audit and the
  // ledger. For a trip that cannot finish on its own: a server that will never come back, a claim staff know landed.
  // A reserved trip has no committed snapshot and only goes back to its source. A trip that already settled, but whose
  // character still reads in transit on it, has its character put where it settled. The destination never gets a
  // trip settled to the source, and the other way round: the one-claim rule holds, since this is the claim.
  async forceSettle(id, transferId, p, actor = 'Staff') {
    await this.netOrFail(id);
    const t = await this.transfer(transferId);
    if (t.network !== id) throw refuse(404, 'Unknown transfer.', 'unknownTransfer');
    const to = str(p?.to);
    if (to !== 'source' && to !== 'destination' && to !== 'resume') throw refuse(400, 'Settle it to "source" or "destination", or "resume" a trip held after a restore.', 'invalid', 'to');
    const reason = clean(p?.reason, REASON_CHARS);
    if (!reason) throw refuse(400, 'Give a reason. It goes in the audit and the ledger.', 'invalid', 'reason');
    const who = clean(actor, 64) || 'Staff';
    // A trip held for review after a restore goes on as it was, with a full transit time from now.
    if (to === 'resume') {
      if (t.state !== 'committed' || !t.quarantined) throw refuse(409, 'Only a trip held for review after a restore can be resumed.', 'notQuarantined');
      await this.atomic(async tx => {
        const r = await this.c.transfers.updateOne({ _id: t._id, state: 'committed', quarantined: true }, { $set: { expiresAt: this.now() + TRANSIT_MS }, $unset: { quarantined: '' } }, this.w(tx));
        if (!r.modifiedCount) throw refuse(409, 'This trip changed. Look at it again.', 'changed');
        await this.c.audit.insertOne({ _id: await this.next('audit', tx), network: id, server: '', staffId: '', staffName: who, action: 'transfer.resume', detail: { transfer: t._id, steamId: t.steamId, reason }, at: this.now() }, this.w(tx));
        tx.wakes.add(t.toServer);
      });
      const now = await this.transfer(t._id);
      const c = t.kind !== 'vehicle' ? await this.character(t.network, t.steamId) : null;
      return { transfer: { id: now._id, state: now.state, settledBy: now.settledBy, reason: now.reason }, character: c ? { steamId: c.steamId, name: c.name, state: c.state, home: c.home, transfer: c.transfer, updatedAt: iso(c.updatedAt) } : null };
    }
    const home = to === 'source' ? t.fromServer : t.toServer;
    const character = t.kind !== 'vehicle';
    let state = null;
    if (t.state === 'reserved') {
      if (to === 'destination') throw refuse(409, 'A reserved trip has no committed snapshot. Settle it to the source.', 'notCommitted');
      state = 'cancelled';
    } else if (t.state === 'committed') state = to === 'source' ? 'returned' : 'landed';
    else {
      const c = character ? await this.character(t.network, t.steamId) : null;
      const where = t.state === 'landed' ? (t.settledBy || t.toServer) : t.fromServer;
      if (!c || c.state !== 'transit' || c.transfer !== t._id) throw refuse(409, `This trip is already ${t.state}.`, 'settled');
      if (where !== home) throw refuse(409, `This trip already ${t.state}, on ${where}. Its character can only be put there.`, 'settled');
    }
    if (character) {
      const c = await this.character(t.network, t.steamId);
      if (c?.state === 'held') throw refuse(409, 'Staff hold this character. Release it first.', 'held');
    }
    const note = `forced by ${who}: ${reason}`;
    await this.atomic(async tx => {
      if (state) {
        // A committed trip settled to a side keeps its snapshot for that side, as a land does; a reserved one has none.
        const keep = state !== 'cancelled' ? this.keepFields() : {};
        if (!(await this.settleTransfer(t._id, t.state, { state, settledBy: home, reason: note, forced: true, ...keep }, tx))) throw refuse(409, 'This trip changed while settling it. Look at it again.', 'changed');
        if (!keep.keptUntil) await this.c.parts.deleteMany({ transfer: t._id }, this.o(tx));
      }
      // The character goes where the trip settled, from wherever a half-written trip left it.
      if (character) await this.setCharacter(t.network, t.steamId, t.name, 'home', home, '', `${to === 'source' ? 'returned' : 'arrived'}, ${note}`, '', tx);
      await this.c.audit.insertOne({ _id: await this.next('audit', tx), network: id, server: '', staffId: '', staffName: who, action: 'transfer.settle', detail: { transfer: t._id, steamId: t.steamId, to, home, was: t.state, reason }, at: this.now() }, this.w(tx));
      tx.wakes.add(t.fromServer); tx.wakes.add(t.toServer);
    });
    this.bump(`forced to ${to}`);
    const now = await this.transfer(t._id);
    const c = character ? await this.character(t.network, t.steamId) : null;
    return { transfer: { id: now._id, state: now.state, settledBy: now.settledBy, reason: now.reason }, character: c ? { steamId: c.steamId, name: c.name, state: c.state, home: c.home, transfer: c.transfer, updatedAt: iso(c.updatedAt) } : null };
  }

  // Repairs what a crash between two writes left behind on a standalone mongod (on a replica set those writes are one
  // transaction, and this finds nothing). Runs at start and every minute, inside serial(). Leaves alone anything
  // younger than graceMs, so it never races a write still on its way. Every repair is conditional on what it read,
  // and is returned so the caller can log it.
  async reconcile({ graceMs = RECONCILE_GRACE_MS } = {}) {
    const now = this.now(), before = now - graceMs;
    const repaired = [], conflicts = [];
    const since = this.reconciledAt ? this.reconciledAt - graceMs : now - RECONCILE_LOOKBACK_MS;
    for (const n of await this.c.networks.find({}, { projection: { _id: 1 } }).toArray()) {
      const network = n._id;
      // 1. In transit on a trip that is no longer live: the trip settled (or was called off) and the character write
      //    after it never happened. The character goes where the trip ended.
      for (const c of await this.c.characters.find({ network, state: 'transit' }).limit(RECONCILE_BATCH).toArray()) {
        const t = c.transfer ? await this.c.transfers.findOne({ _id: c.transfer }) : null;
        if (t && LIVE.includes(t.state)) continue;
        if (t && (t.settledAt ?? 0) >= before) continue;
        if (!t && c.updatedAt >= before) continue;
        const home = !t ? c.home : t.state === 'landed' ? (t.settledBy || t.toServer) : t.fromServer;
        const reason = !t ? 'trip gone (repaired)' : t.state === 'landed' ? 'arrived (repaired)' : t.state === 'returned' ? 'returned (repaired)' : 'trip called off (repaired)';
        if (await this.atomic(tx => this.setCharacter(network, c.steamId, '', 'home', home, '', reason, '', tx, { state: 'transit', transfer: c.transfer }))) repaired.push({ kind: 'character', network, steamId: c.steamId, transfer: c.transfer, home, reason });
      }
      // 2. A committed trip whose character never moved to transit: the commit wrote the trip and stopped. The trip
      //    is committed, the destination may already hold it, so the character is in transit on it.
      for (const t of await this.c.transfers.find({ network, state: 'committed', committedAt: { $lt: before } }).limit(RECONCILE_BATCH).toArray()) {
        if (t.kind === 'vehicle') continue;
        const c = await this.character(network, t.steamId);
        if (c?.state === 'transit' && c.transfer === t._id) continue;
        if (c && c.state === 'home' && c.home === t.fromServer && c.updatedAt < before) {
          if (await this.atomic(tx => this.setCharacter(network, t.steamId, '', 'transit', t.fromServer, t._id, 'departed (repaired)', t.toServer, tx, { state: 'home', home: t.fromServer, updatedAt: c.updatedAt }))) repaired.push({ kind: 'character', network, steamId: t.steamId, transfer: t._id, home: t.fromServer, reason: 'departed (repaired)' });
        } else conflicts.push({ network, steamId: t.steamId, transfer: t._id, state: c?.state ?? 'none', home: c?.home ?? '' });
      }
      // 3. A party whose every transfer is committed but which was never marked ready (two writers committed its last
      //    two members at once).
      const groups = await this.c.transfers.distinct('group', { network, state: 'committed', groupReady: false, group: { $type: 'string' }, committedAt: { $lt: before } });
      for (const group of groups.slice(0, RECONCILE_BATCH)) {
        if (await this.c.transfers.countDocuments({ group, state: { $ne: 'committed' } })) continue;
        const r = await this.c.transfers.updateMany({ group, state: 'committed', groupReady: false }, { $set: { groupReady: true } }, this.w(null));
        if (r.modifiedCount) {
          const t = await this.c.transfers.findOne({ group }, { projection: { toServer: 1 } });
          if (t) this.wake(t.toServer);
          repaired.push({ kind: 'group', network, group });
        }
      }
      // 4. A character write whose ledger row never followed: the mirrors on the game servers missed the change.
      for (const c of await this.c.characters.find({ network, updatedAt: { $gte: since, $lt: before } }).limit(RECONCILE_BATCH).toArray()) {
        const row = await this.c.ledger.find({ network, steamId: c.steamId }).sort({ seq: -1 }).limit(1).next();
        if (row && row.state === c.state && row.home === c.home && row.at >= c.updatedAt) continue;
        let to = '';
        if (c.state === 'transit') to = (await this.c.transfers.findOne({ _id: c.transfer }, { projection: { toServer: 1 } }))?.toServer ?? '';
        await this.atomic(tx => this.appendLedger(network, c.steamId, c.state, c.home, to, 'ledger row (repaired)', c.updatedAt, tx));
        repaired.push({ kind: 'ledger', network, steamId: c.steamId, state: c.state, home: c.home });
      }
    }
    this.reconciledAt = now;
    return { repaired, conflicts };
  }

  // Retention, run at start and every hour: settled trips older than keepTransfersMs go, with their parts, unless a
  // character still points at one or its kept copy is still in time. Parts left behind by a trip that settled or is
  // gone go too. Live trips, held trips and the ledger are never pruned. Chat and sends go after keepQueueMs (sweep).
  async prune() {
    const now = this.now();
    let transfers = 0, parts = 0;
    if (this.keepTransfersMs > 0) {
      const old = await this.c.transfers.find({ state: { $in: SETTLED }, settledAt: { $lt: now - this.keepTransfersMs }, keptUntil: { $exists: false } }, { projection: { _id: 1 } }).limit(PRUNE_BATCH).toArray();
      const ids = old.map(t => t._id);
      const pointed = new Set(ids.length ? (await this.c.characters.find({ transfer: { $in: ids } }, { projection: { transfer: 1 } }).toArray()).map(c => c.transfer) : []);
      const gone = ids.filter(id => !pointed.has(id));
      if (gone.length) {
        parts += (await this.c.parts.deleteMany({ transfer: { $in: gone } })).deletedCount;
        transfers += (await this.c.transfers.deleteMany({ _id: { $in: gone }, state: { $in: SETTLED } })).deletedCount;
      }
    }
    for (const id of (await this.c.parts.distinct('transfer')).slice(0, PRUNE_BATCH)) {
      const t = await this.c.transfers.findOne({ _id: id }, { projection: { state: 1, keptUntil: 1 } });
      if (t && (LIVE.includes(t.state) || Number.isFinite(t.keptUntil))) continue;
      parts += (await this.c.parts.deleteMany({ transfer: id })).deletedCount;
    }
    return { transfers, parts };
  }

  // After a restore the database is back in time: a trip that was committed at the backup may have landed since, and a
  // game server keeps settled ids for only two minutes, so offered again it would be built twice. Run once after
  // mongorestore and before the API starts (restore.ps1 does): every committed trip is held for review (no inbox
  // offers it, no claim lands it), reserved trips lapse, every member is closed to new trips until staff open it, and
  // the queue counter jumps past any cursor a game server saved before the restore.
  async markRestored(actor = 'travel-admin') {
    const now = this.now();
    const who = clean(actor, 64) || 'Staff';
    const held = await this.c.transfers.find({ state: 'committed', quarantined: { $ne: true } }, { projection: { _id: 1, network: 1 } }).toArray();
    await this.c.transfers.updateMany({ state: 'committed', quarantined: { $ne: true } }, { $set: { quarantined: true, quarantinedAt: now } }, this.w(null));
    let lapsed = 0;
    for (const t of await this.c.transfers.find({ state: 'reserved' }, { projection: { _id: 1 } }).toArray()) {
      if (await this.settleTransfer(t._id, 'reserved', { state: 'lapsed', reason: 'database restored' })) { await this.c.parts.deleteMany({ transfer: t._id }); lapsed++; }
    }
    const closed = await this.c.members.find({ open: true }, { projection: { _id: 1, network: 1 } }).toArray();
    await this.c.members.updateMany({ open: true }, { $set: { open: false } }, this.w(null));
    const counter = await this.c.counters.findOneAndUpdate({ _id: 'queue' }, { $inc: { seq: QUEUE_JUMP } }, this.w(null, { upsert: true, returnDocument: 'after' }));
    for (const n of await this.c.networks.find({}, { projection: { _id: 1 } }).toArray()) {
      await this.c.audit.insertOne({ _id: await this.next('audit'), network: n._id, server: '', staffId: '', staffName: who, action: 'restore', detail: { held: held.filter(t => t.network === n._id).map(t => t._id), closed: closed.filter(m => m.network === n._id).map(m => m._id) }, at: now }, this.w(null));
    }
    return { held: held.map(t => t._id), lapsed, closed: closed.map(m => m._id), queueCursor: counter.seq };
  }
  // Opens or closes one member, or all of a network's ('all'), to new trips.
  async setOpen(id, server, open, actor = 'Staff') {
    await this.netOrFail(id);
    const filter = server === 'all' ? { network: id } : { _id: str(server), network: id };
    const r = await this.c.members.updateMany(filter, { $set: { open: open === true } });
    if (!r.matchedCount) throw refuse(404, 'That server is not in this network.', 'unknownServer');
    await this.c.audit.insertOne({ _id: await this.next('audit'), network: id, server: '', staffId: '', staffName: clean(actor, 64) || 'Staff', action: 'member.open', detail: { server, open: open === true }, at: this.now() });
    return this.network(id);
  }

  // --- in-game admin --------------------------------------------------------------------------------
  // The admin panel of a member server. The game server has checked `staff` against its own admin list; the network
  // must have inGameAdmin on. Everything is limited to what is the calling server's own, so one leaked server key
  // cannot act on the rest of the network: routes that start or end on it, its own open or closed state, and the
  // characters whose home it is. The start server is a network setting and only the owner sets it. `staff` is only
  // what the game server says, so the audit and the ledger record the calling server's id beside it.
  async admin(server, p) {
    const m = await this.membership(server.id);
    const net = await this.c.networks.findOne({ _id: m.network });
    if (net?.settings?.inGameAdmin !== true) throw failure(409, 'In-game admin is off for this network. The network owner turns it on with travel-admin network admin <network> on.', 'adminOff');
    const staffId = str(p?.staff?.steamId), staffName = clean(p?.staff?.name, 64);
    if (!STEAM64.test(staffId)) throw refuse(400, 'Name the staff member (Steam64).', 'invalid', 'staff');
    const actor = `${staffName || staffId} on ${(await this.serverView(m)).name} (${server.id})`;
    const id = m.network;
    const audit = async (action, detail) => this.c.audit.insertOne({ _id: await this.next('audit'), network: id, server: server.id, staffId, staffName, staffFrom: server.id, action, detail, at: this.now() }, this.w(null));
    // A character this server may act on: it lives here.
    const ownCharacter = async steamId => {
      if (!STEAM64.test(str(steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
      const c = await this.character(id, steamId);
      if (!c) throw failure(404, 'The network has never seen this character.', 'unknownCharacter');
      if (c.home !== server.id) throw failure(409, 'This character lives on another server. Act on it from there.', 'notYours');
      return c;
    };
    const ownRoute = async routeId => {
      const r = await this.route(id, str(routeId));
      if (!r) throw failure(404, 'Unknown route.', 'unknownRoute');
      if (r.from !== server.id && r.to !== server.id) throw failure(409, 'Change this route from one of its own servers.', 'notYours');
      return r;
    };
    const action = str(p?.action);
    if (action === 'overview') {
      const n = await this.network(id);
      const servers = [];
      for (const mem of await this.c.members.find({ network: id }).sort({ label: 1, _id: 1 }).toArray()) servers.push({ ...(await this.serverView(mem)), version: str(mem.beat?.version) });
      return { network: n.network, servers, routes: n.routes, me: server.id };
    }
    if (action === 'route.save') {
      const body = p?.route ?? {};
      if (body.from !== server.id && body.to !== server.id) throw failure(409, 'A route set up here must start or end on this server.', 'notYours');
      if (body.id) await ownRoute(body.id);
      const out = await this.saveRoute(id, body);
      await audit('route.save', { route: body.id || out.routes.at(-1)?.id || '', name: clean(body.name, 48) });
      return { routes: out.routes };
    }
    if (action === 'route.remove') {
      const r = await ownRoute(p?.routeId);
      const out = await this.removeRoute(id, r.id);
      await audit('route.remove', { route: r.id, name: r.name });
      return { routes: out.routes };
    }
    if (action === 'member.open') {
      const mem = await this.c.members.findOne({ _id: str(p?.server), network: id });
      if (!mem) throw failure(404, 'That server is not in this network.', 'unknownServer');
      if (mem._id !== server.id) throw failure(409, 'Open or close only this server from here. Each server opens and closes itself.', 'notYours');
      await this.c.members.updateOne({ _id: mem._id }, { $set: { open: p?.open === true } });
      await audit('member.open', { server: mem._id, open: p?.open === true });
      return { servers: (await this.network(id)).servers };
    }
    if (action === 'network.startServer') throw failure(409, 'Only the network owner sets the start server (travel-admin network start-server).', 'notYours');
    if (action === 'characters') return { characters: (await this.characters(id, { q: str(p?.q), limit: Math.min(100, Number(p?.limit) || 50), home: server.id })).characters };
    if (action === 'character') {
      const c = await ownCharacter(p?.steamId);
      const h = await this.history(id, p.steamId);
      return { character: { steamId: c.steamId, name: c.name, state: c.state, home: c.home, transfer: c.transfer, updatedAt: iso(c.updatedAt) }, trips: h.transfers.slice(0, 10), held: h.held.slice(0, 50).map(({ vehicle, group, ...x }) => x) };
    }
    if (action === 'character.hold' || action === 'character.release') {
      await ownCharacter(p?.steamId);
      // A release keeps the character here; moving it to another server is a send.
      if (str(p?.home) && p.home !== server.id) throw failure(409, 'Release a character here. To move it to another server, send it.', 'notYours');
      const out = await this.setState(id, str(p?.steamId), { state: action === 'character.hold' ? 'held' : 'home', home: str(p?.home) }, actor);
      await audit(action, { steamId: str(p?.steamId), home: out.home });
      return { character: out };
    }
    if (action === 'send') {
      await ownCharacter(p?.steamId);
      const out = await this.send(id, str(p?.steamId), str(p?.to), actor);
      await audit('send', { steamId: str(p?.steamId), to: str(p?.to) });
      return out;
    }
    throw failure(400, 'Unknown admin action.', 'unknownAction');
  }
  // `server` and `staff` (a Steam64 or a name) narrow it down; the console filters with them.
  async auditOf(id, limit = 100, { server = '', staff = '' } = {}) {
    await this.netOrFail(id);
    const filter = { network: id };
    if (server) filter.server = str(server);
    if (staff) filter.$or = [{ staffId: str(staff) }, { staffName: str(staff) }];
    return (await this.c.audit.find(filter).sort({ _id: -1 }).limit(Math.min(500, limit)).toArray()).map(a => ({ id: a._id, server: a.server, staffId: a.staffId, staffName: a.staffName, staffFrom: a.staffFrom ?? '', action: a.action, detail: a.detail, at: iso(a.at) }));
  }
  async saveRoute(id, p) {
    await this.netOrFail(id);
    const r = await this.parseRoute(id, p);
    const dest = await this.serverView(await this.c.members.findOne({ _id: r.to }));
    const bytes = boardRowBytes(r, dest.name, dest.world);
    if (bytes > BOARD_ROW_MAX) throw refuse(400, tooBig(bytes), 'invalid', 'route');
    const exists = await this.c.routes.findOne({ _id: r.id }, { projection: { network: 1 } });
    if (exists && exists.network !== id) throw refuse(409, 'That route id belongs to another network.', 'otherNetwork');
    if (!exists && await this.c.routes.countDocuments({ network: id }) >= ROUTES_MAX) throw refuse(409, `A network has at most ${ROUTES_MAX} routes.`, 'routesMax');
    await this.c.routes.updateOne({ _id: r.id }, { $set: { network: id, body: r }, $setOnInsert: { createdAt: this.now() } }, { upsert: true });
    return this.network(id);
  }
  async removeRoute(id, routeId) {
    await this.netOrFail(id);
    const r = await this.c.routes.deleteOne({ _id: str(routeId), network: id });
    if (!r.deletedCount) throw refuse(404, 'Unknown route.', 'unknownRoute');
    return this.network(id);
  }
  // Staff send a character to another server: queued to its home server, which runs the trip as if the player asked.
  async send(id, steamId, to, actor = 'Staff') {
    await this.netOrFail(id);
    if (!STEAM64.test(str(steamId))) throw refuse(400, 'Invalid Steam64.', 'invalid', 'steamId');
    const c = await this.character(id, steamId);
    if (!c || c.state !== 'home') throw refuse(409, 'Only a character at home on a server can be sent.', 'notHome');
    if (!(await this.c.members.findOne({ _id: str(to), network: id })) || to === c.home) throw refuse(400, 'Choose another server in this network.', 'invalid', 'to');
    await this.enqueue(c.home, 'send', { steamId, to, by: clean(actor, 64) || 'Staff' });
    return { ok: true, queuedOn: c.home };
  }
}
