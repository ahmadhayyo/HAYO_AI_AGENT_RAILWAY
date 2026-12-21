// node scripts/signal-replay.mjs <directory with daily 1s CSVs and optional data/5m/*.csv>
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  evaluate,
  required,
  contiguous,
  rollup,
  quality,
  quiet,
  basket,
  selectSuper,
  fusionEngines,
  confluenceEngines,
} from "../src/hayo/signal-engine.ts";
import { homedir } from "node:os";
const root = process.argv[2],
  results = {},
  counts = {},
  inputs = [];
function record(key, dir, entry, exit, series) {
  const r = (results[key] ??= { n: 0, w: 0, l: 0, tie: 0, streak: 0, max: 0, returns: 0 });
  if (series !== r.series) {
    r.series = series;
    r.streak = 0;
  }
  const d = dir * (exit - entry);
  r.n++;
  if (d > 0) {
    r.w++;
    r.streak = 0;
  } else if (d < 0) {
    r.l++;
    r.streak++;
    r.max = Math.max(r.max, r.streak);
  } else r.tie++;
  r.returns = +(r.w * 0.85 - r.l).toFixed(2);
}
function read(file, k) {
  return readFileSync(file, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [t, o, h, l, c] = line.split(",", 5).map(Number);
      return { t: t / k, o, h, l, c };
    });
}
function run(raw, from, id, group) {
  inputs.push({ id, group, n: raw.length, first: raw[0].t, last: raw.at(-1).t });
  const all = new Map(),
    cursor = new Map(),
    until = raw.at(-1).t + from;
  function window(s, t) {
    if (!all.has(s)) all.set(s, s === from ? raw : rollup(raw, from, s, until));
    const a = all.get(s);
    let i = cursor.get(s) || 0;
    while (i < a.length && a[i].t + s <= t) i++;
    cursor.set(s, i);
    return a.slice(Math.max(0, i - 90), i);
  }
  // Every replay decision uses one as-of time. Next bucket open to its close, ties refunded.
  const memo = new Map(),
    busy = new Map();
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i].t;
    if (t % 5) continue;
    const cached = (s) => {
      let r = memo.get(s),
        end = Math.floor(t / s) * s;
      if (r?.end === end) return r;
      const b = contiguous(window(s, t), s);
      r = { b, end, ready: quality(b, s, t) === "ready" };
      memo.set(s, r);
      return r;
    };
    const fusion = (s) => {
      const w = cached(s);
      if (!w.ready) return null;
      if (!w.f)
        w.f = {
          sec: s,
          flat: quiet(w.b),
          votes: fusionEngines(w.b, s)
            .votes.slice(0, 4)
            .map((x) => x.vote),
          confirms: confluenceEngines(w.b, s).signals.map((x) => x.vote),
        };
      return w.f;
    };
    const save = (key, d, s) => {
      const end = raw[i + s / from - 1];
      if (!end || end.t !== t + s - from || t < (busy.get(key) ?? 0)) return;
      busy.set(key, t + s);
      record(group + "/" + key, d, raw[i].o, end.c, id);
    };
    if (from === 1 && cached(900).ready) {
      const frames = basket.map(fusion);
      if (frames.every(Boolean))
        for (const strict of [false, true]) {
          const x = selectSuper(frames, strict);
          if (x && t % x.sec === 0) save(strict ? "super3" : "super", x.dir, x.sec);
        }
    }
    for (const sec of from === 1 ? [5, 10, 15, 30, 60] : from === 60 ? [120, 180, 300, 900] : [900]) {
      if (t % sec || !required(sec).every((s) => cached(s).ready)) continue;
      const k = group + "/" + sec,
        c = (counts[k] ??= { checked: 0, flat: 0, legacy8: 0 });
      c.checked++;
      const f = fusion(sec);
      if (f.flat) {
        c.flat++;
        continue;
      }
      if ([...f.votes, ...f.confirms].every((v) => v && v === f.votes[0])) c.legacy8++;
      const r = evaluate(new Map(required(sec).map((s) => [s, cached(s).b])), sec);
      if (r.dir) {
        save(sec + "/v2", r.dir, sec);
        if (from === 1)
          for (const delay of [0, 1, 2]) {
            const e = raw[i + delay],
              last = raw[i + delay + sec - 1];
            if (last && last.t === t + delay + sec - 1 && Math.abs(e.o - r.bar.c) <= 0.65 * r.a)
              record(group + "/" + sec + "/delay" + delay, r.dir, e.o, last.c, id);
            // Also test the user's fixed one-minute expiry independently of the chart frame.
            const exit = raw[i + delay + 59];
            if (
              (sec === 5 || sec === 15) &&
              exit &&
              exit.t === t + delay + 59 &&
              Math.abs(e.o - r.bar.c) <= 0.65 * r.a
            )
              record(group + "/" + sec + "/expiry60-delay" + delay, r.dir, e.o, exit.c, id);
          }
        for (const [j, route] of r.routes.entries()) if (route.dir) save(sec + "/engine" + j, r.dir, sec);
      }
    }
  }
}
for (const file of readdirSync(root)
  .filter((f) => /^(BTC|ETH)USDT-1s-.*csv$/.test(f))
  .sort()) {
  run(read(join(root, file), 1e6), 1, file, file.includes("2026-") ? "held" : "dev");
}
const fx = join(root, "data", "5m");
if (existsSync(fx))
  for (const file of readdirSync(fx)
    .filter((x) => x.endsWith(".csv"))
    .sort())
    run(read(join(fx, file), 1), 300, file, "fx");
if (process.argv.includes("--mt4")) {
  const base = join(process.env.APPDATA ?? homedir(), "MetaQuotes", "Terminal");
  const sources = new Map();
  for (const folder of readdirSync(base)) {
    const hist = join(base, folder, "history");
    if (!existsSync(hist)) continue;
    for (const dir of readdirSync(hist, { withFileTypes: true }).filter((x) => x.isDirectory())) {
      for (const name of readdirSync(join(hist, dir.name))) {
        if (
          !/^(EURUSD|GBPUSD|USDJPY|GBPJPY|USDCHF|AUDUSD|NZDUSD|USDCAD|EURGBP|EURJPY|EURCHF|AUDCAD|XAUUSD|XAGUSD|GOLD|SILVER)1\.hst$/i.test(
            name,
          )
        )
          continue;
        const buf = readFileSync(join(hist, dir.name, name));
        if (buf.length > 60148 && buf.readInt32LE() === 401 && buf.length > (sources.get(name)?.length ?? 0))
          sources.set(name, buf);
      }
    }
  }
  for (const [name, b] of sources) {
    const rows = [];
    for (let j = 148; j + 120 <= b.length; j += 60)
      rows.push({
        t: Number(b.readBigInt64LE(j)),
        o: b.readDoubleLE(j + 8),
        h: b.readDoubleLE(j + 16),
        l: b.readDoubleLE(j + 24),
        c: b.readDoubleLE(j + 32),
      });
    run(rows, 60, name, /^(GOLD|XAU)/i.test(name) ? "gold" : /^(SILVER|XAG)/i.test(name) ? "silver" : "mt4");
  }
}
console.log(JSON.stringify({ counts, results, inputs }, null, 1));
