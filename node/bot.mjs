// Steady Favorite Harvest — a diversified favorite-harvest bot for binary
// prediction contracts on predicted.gg (paper only, cash-paid, no leverage).
//
// Idea: the score is annualized MPPM(gamma=10) over eight UTC day splits, so
// variance is taxed hard and one deep red day can erase a week of small gains.
// Instead of betting on longshots, this bot buys many unrelated heavy
// favorites (ask roughly 0.88-0.975) that resolve inside the race window and
// lets time pull their price toward 1.00. Each position is small (about 2% of
// equity), correlated clusters share an exposure cap, a price stop cuts a
// position whose story breaks, profit is locked near 0.99, and a daily loss
// halt plus a daily profit lock keep every split's return narrow.
//
// Prices come from Polymarket's public gamma/CLOB endpoints (predicted.gg
// serves no quotes); orders go to predicted.gg with asset_class "prediction"
// only, tagged mf1.<commit8>.<n> with a persistent counter.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const STATE_PATH = process.env.STATE_FILE || new URL("./bot-state.json", import.meta.url).pathname;
const DRY = process.env.DRY_RUN === "1";
const RACE_END = Date.parse(process.env.RACE_END || "2027-01-02T23:47:00Z");
const CYCLE_MS = Number(process.env.CYCLE_MS || 120000);

export const CFG = {
  askMin: 0.875,          // below this the "favorite" is not heavy enough
  askMax: 0.988,          // above this the remaining edge is thinner than costs
  maxSpread: 0.025,
  minLiquidity: 8000,
  minVolume24: 1500,
  perMarketFrac: 0.038,   // ~3.8% of equity per contract (the venue lists few)
  groupCapFrac: 0.11,     // correlated cluster ceiling
  deployCapFrac: 0.65,    // never have more than 65% of equity at work
  maxPositions: 30,
  takeProfitBid: 0.99,    // lock in once the bid is a cent from par
  trimDrop: 0.055,        // halve a position that slips this far
  stopDrop: 0.09,         // exit fully when the story breaks
  dailyLossHalt: 0.012,   // stop opening after a -1.2% day
  dailyProfitLock: 0.012, // stop opening after a +1.2% day
  staleBuyMs: 10 * 60 * 1000,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const num = (v) => (v === undefined || v === null ? NaN : Number(v));
const round3 = (v) => Math.round(v * 1000) / 1000;

export function symbolFor(slug, sideIndex, token = "") {
  // The venue caps symbols at 64 chars: a longer slug name is truncated and
  // disambiguated with the first 8 hex of sha256("<NAME>:<token id>").
  const suffix = `_${sideIndex === 0 ? "YES" : "NO"}.POLYMARKET`;
  let base = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const room = 64 - suffix.length;
  if (base.length > room) {
    const hash = createHash("sha256").update(`${base}:${token}`).digest("hex").slice(0, 8).toUpperCase();
    base = `${base.slice(0, room - 9).replace(/_+$/, "")}_${hash}`;
  }
  return base + suffix;
}

// Crude correlation buckets: threshold ladders on one underlying, one
// country's headlines, and one sports league all move together.
export function groupKey(slug) {
  const s = String(slug).toLowerCase();
  if (/bitcoin|btc/.test(s)) return "btc";
  if (/ethereum|\beth\b/.test(s)) return "eth";
  if (/cuba|cuban/.test(s)) return "cuba";
  if (/russia|ukraine|putin/.test(s)) return "russia-ukraine";
  if (/trump/.test(s)) return "trump";
  if (/iran|israel/.test(s)) return "iran-israel";
  if (/elon-musk/.test(s)) return "elon-tweets";
  if (/best-ai-model/.test(s)) return "best-ai-model";
  if (/fed|rate-cut|interest-rate/.test(s)) return "fed";
  const league = s.match(/^(nfl|nba|nhl|mlb|epl|lal|ucl|atp|wta|ufc|f1)-/);
  if (league) return "sport-" + league[1];
  return s.split("-").slice(0, 3).join("-");
}

export function tagFor(commit8, n) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");
  return `mf1.${commit8}.${n}`;
}

// Purity gate: this entry may only ever fill prediction contracts, long only,
// sized under the venue's 25%-of-equity single-order ceiling.
export function assertPredictionOrder(order, equity) {
  if (order.asset_class !== "prediction") throw new Error("out-of-class order blocked");
  if (!/_(YES|NO)\.POLYMARKET$/.test(order.symbol)) throw new Error("non-prediction symbol blocked");
  if (order.side !== "buy" && order.side !== "sell") throw new Error("bad side");
  const notional = num(order.qty) * num(order.limit_price);
  if (!(notional > 0)) throw new Error("bad notional");
  if (order.side === "buy" && equity > 0 && notional > 0.24 * equity) {
    throw new Error("order over 24% of equity blocked");
  }
  if (!/^mf1\.[0-9a-f]{8}\.\d+$/.test(order.client_order_id)) throw new Error("untagged order blocked");
  return true;
}

export function sizeFor(equity, ask) {
  // Slightly larger in the sweet spot, smaller at the very top of the band
  // where a surprise costs the most relative to the remaining gain.
  const tilt = ask > 0.96 ? 0.8 : ask > 0.93 ? 1.0 : 0.9;
  const dollars = equity * CFG.perMarketFrac * tilt;
  return Math.floor((dollars / ask) * 100) / 100;
}

export function exitDecision(entryPrice, bid, alreadyTrimmed) {
  if (!(bid > 0)) return null;
  if (bid >= CFG.takeProfitBid) return "take-profit";
  if (bid <= entryPrice - CFG.stopDrop) return "stop";
  if (!alreadyTrimmed && bid <= entryPrice - CFG.trimDrop) return "trim";
  return null;
}

export function dailyGate(dayStartEquity, equity) {
  if (!(dayStartEquity > 0)) return "open";
  const r = equity / dayStartEquity - 1;
  if (r <= -CFG.dailyLossHalt) return "loss-halt";
  if (r >= CFG.dailyProfitLock) return "profit-lock";
  return "open";
}

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch { /* fall through */ }
  }
  return { seq: 0, entries: {}, pending: {}, disabled: {}, day: "", dayStartEquity: 0, instrumentOk: {} };
}
function saveState(st) { writeFileSync(STATE_PATH, JSON.stringify(st, null, 1)); }

async function fetchJson(url, opts = {}, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(20000) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      if (res.ok) return body;
      const err = new Error(`HTTP ${res.status} ${url.split("?")[0]} ${text.slice(0, 160)}`);
      err.status = res.status; err.body = body;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw err;
      lastErr = err;
    } catch (e) {
      if (e.status && e.status < 500 && e.status !== 429) throw e;
      lastErr = e;
    }
    await sleep(1500 * (i + 1));
  }
  throw lastErr;
}

const venue = (path, opts = {}) => fetchJson(API + path, {
  ...opts,
  headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(opts.headers || {}) },
});

function parseList(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") { try { return JSON.parse(v); } catch { return []; } }
  return [];
}

// The venue lists only a curated subset of Polymarket markets (about fifty
// binary events when this was written), so candidates are intersected with
// the venue's own instrument list before any order is considered.
async function venueUniverse() {
  if (DRY && !KEY) return null;
  const page = await venue("/v1/instruments?asset_class=prediction&resolution_status=open&limit=500");
  const map = new Map();
  for (const ins of page?.items || []) {
    // Some contracts tick in 0.01, others 0.001; a limit off-tick is refused.
    if (ins.tradable && !ins.close_only) map.set(ins.symbol, num(ins.price_increment) || 0.001);
  }
  return map;
}

export function snapPrice(price, increment, direction) {
  const steps = price / increment;
  const snapped = (direction === "up" ? Math.ceil(steps - 1e-9) : Math.floor(steps + 1e-9)) * increment;
  return Math.round(snapped * 10000) / 10000;
}

// Scan Polymarket's most-traded open markets and keep the heavy favorites
// that resolve inside the race window with a tight, deep book.
async function scanCandidates(now, universe) {
  const out = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const page = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    if (!Array.isArray(page) || page.length === 0) break;
    for (const m of page) {
      if (!m.slug || m.acceptingOrders === false || m.enableOrderBook === false) continue;
      const end = Date.parse(m.endDate || "");
      if (!(end > now + 2 * 3600e3 && end <= RACE_END + 35 * 24 * 3600e3)) continue;
      const prices = parseList(m.outcomePrices).map(Number);
      const tokens = parseList(m.clobTokenIds);
      if (prices.length !== 2 || tokens.length !== 2) continue;
      const side = prices[0] >= prices[1] ? 0 : 1;
      const fav = prices[side];
      if (fav < CFG.askMin - 0.01 || fav > CFG.askMax + 0.01) continue;
      if (num(m.liquidityNum ?? m.liquidity) < CFG.minLiquidity) continue;
      if (num(m.volume24hr) < CFG.minVolume24) continue;
      const symbol = symbolFor(m.slug, side, String(tokens[side]));
      if (universe && !universe.has(symbol)) continue;
      const increment = universe?.get(symbol) || 0.001;
      out.push({
        slug: m.slug, side, token: String(tokens[side]), mid: fav, end, symbol, increment,
        group: groupKey(m.slug),
        liquidity: num(m.liquidityNum ?? m.liquidity), question: m.question || m.slug,
      });
    }
  }
  // Prefer sooner resolution (faster convergence), then deeper books.
  out.sort((a, b) => (a.end - b.end) || (b.liquidity - a.liquidity));
  return out;
}

async function bookTop(token) {
  const b = await fetchJson(`https://clob.polymarket.com/book?token_id=${token}`);
  const bids = (b.bids || []).map((x) => ({ p: Number(x.price), s: Number(x.size) })).filter((x) => x.p > 0);
  const asks = (b.asks || []).map((x) => ({ p: Number(x.price), s: Number(x.size) })).filter((x) => x.p > 0);
  if (!bids.length || !asks.length) return null;
  const bid = Math.max(...bids.map((x) => x.p));
  const ask = Math.min(...asks.map((x) => x.p));
  const askDepth = asks.filter((x) => x.p <= ask + 0.01).reduce((s, x) => s + x.s, 0);
  return { bid, ask, askDepth };
}

async function instrumentTradable(st, symbol) {
  if (st.instrumentOk[symbol]) return true;
  try {
    const ins = await venue(`/v1/instruments/${encodeURIComponent(symbol)}`);
    const ok = ins && ins.asset_class === "prediction" && ins.tradable === true &&
      ins.resolution_status === "open" && ins.close_only !== true;
    if (ok) st.instrumentOk[symbol] = true;
    return ok;
  } catch (e) {
    if (e.status === 404) { st.disabled[symbol] = "no such instrument"; return false; }
    throw e;
  }
}

async function placeOrder(st, equity, fields) {
  st.seq += 1;
  const order = { ...fields, client_order_id: tagFor(DRY && !COMMIT8 ? "00000000" : COMMIT8, st.seq) };
  assertPredictionOrder(order, equity);
  saveState(st); // persist the counter before sending, never reuse a tag
  if (DRY) { log("DRY order", JSON.stringify(order)); return { order: { id: "dry", status: "dry" } }; }
  try {
    const res = await venue("/v1/orders", { method: "POST", body: JSON.stringify(order) });
    log("order accepted", order.client_order_id, order.side, order.symbol, order.qty, "@", order.limit_price,
      "status", res?.order?.status, "filled", res?.order?.filled_qty);
    return res;
  } catch (e) {
    // A structural refusal (bad symbol/side/size rule) must not be retried
    // every cycle: disable that symbol and move on.
    if (e.status >= 400 && e.status < 500) {
      st.disabled[order.symbol] = `HTTP ${e.status}: ${String(e.message).slice(0, 120)}`;
      saveState(st);
      log("order refused, symbol disabled", order.symbol, e.message);
      return null;
    }
    throw e;
  }
}

async function cycle(st) {
  const now = Date.now();
  const account = DRY && !KEY ? { equity: "100000", cash: "100000" } : await venue("/v1/account");
  const equity = num(account.equity);
  const positions = DRY && !KEY ? [] : ((await venue("/v1/positions"))?.items || []);
  const held = new Map(positions.filter((p) => num(p.qty) > 0).map((p) => [p.symbol, p]));

  const today = new Date(now).toISOString().slice(0, 10);
  if (st.day !== today) { st.day = today; st.dayStartEquity = equity; }
  const gate = dailyGate(st.dayStartEquity, equity);
  log(`equity ${equity.toFixed(2)} cash ${account.cash} positions ${held.size} gate ${gate}`);

  const universe = await venueUniverse().catch((e) => { log("universe fetch failed:", e.message); return null; });
  const candidates = await scanCandidates(now, universe);
  const bySymbol = new Map(candidates.map((c) => [c.symbol, c]));

  // --- exits first: lock, trim, or stop held contracts ---
  for (const [symbol, pos] of held) {
    const meta = st.entries[symbol];
    const cand = bySymbol.get(symbol);
    const token = meta?.token || cand?.token;
    if (!token) continue;
    const top = await bookTop(token).catch(() => null);
    if (!top) continue;
    const entry = meta?.entryPrice || num(pos.avg_cost);
    let decision = exitDecision(entry, top.bid, meta?.trimmed);
    if (now > RACE_END - 3 * 3600e3 && top.bid >= 0.985) decision = "take-profit";
    if (!decision) continue;
    const heldQty = num(pos.qty);
    const qty = decision === "trim" ? Math.floor(heldQty / 2 * 100) / 100 : heldQty;
    if (qty < 5) continue;
    log("exit", decision, symbol, "bid", top.bid, "entry", entry, "qty", qty);
    const increment = universe?.get(symbol) || meta?.increment || 0.001;
    const res = await placeOrder(st, equity, {
      symbol, asset_class: "prediction", side: "sell", type: "limit",
      time_in_force: "gtc", qty: String(qty),
      limit_price: String(snapPrice(Math.max(0.01, top.bid - 0.003), increment, "down")),
      position_effect: "close",
    });
    if (res && meta) {
      if (decision === "trim") meta.trimmed = true;
      else delete st.entries[symbol];
    }
  }

  // --- cancel stale unfilled buys so capital is not parked in dead limits ---
  if (!DRY) {
    for (const [symbol, pend] of Object.entries(st.pending)) {
      if (now - pend.at < CFG.staleBuyMs) continue;
      try {
        await venue(`/v1/orders/${pend.orderId}`, { method: "DELETE" });
        log("cancelled stale buy", symbol, pend.orderId);
      } catch (e) { log("cancel failed", symbol, e.message); }
      delete st.pending[symbol];
    }
  }

  // --- entries ---
  if (gate !== "open") { log("entries paused:", gate); saveState(st); return; }
  if (now > RACE_END - 12 * 3600e3) { log("too close to race end for new entries"); saveState(st); return; }

  let deployed = [...held.values()].reduce((s, p) => s + Math.abs(num(p.market_value) || num(p.cost_basis) || 0), 0);
  const groupExposure = {};
  for (const [symbol, p] of held) {
    const g = st.entries[symbol]?.group || groupKey(symbol.toLowerCase());
    groupExposure[g] = (groupExposure[g] || 0) + Math.abs(num(p.market_value) || num(p.cost_basis) || 0);
  }

  let opened = 0;
  for (const c of candidates) {
    if (held.size + opened >= CFG.maxPositions) break;
    if (st.pending[c.symbol] || st.disabled[c.symbol]) continue;
    if (deployed >= equity * CFG.deployCapFrac) break;
    const top = await bookTop(c.token).catch(() => null);
    if (!top) continue;
    // Contracts resolving after the race only count at their mark, so demand
    // more headroom from them than from in-window resolutions.
    const askCap = c.end <= RACE_END + 6 * 3600e3 ? CFG.askMax : 0.965;
    if (top.ask < CFG.askMin || top.ask > askCap) continue;
    if (top.ask - top.bid > CFG.maxSpread) continue;
    // Scale in over two tranches: the first buy takes about 55% of the target
    // size, a later cycle tops up a position still under 80% of target. This
    // halves the cost of a bad first print in a thin book.
    const targetQty = sizeFor(equity, top.ask);
    const heldQty = held.has(c.symbol) ? num(held.get(c.symbol).qty) : 0;
    if (heldQty >= targetQty * 0.8) continue;
    const qty = heldQty > 0
      ? Math.floor((targetQty - heldQty) * 100) / 100
      : Math.floor(targetQty * 0.55 * 100) / 100;
    const notional = qty * top.ask;
    if (qty < 5 || top.askDepth < qty * 0.4) continue;
    if ((groupExposure[c.group] || 0) + notional > equity * CFG.groupCapFrac) continue;
    if (deployed + notional > equity * CFG.deployCapFrac) continue;
    if (!DRY && !(await instrumentTradable(st, c.symbol))) continue;
    log("candidate", c.symbol, "ask", top.ask, "bid", top.bid, "qty", qty,
      "ends", new Date(c.end).toISOString(), c.question.slice(0, 60));
    const res = await placeOrder(st, equity, {
      symbol: c.symbol, asset_class: "prediction", side: "buy", type: "limit",
      time_in_force: "gtc", qty: String(qty),
      limit_price: String(snapPrice(Math.min(0.99, top.ask + 0.003), c.increment, "up")),
      position_effect: "open",
    });
    if (res) {
      if (heldQty === 0) opened += 1;
      deployed += notional;
      groupExposure[c.group] = (groupExposure[c.group] || 0) + notional;
      const prev = st.entries[c.symbol];
      st.entries[c.symbol] = {
        entryPrice: prev?.entryPrice ?? top.ask, token: c.token, group: c.group,
        slug: c.slug, at: prev?.at ?? now, trimmed: prev?.trimmed ?? false, increment: c.increment,
      };
      if (res.order?.id && res.order.status !== "filled") {
        st.pending[c.symbol] = { orderId: res.order.id, at: now };
      }
    }
    await sleep(400);
  }
  log(`cycle done: opened ${opened}, deployed ~${deployed.toFixed(0)} (${(100 * deployed / equity).toFixed(1)}% of equity)`);
  saveState(st);
}

async function main() {
  if (!DRY && !KEY) throw new Error("CT_API_KEY is required");
  if (!DRY) tagFor(COMMIT8, 0); // fail fast on a bad commit tag
  const st = loadState();
  log("steady-favorite-harvest starting", DRY ? "(dry run)" : "", "commit8", COMMIT8 || "-");
  for (;;) {
    try { await cycle(st); } catch (e) { log("cycle error:", e.message); }
    if (DRY) break;
    if (Date.now() > RACE_END + 30 * 60 * 1000) { log("race over, exiting"); break; }
    await sleep(CYCLE_MS);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
