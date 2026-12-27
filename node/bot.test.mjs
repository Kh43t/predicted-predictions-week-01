// Local assertions for the harvest bot's safety gates. Run: node node/bot.test.mjs
import assert from "node:assert";
import { symbolFor, groupKey, tagFor, assertPredictionOrder, sizeFor, exitDecision, dailyGate, snapPrice, CFG } from "./bot.mjs";

// Symbol mapping matches the venue's <MARKET>_YES|NO.POLYMARKET shape.
assert.equal(symbolFor("will-the-us-invade-cuba-in-2026", 1), "WILL_THE_US_INVADE_CUBA_IN_2026_NO.POLYMARKET");
assert.equal(symbolFor("nfl-cin-ind-2026-12-27", 0), "NFL_CIN_IND_2026_12_27_YES.POLYMARKET");
// Long slugs truncate to the venue's 64-char symbol cap with a hash tail.
const longSym = symbolFor("israel-x-iran-ceasefire-continues-through-december-31-415", 0, "12345");
assert.ok(longSym.length <= 64 && longSym.endsWith("_YES.POLYMARKET"), longSym);

// Correlated ladders share one bucket.
assert.equal(groupKey("will-bitcoin-dip-to-40k-in-december-2026"), "btc");
assert.equal(groupKey("will-bitcoin-reach-60k-in-december-2026"), "btc");
assert.equal(groupKey("cuban-regime-falls-in-2026"), "cuba");
assert.equal(groupKey("nba-ind-uta-2026-12-26"), "sport-nba");

// Tags are the exact mf1.<commit8>.<n> shape; a bad commit8 fails fast.
assert.equal(tagFor("0123abcd", 7), "mf1.0123abcd.7");
assert.throws(() => tagFor("nope", 1));

// Purity: only prediction contracts, tagged, under the size ceiling.
const good = {
  symbol: "X_YES.POLYMARKET", asset_class: "prediction", side: "buy",
  qty: "2000", limit_price: "0.95", client_order_id: "mf1.0123abcd.1",
};
assert.equal(assertPredictionOrder(good, 100000), true);
assert.throws(() => assertPredictionOrder({ ...good, asset_class: "crypto" }, 100000));
assert.throws(() => assertPredictionOrder({ ...good, symbol: "BTC-USD" }, 100000));
assert.throws(() => assertPredictionOrder({ ...good, client_order_id: "hello" }, 100000));
assert.throws(() => assertPredictionOrder({ ...good, qty: "30000" }, 100000)); // 28.5% of equity

// Sizing stays near 3.8% of equity and shrinks at the top of the band.
const mid = sizeFor(100000, 0.95) * 0.95;
assert.ok(mid > 3400 && mid < 4200, `mid notional ${mid}`);
assert.ok(sizeFor(100000, 0.975) * 0.975 < mid);

// Exit ladder: lock near par, trim a slip, stop a break.
assert.equal(exitDecision(0.95, 0.991, false), "take-profit");
assert.equal(exitDecision(0.95, 0.855, false), "stop");
assert.equal(exitDecision(0.95, 0.89, false), "trim");
assert.equal(exitDecision(0.95, 0.89, true), null);
assert.equal(exitDecision(0.95, 0.96, false), null);

// Daily gate halts both ways so one split cannot dominate the score.
assert.equal(dailyGate(100000, 98700), "loss-halt");
assert.equal(dailyGate(100000, 101300), "profit-lock");
assert.equal(dailyGate(100000, 100400), "open");
assert.ok(CFG.deployCapFrac <= 0.7 && CFG.groupCapFrac < CFG.deployCapFrac);

// Limit prices snap onto the instrument's tick (0.01 on some contracts).
assert.equal(snapPrice(0.923, 0.01, "up"), 0.93);
assert.equal(snapPrice(0.917, 0.01, "down"), 0.91);
assert.equal(snapPrice(0.941, 0.001, "up"), 0.941);

console.log("all bot gate assertions passed");
