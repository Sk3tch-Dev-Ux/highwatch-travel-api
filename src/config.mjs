// Copyright (c) 2026 Highwatch. Source-available, not open source: see LICENSE.
// Settings come from the environment (or a .env file, which `npm start` reads). Every value is checked here, so a
// typo stops the service at start with a plain message instead of failing later.

// The travel-admin CLI talks to the database directly and needs no admin token: { requireToken: false }.
export function readConfig(env = process.env, { requireToken = true } = {}) {
  const mongoUrl = String(env.TRAVEL_MONGO_URL ?? '').trim();
  if (!/^mongodb(\+srv)?:\/\/\S+$/.test(mongoUrl)) throw new Error('Set TRAVEL_MONGO_URL to your MongoDB connection string, for example mongodb://travel:PASSWORD@127.0.0.1:27017/highwatch_travel (see docs/mongodb-setup.md).');
  // The database is the one named in the URL's path, else TRAVEL_DB, else highwatch_travel.
  let urlDb = '';
  try { urlDb = decodeURIComponent(new URL(mongoUrl.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.slice(1)); } catch { urlDb = ''; }
  const dbName = String(env.TRAVEL_DB ?? '').trim() || urlDb || 'highwatch_travel';
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(dbName)) throw new Error('TRAVEL_DB must be 1 to 63 letters, digits, _ or -.');
  const adminToken = String(env.TRAVEL_ADMIN_TOKEN ?? '').trim();
  if (requireToken && !/^[A-Za-z0-9_-]{43,128}$/.test(adminToken)) throw new Error('Set TRAVEL_ADMIN_TOKEN to a generated token of at least 32 bytes. `npm run admin -- token` prints one.');
  const host = String(env.TRAVEL_HOST ?? '127.0.0.1').trim();
  if (!['127.0.0.1', '::1', '0.0.0.0', '::'].includes(host)) throw new Error('TRAVEL_HOST must be 127.0.0.1, ::1, 0.0.0.0 or ::.');
  const port = env.TRAVEL_PORT === undefined || env.TRAVEL_PORT === '' ? 6070 : Number(env.TRAVEL_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('TRAVEL_PORT must be a port number.');
  // Behind a reverse proxy (Caddy, nginx), the client address for the failed-key limiter is the last X-Forwarded-For entry.
  const trustProxy = ['1', 'true', 'yes'].includes(String(env.TRAVEL_TRUST_PROXY ?? '').trim().toLowerCase());
  // The web console at /console. On unless switched off; it binds wherever the API binds.
  const consoleSetting = String(env.TRAVEL_CONSOLE ?? '').trim().toLowerCase();
  if (consoleSetting && !['1', 'true', 'yes', 'on', '0', 'false', 'no', 'off'].includes(consoleSetting)) throw new Error('TRAVEL_CONSOLE must be on or off (1 or 0).');
  const consoleOn = !['0', 'false', 'no', 'off'].includes(consoleSetting);
  // How long a landed trip's snapshot is kept for crash repair, in hours. 0 deletes it at land, as before 1.5.0.
  const keepHours = env.TRAVEL_KEEP_LANDED_HOURS === undefined || env.TRAVEL_KEEP_LANDED_HOURS === '' ? 24 : Number(env.TRAVEL_KEEP_LANDED_HOURS);
  if (!Number.isInteger(keepHours) || keepHours < 0 || keepHours > 168) throw new Error('TRAVEL_KEEP_LANDED_HOURS must be a whole number of hours from 0 to 168.');
  // Rate limits per server key; 0 turns one off (README, "Security").
  const whole = (name, fallback, max) => {
    const raw = env[name];
    const n = raw === undefined || raw === '' ? fallback : Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${name} must be a whole number from 0 to ${max}.`);
    return n;
  };
  const limits = { perSecond: whole('TRAVEL_RATE_PER_SECOND', 20, 10000), burst: whole('TRAVEL_RATE_BURST', 400, 100000), chatPerMinute: whole('TRAVEL_CHAT_PER_MINUTE', 60, 10000), newPerHour: whole('TRAVEL_NEW_CHARACTERS_PER_HOUR', 1000, 1000000) };
  // Retention: settled trips are kept this many days (0 for ever); chat and staff sends wait this many hours.
  const keepTransfersDays = whole('TRAVEL_KEEP_TRANSFERS_DAYS', 180, 3650);
  const keepQueueHours = whole('TRAVEL_KEEP_QUEUE_HOURS', 1, 168);
  if (!keepQueueHours) throw new Error('TRAVEL_KEEP_QUEUE_HOURS must be a whole number from 1 to 168.');
  return { mongoUrl, dbName, adminToken, host, port, trustProxy, console: consoleOn, keepLandedMs: keepHours * 3600000, limits, keepTransfersMs: keepTransfersDays * 86400000, keepQueueMs: keepQueueHours * 3600000 };
}
