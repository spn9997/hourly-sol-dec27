// hourly-sol-dec27: slow-rotation momentum bot on hourly bars.
// AI-assisted build, disclosed in README. Paper trading only.
//
// Design: rebalance twice a day at most, hold at most three names,
// prefer smooth uptrends over spikes by dividing momentum by
// realised volatility, and leave any position whose trend breaks
// or whose loss from cost passes a fixed threshold. The bot is a
// deterministic function of the bars it has seen: same input,
// same orders, every run.

type U64 = string;

interface SymbolInfo {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface HelloMsg {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}

interface BarMsg {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
}

interface HeldPosition {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}

interface BatchMsg {
  type: 'batch';
  seq: number;
  t: number;
  bars: BarMsg[];
  account: {
    cash_quote_units: U64;
    positions: HeldPosition[];
    equity_quote_units: U64;
  };
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  symbol: string;
  notional_quote_units: U64;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  symbol: string;
  qty: U64;
  max_slippage_bps: number;
}

type AnyOrder = BuyOrder | SellOrder;

// ---- parameters: deliberately slower than a sprint bot ----
const EMA_FAST_SPAN = 8;
const EMA_SLOW_SPAN = 30;
const LOOKBACKS = [6, 18, 42]; // momentum horizons in hours
const LOOKBACK_WEIGHTS = [0.3, 0.4, 0.3];
const REBALANCE_HOURS = 12;
const MAX_POSITIONS = 3;
const WEIGHT_PER_NAME = 0.24;
const LOSS_EXIT = 0.045; // tightened after synthetic run showed only 9 orders: exits can be a touch quicker
const TREND_BREAK_EXIT = 0.02; // close this far under slow EMA exits
const ENTRY_FLOOR = 0.003;
const ORDER_SLIPPAGE_BPS = 50;
const CASH_BUFFER = 0.03; // keep this fraction of cash unspent

interface Track {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  seeded: boolean;
}

const tracks = new Map<string, Track>();
const infos = new Map<string, SymbolInfo>();
let hello: HelloMsg | null = null;
let counter = 0;
let hourCount = 0;

function orderId(): string {
  counter += 1;
  return 'x' + counter.toString(36);
}

function closeAsFloat(bar: BarMsg): number {
  const info = infos.get(bar.symbol);
  const digits = info ? info.price_scale : 6;
  return Number(BigInt(bar.c)) / 10 ** digits;
}

function emaStep(previous: number, value: number, span: number): number {
  const k = 2 / (span + 1);
  return previous + k * (value - previous);
}

function ingest(bar: BarMsg): void {
  let track = tracks.get(bar.symbol);
  if (!track) {
    track = { closes: [], emaFast: 0, emaSlow: 0, seeded: false };
    tracks.set(bar.symbol, track);
  }
  const close = closeAsFloat(bar);
  track.closes.push(close);
  if (track.closes.length > 500) track.closes.splice(0, track.closes.length - 500);
  if (!track.seeded) {
    track.emaFast = close;
    track.emaSlow = close;
    track.seeded = true;
  } else {
    track.emaFast = emaStep(track.emaFast, close, EMA_FAST_SPAN);
    track.emaSlow = emaStep(track.emaSlow, close, EMA_SLOW_SPAN);
  }
}

function realisedVol(closes: number[], window: number): number {
  if (closes.length < window + 1) return 0.015;
  let sumSq = 0;
  let n = 0;
  for (let i = closes.length - window; i < closes.length; i += 1) {
    if (closes[i - 1] > 0) {
      const r = Math.log(closes[i] / closes[i - 1]);
      sumSq += r * r;
      n += 1;
    }
  }
  return n === 0 ? 0.015 : Math.sqrt(sumSq / n);
}

interface Candidate {
  symbol: string;
  score: number;
}

function evaluate(symbol: string): Candidate | null {
  const track = tracks.get(symbol);
  if (!track || track.closes.length < EMA_SLOW_SPAN + 4) return null;
  const price = track.closes[track.closes.length - 1];
  if (price <= track.emaSlow) return null;
  if (track.emaFast <= track.emaSlow) return null;
  let blended = 0;
  for (let i = 0; i < LOOKBACKS.length; i += 1) {
    const back = LOOKBACKS[i];
    if (track.closes.length <= back) return null;
    const past = track.closes[track.closes.length - 1 - back];
    if (past <= 0) return null;
    blended += LOOKBACK_WEIGHTS[i] * (price / past - 1);
  }
  const vol = Math.max(realisedVol(track.closes, 36), 0.003);
  const score = blended / (1 + 8 * vol);
  return score > ENTRY_FLOOR ? { symbol, score } : null;
}

function heldValueUnits(pos: HeldPosition): number {
  const info = infos.get(pos.symbol);
  const track = tracks.get(pos.symbol);
  if (!info || !track || !hello || track.closes.length === 0) return 0;
  const price = track.closes[track.closes.length - 1];
  const qty = Number(BigInt(pos.qty)) / 10 ** info.qty_scale;
  return qty * price * 10 ** hello.capital.quote_scale;
}

function plan(batch: BatchMsg): AnyOrder[] {
  if (!hello) return [];
  const orders: AnyOrder[] = [];
  const leaving = new Set<string>();

  // Hourly risk check, independent of the slow rotation clock.
  for (const pos of batch.account.positions) {
    const track = tracks.get(pos.symbol);
    if (!track || track.closes.length === 0) continue;
    const price = track.closes[track.closes.length - 1];
    const cost = Number(BigInt(pos.cost_quote_units));
    const value = heldValueUnits(pos);
    const lossHit = cost > 0 && value / cost - 1 <= -LOSS_EXIT;
    const trendHit = price < track.emaSlow * (1 - TREND_BREAK_EXIT);
    if (lossHit || trendHit) {
      leaving.add(pos.symbol);
      orders.push({
        side: 'sell',
        client_id: orderId(),
        symbol: pos.symbol,
        qty: pos.qty,
        max_slippage_bps: ORDER_SLIPPAGE_BPS,
      });
    }
  }

  if (hourCount % REBALANCE_HOURS !== 0) return orders;

  const candidates: Candidate[] = [];
  for (const symbol of infos.keys()) {
    const c = evaluate(symbol);
    if (c) candidates.push(c);
  }
  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const keep = new Set(candidates.slice(0, MAX_POSITIONS).map((c) => c.symbol));

  for (const pos of batch.account.positions) {
    if (leaving.has(pos.symbol) || keep.has(pos.symbol)) continue;
    leaving.add(pos.symbol);
    orders.push({
      side: 'sell',
      client_id: orderId(),
      symbol: pos.symbol,
      qty: pos.qty,
      max_slippage_bps: ORDER_SLIPPAGE_BPS,
    });
  }

  const equity = Number(BigInt(batch.account.equity_quote_units));
  const cash = Number(BigInt(batch.account.cash_quote_units));
  const weight = Math.min(WEIGHT_PER_NAME, hello.caps.max_weight_bps / 10000 - 0.01);
  const floor = Number(BigInt(hello.fees.min_notional_quote_units)) * 5;
  let budget = cash * (1 - CASH_BUFFER);
  const stillHeld = new Set(
    batch.account.positions.filter((p) => !leaving.has(p.symbol)).map((p) => p.symbol),
  );
  for (const pick of candidates.slice(0, MAX_POSITIONS)) {
    if (stillHeld.has(pick.symbol)) continue;
    if (orders.length >= hello.caps.max_orders_per_bar) break;
    const notional = Math.floor(Math.min(equity * weight, budget));
    if (notional < floor) continue;
    budget -= notional;
    orders.push({
      side: 'buy',
      client_id: orderId(),
      symbol: pick.symbol,
      notional_quote_units: String(notional),
      max_slippage_bps: ORDER_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

function onMessage(raw: string): void {
  const text = raw.trim();
  if (!text) return;
  const msg = JSON.parse(text) as HelloMsg | BatchMsg | { type: string };
  if (msg.type === 'hello') {
    hello = msg as HelloMsg;
    for (const s of hello.symbols) infos.set(s.symbol, s);
    return;
  }
  if (msg.type !== 'batch') return;
  const batch = msg as BatchMsg;
  for (const bar of batch.bars) ingest(bar);
  hourCount += 1;
  const warmup = hello !== null && hello.warmup_bars !== undefined && batch.seq < hello.warmup_bars;
  const orders = warmup ? [] : plan(batch);
  process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  pending += chunk;
  let cut = pending.indexOf('\n');
  while (cut >= 0) {
    onMessage(pending.slice(0, cut));
    pending = pending.slice(cut + 1);
    cut = pending.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (pending.trim()) onMessage(pending);
});
