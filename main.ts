// The Crowd Ledger: a deterministic paper bot for a six-hour pump.fun replay.
//
// Research on the dev tape said the durable shape is not a launch snipe or a
// generic dip: it is an older coin whose buying is widely dispersed, whose
// all-time high is well behind it, and which has begun to rebound while net
// flow is positive again. This bot keeps a ledger of exactly that evidence
// per coin, takes only a few such positions, ladders in under the 1% reserve
// cap, adds real size only to positions already winning, and runs cheap
// paced probes for the twenty-round-trip guardrail. No clock, no randomness,
// no network: every decision comes from replay events alone, so the two
// graded executions agree byte for byte.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const P = {
  rqLo: 9, rqHi: 65, dipLo: 0.12, dipHi: 0.8, athAge: 4000, reb: 0,
  buyers: 4, age: 800, cumBuy: 60, disp: 6, topShare: 0.18,
  frac: 0.24, maxSol: 5, addWin: 2000, addMin: 0.82, addMax: 99,
  winAdd: 0.3, winRatio: 1.15, stop: 0.78, hold: 10000, tp: 2.5,
  trailArm: 1.5, trail: 0.72, chk: 5000, chkMin: 1.03, stall: 999999,
  probeEvery: 1800,
};

type Tape = { slot: number; user: string; buy: boolean; sol: number };
type Coin = {
  tape: Tape[]; ticks: { slot: number; p: number }[];
  ath: number; athSlot: number; last: number; created: number;
  cumBuyers: Set<string>; buySol: Map<string, number>; totBuy: number;
  traded: boolean; coreDone: boolean; kind: string; born: number;
  target: number; peakRatio: number; checked: boolean;
};
const coins = new Map<string, Coin>();
const closed = new Set<string>();
let lastProbe = -1000000;

function coin(m: string, slot: number): Coin {
  let c = coins.get(m);
  if (!c) {
    c = { tape: [], ticks: [], ath: 0, athSlot: slot, last: slot, created: slot,
      cumBuyers: new Set(), buySol: new Map(), totBuy: 0, traded: false,
      coreDone: false, kind: '', born: 0, target: 0, peakRatio: 0, checked: false };
    coins.set(m, c);
  }
  return c;
}
const priceOf = (cv: any) => Number(cv.virtual_quote_reserves) / Math.max(1, Number(cv.virtual_token_reserves));

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const pending = new Set([...state.pending.values()].map((p: any) => p.order.mint));
    for (const f of batch.fills) if (f.side === 'sell' && f.status === 'filled') closed.add(f.mint);

    const fresh: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') { coin(e.mint, slot).created = slot; continue; }
      if (e.event !== 'TradeEvent') continue;
      const cv = state.curves.get(e.mint); if (!cv) continue;
      const c = coin(e.mint, cv.created_slot ?? slot);
      const p = priceOf(cv), sol = Number(e.quote_amount) / SOL;
      if (p >= c.ath) { c.ath = p; c.athSlot = slot; }
      c.last = slot;
      c.tape.push({ slot, user: e.user, buy: e.is_buy, sol });
      c.ticks.push({ slot, p });
      while (c.tape.length && c.tape[0].slot <= slot - 2000) c.tape.shift();
      while (c.ticks.length && c.ticks[0].slot <= slot - 2000) c.ticks.shift();
      if (e.is_buy) {
        c.cumBuyers.add(e.user); c.totBuy += sol;
        c.buySol.set(e.user, (c.buySol.get(e.user) ?? 0) + sol);
      }
      if (!fresh.includes(e.mint)) fresh.push(e.mint);
    }

    // Liquidation value, not marginal mark: curve impact and fees included.
    const proceeds = (m: string) => {
      const h = state.positions.get(m), cv = state.curves.get(m);
      if (!h || !cv) return 0;
      const tok = Number(h.token_amount), vq = Number(cv.virtual_quote_reserves);
      const vt = Number(cv.virtual_token_reserves);
      return Math.min(tok * vq / (vt + tok), Number(cv.real_quote_reserves)) * 0.9875 / SOL - 0.000105;
    };
    const ratioOf = (m: string) => {
      const h = state.positions.get(m);
      return h ? proceeds(m) / Math.max(Number(h.cost_lamports) / SOL, 1e-9) : 1;
    };
    let equity = Number(state.cash) / SOL;
    for (const m of state.positions.keys()) equity += Math.max(0, proceeds(m));

    for (const [m, h] of state.positions) {
      if (pending.has(m)) continue;
      const c = coin(m, slot), r = ratioOf(m);
      c.peakRatio = Math.max(c.peakRatio, r);
      let done: boolean;
      if (c.kind === 'probe') done = slot - c.born > 700;
      else {
        done = r >= P.tp || r <= P.stop || slot - c.born > P.hold ||
          (c.peakRatio >= P.trailArm && r <= c.peakRatio * P.trail) ||
          slot - c.last > P.stall ||
          (P.chk > 0 && !c.checked && slot - c.born > P.chk && r < P.chkMin);
        if (P.chk > 0 && slot - c.born > P.chk) c.checked = true;
      }
      if (done) {
        orders.push({ side: 'sell', mint: m, token_amount: h.token_amount, max_slippage_bps: 10000 });
        pending.add(m); c.kind = '';
      }
    }

    let cash = Number(state.freeCashLamports()) / SOL;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const buy = (m: string, sol: number, kind: string, target: number) => {
      sol = Math.min(sol, Number(state.maxBuyLamports(m)) / SOL * 0.999, cash - 0.02);
      if (sol < 0.011 || orders.length >= 15) return false;
      orders.push({ side: 'buy', mint: m, quote_lamports: BigInt(Math.floor(sol * SOL)), max_slippage_bps: 10000 });
      cash -= sol + 0.0002; pending.add(m);
      const c = coin(m, slot); c.traded = true;
      if (!state.positions.has(m)) {
        c.kind = kind; c.born = slot; c.target = target; c.peakRatio = 0; c.checked = false; slots--;
      }
      return true;
    };

    // Ladder every batch toward target; winners earn a much larger target.
    for (const [m, h] of state.positions) {
      if (pending.has(m)) continue;
      const c = coin(m, slot);
      if (c.kind !== 'core') continue;
      const r = ratioOf(m), cost = Number(h.cost_lamports) / SOL;
      const target = c.target + (r >= P.winRatio ? P.winAdd * equity : 0);
      if (cost < target && (slot - c.born < P.addWin || r >= P.winRatio) && r >= P.addMin && r <= P.addMax)
        buy(m, target - cost, 'core', c.target);
    }

    const needProbe = closed.size + state.positions.size < 24;
    const cands: { m: string; flow: number }[] = [];
    for (const m of fresh) {
      const c = coin(m, slot), cv = state.curves.get(m)!;
      if (state.positions.has(m) || pending.has(m) || c.coreDone || cv.complete) continue;
      const rq = Number(cv.real_quote_reserves) / SOL, p = priceOf(cv);
      const dip = c.ath > 0 ? 1 - p / c.ath : 0;
      const flow500 = c.tape.filter(t => t.slot > slot - 500).reduce((a, t) => a + (t.buy ? t.sol : -t.sol), 0);
      const buyers2k = new Set(c.tape.filter(t => t.buy).map(t => t.user)).size;
      const low = Math.min(...c.ticks.map(t => t.p));
      const top = c.totBuy > 0 ? Math.max(...c.buySol.values()) / c.totBuy : 1;
      if (rq >= P.rqLo && rq < P.rqHi && dip >= P.dipLo && dip < P.dipHi && flow500 > 0 &&
          slot - c.athSlot >= P.athAge && p / low - 1 >= P.reb && buyers2k >= P.buyers &&
          slot - c.created >= P.age && c.cumBuyers.size >= P.cumBuy &&
          c.cumBuyers.size / Math.max(rq, 1) >= P.disp && top <= P.topShare)
        cands.push({ m, flow: flow500 });
    }
    cands.sort((a, b) => b.flow - a.flow || (a.m < b.m ? -1 : 1));
    for (const x of cands) {
      if (slots <= (needProbe ? 1 : 0)) break;
      const target = Math.min(equity * P.frac, P.maxSol);
      if (buy(x.m, target, 'core', target)) coin(x.m, slot).coreDone = true;
    }

    if (needProbe && slots > 0 && slot - lastProbe > P.probeEvery) {
      for (const m of fresh) {
        const c = coin(m, slot), cv = state.curves.get(m)!;
        if (c.traded || state.positions.has(m) || pending.has(m) || cv.complete) continue;
        if (Number(cv.real_quote_reserves) / SOL < 4) continue;
        if (buy(m, 0.016, 'probe', 0.016)) { lastProbe = slot; break; }
      }
    }
    return orders.slice(0, 16);
  },
});
