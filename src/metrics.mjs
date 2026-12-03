// Copyright (c) 2026 Highwatch. Source-available, not open source: see LICENSE.
// Counters for GET /v1/metrics, in Prometheus text format, and the per-key rate limits. Labels are route templates,
// codes, outcomes, states and network or server ids. Never a Steam64, a name, a key or a transfer id: a label holds a
// small, fixed set of values.

const escape = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labelText = labels => { const keys = Object.keys(labels).sort(); return keys.length ? `{${keys.map(k => `${k}="${escape(labels[k])}"`).join(',')}}` : ''; };

export class Metrics {
  constructor() { this.series = new Map(); this.help = new Map(); }
  describe(name, type, help) { this.help.set(name, { type, help }); return this; }
  inc(name, labels = {}, by = 1) {
    const key = name + labelText(labels);
    const s = this.series.get(key);
    if (s) s.value += by; else this.series.set(key, { name, labels, value: by });
  }
  // A request's time: a sum, a count and the slowest, per label set.
  observe(name, labels, seconds) {
    this.inc(`${name}_sum`, labels, seconds);
    this.inc(`${name}_count`, labels, 1);
    const key = `${name}_max${labelText(labels)}`;
    const s = this.series.get(key);
    if (!s) this.series.set(key, { name: `${name}_max`, labels, value: seconds, max: true });
    else if (seconds > s.value) s.value = seconds;
  }
  value(name, labels = {}) { return this.series.get(name + labelText(labels))?.value ?? 0; }
  // `gauges` are read at scrape time: [{name, labels, value}].
  render(gauges = []) {
    // One family per name; a summary's _sum and _count belong to its base name.
    const family = name => (this.help.has(name) ? name : name.replace(/_(sum|count)$/, ''));
    const rows = [...this.series.values(), ...gauges].sort((a, b) => family(a.name).localeCompare(family(b.name)) || a.name.localeCompare(b.name) || labelText(a.labels).localeCompare(labelText(b.labels)));
    const out = [], said = new Set();
    for (const r of rows) {
      const base = family(r.name), h = this.help.get(base);
      if (h && !said.has(base)) { said.add(base); out.push(`# HELP ${base} ${h.help}`, `# TYPE ${base} ${h.type}`); }
      out.push(`${r.name}${labelText(r.labels)} ${Number.isFinite(r.value) ? +r.value.toFixed(6) : 0}`);
    }
    return out.join('\n') + '\n';
  }
}

// A token bucket per key: `burst` tokens, refilled at `perSecond`. take() is false when the bucket is empty. Buckets
// that are full again are forgotten, so many keys cannot grow the map without end.
export class Buckets {
  constructor({ perSecond, burst, now = Date.now }) { this.perSecond = perSecond; this.burst = burst; this.now = now; this.map = new Map(); }
  take(key, cost = 1) {
    if (!(this.perSecond > 0) || !(this.burst > 0)) return true;
    const t = this.now();
    let b = this.map.get(key);
    if (!b) { b = { tokens: this.burst, at: t }; this.map.set(key, b); }
    b.tokens = Math.min(this.burst, b.tokens + ((t - b.at) / 1000) * this.perSecond);
    b.at = t;
    if (this.map.size > 10000) for (const [k, v] of this.map) if (v.tokens + ((t - v.at) / 1000) * this.perSecond >= this.burst) this.map.delete(k);
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }
}
