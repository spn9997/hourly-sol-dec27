// Slow-rotation hourly momentum bot for make.fun's solana-bars-1h template,
// entered in "Hourly SOL/USDC Paper Trading Challenge (Dec 27)".
//
// Wire protocol (agent-fun/bars-replay/v1): newline-delimited JSON on
// stdin/stdout. A `hello` frame names the universe and the capital, fee
// and cap terms. Each hourly `batch` frame then brings one fresh bar per
// symbol, the fills of earlier orders, and an account snapshot; every
// batch is answered with one `reply` frame carrying that hour's orders
// (possibly none).
//
// Strategy, in plain terms:
//   * Every 12 hours the universe is re-ranked by volatility-adjusted
//     momentum (4h/8h/16h gains plus an EMA6-over-EMA14 trend term) and
//     the best three names with a positive score are held equal-weight.
//   * Total exposure follows the median asset's 16h gain: full size in a
//     rising tape, scaled back when the typical name is falling, because
//     over a 72h final window avoiding a deep drawdown matters more than
//     chasing the last percent of upside.
//   * A position marked 3.5% under its cost basis is closed on the next
//     bar, without waiting for a scheduled rotation.
//   * If nothing scores positive, a shallow probe in the two least-weak
//     names keeps the entry present (and above the minimum-trade
//     guardrail) without staking much on a downtrend.
//   * Top-ups only happen on a gap wider than 2% of equity, so fees go
//     on repositioning rather than cosmetic drift.
//
// The bot is a pure function of its input stream: no clock, randomness,
// network or disk access, and alphabetical order breaks score ties, so
// replaying the same frames always yields the same orders. Cash maths
// stays in BigInt quote units; floats are used only for return ratios.
// Only Node's built-in readline module is imported.
//
// Launch:  node main.ts        (Node 22+)

import { createInterface } from 'node:readline';

const SETTINGS = Object.freeze({
  maxHoldings: 3,          // ceiling on simultaneous positions
  rotationPeriod: 12,      // hours between scheduled rotations
  stopLossFraction: 0.035, // close a position 3.5% below its cost basis
  exposureCeiling: 0.85,   // invested share of equity in a rising tape
  slippageBps: 100,        // tolerance stamped on every order
  singleNameCap: 0.32,     // per-asset weight ceiling before harness cap
  fallbackNames: 2,        // least-weak names probed when none score > 0
  fallbackExposure: 0.18,  // exposure ceiling for that probe
  tradeFloor: 8,           // filled-trade count the guardrail wants
  tradeFloorFromBar: 36,   // bars past warmup before the floor can trigger
  mildDownScale: 0.6,      // exposure multiplier, median mildly negative
  deepDownScale: 0.35,     // exposure multiplier, median down 2% or more
});

// Exponential average over the whole history, seeded with the first
// close; the seed's influence fades within a few bars.
function expAverage(series, span) {
  const weight = 2 / (span + 1);
  let level = series[0];
  for (let i = 1; i < series.length; i++) {
    level = series[i] * weight + level * (1 - weight);
  }
  return level;
}

// Gain over the last `hours` bars. Short history, or a zero/non-finite
// anchor close from a placeholder bar, reads as neutral (0) so a bad
// print can never inject NaN or Infinity into the ranking.
function lookbackGain(series, hours) {
  if (series.length <= hours) return 0;
  const anchor = series[series.length - 1 - hours];
  const latest = series[series.length - 1];
  return anchor > 0 && Number.isFinite(latest) ? latest / anchor - 1 : 0;
}

// Volatility-adjusted momentum: how much rise, per unit of jumpiness.
//   blend = 0.45*gain4 + 0.35*gain8 + 0.2*gain16 + 0.5*trend
//   score = blend / (10 * hourly log-return volatility + 0.02)
// The +0.02 floor keeps the divisor sane in a dead-flat tape. Under five
// bars there is no volatility estimate worth trusting, so the score
// degrades to scaled short-horizon momentum.
function compositeStrength(series) {
  if (series.length < 5) {
    return lookbackGain(series, Math.min(4, series.length - 1)) * 10;
  }
  const logReturns = [];
  for (let i = Math.max(1, series.length - 16); i < series.length; i++) {
    logReturns.push(Math.log(series[i] / series[i - 1]));
  }
  const centre = logReturns.reduce((sum, r) => sum + r, 0) / logReturns.length;
  const spread = Math.sqrt(
    logReturns.reduce((sum, r) => sum + (r - centre) ** 2, 0) / logReturns.length,
  );
  const trend = expAverage(series, 6) / expAverage(series, 14) - 1;
  const blend = 0.45 * lookbackGain(series, 4)
    + 0.35 * lookbackGain(series, 8)
    + 0.2 * lookbackGain(series, 16)
    + 0.5 * trend;
  return blend / (spread * 10 + 0.02);
}

// Upper median of a numeric list (higher of the two middles when even).
function upperMedian(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// Exposure for the current regime, from the median asset's 16h gain.
function regimeExposure(medianGain16) {
  if (medianGain16 > 0) return SETTINGS.exposureCeiling;
  const scale = medianGain16 > -0.02
    ? SETTINGS.mildDownScale
    : SETTINGS.deepDownScale;
  return SETTINGS.exposureCeiling * scale;
}

class SlowRotation {
  constructor() {
    this.terms = null;         // `hello` terms, once the session opens
    this.history = new Map();  // ticker -> scaled closes, oldest first
    this.decimals = new Map(); // ticker -> { price, qty } decimal scales
    this.idCounter = 0;        // source of unique client order ids
    this.executions = 0;       // fills the harness has reported
  }

  openSession(hello) {
    this.terms = hello;
    for (const entry of hello.symbols) {
      this.decimals.set(entry.symbol, {
        price: entry.price_scale,
        qty: entry.qty_scale,
      });
      this.history.set(entry.symbol, []);
    }
  }

  // Fold one batch into state, then answer it. Fills are counted before
  // planning because they feed the trade-count floor.
  answerBatch(batch) {
    for (const fill of batch.fills ?? []) {
      if (fill.status === 'filled') this.executions++;
    }
    for (const bar of batch.bars) {
      if (!this.history.has(bar.symbol)) this.history.set(bar.symbol, []);
      this.history.get(bar.symbol).push(Number(BigInt(bar.c)));
    }
    const orders = this.terms ? this.planOrders(batch) : [];
    return { type: 'reply', seq: batch.seq, orders };
  }

  // Mark-to-market value, in BigInt quote units, of `quantity` units of
  // a ticker at its latest close. Prices/quantities arrive scaled by
  // 10^price_scale and 10^qty_scale; equity by 10^quote_scale.
  markedValue(ticker, quantity) {
    const series = this.history.get(ticker);
    if (!series || series.length === 0 || quantity === 0n) return 0n;
    const scale = this.decimals.get(ticker);
    const latestPrice = BigInt(Math.round(series[series.length - 1]));
    return (quantity * latestPrice * 10n ** BigInt(this.terms.capital.quote_scale))
      / 10n ** BigInt(scale.qty + scale.price);
  }

  exitingThisBar(orders, ticker) {
    return orders.some(
      (order) => order.side === 'sell' && order.symbol === ticker,
    );
  }

  // Queue a whole-position exit unless one is already queued this bar.
  // Exits are sized by quantity; entries by notional.
  queueFullExit(orders, positions, ticker) {
    const position = positions.get(ticker);
    if (position && BigInt(position.qty) > 0n
        && !this.exitingThisBar(orders, ticker)) {
      orders.push({
        side: 'sell',
        client_id: 'o' + (++this.idCounter),
        symbol: ticker,
        qty: position.qty,
        max_slippage_bps: SETTINGS.slippageBps,
      });
    }
  }

  // Names to own and exposure to run: the leading group filtered to
  // positive scores, else a shallow probe of the least-weak names. A
  // floor-triggered rotation always fields at least the fallback count.
  selectHoldings(ranked, strength, exposure, floorTriggered) {
    let chosen = ranked
      .slice(0, SETTINGS.maxHoldings)
      .filter((ticker) => strength.get(ticker) > 0);
    let targetExposure = exposure;
    if (chosen.length === 0) {
      chosen = ranked.slice(0, SETTINGS.fallbackNames);
      targetExposure = Math.min(targetExposure, SETTINGS.fallbackExposure);
    }
    if (floorTriggered && chosen.length < SETTINGS.fallbackNames) {
      chosen = ranked.slice(0, SETTINGS.fallbackNames);
    }
    return { chosen, targetExposure };
  }

  planOrders(batch) {
    const orders = [];
    const equity = BigInt(batch.account.equity_quote_units);
    const cash = BigInt(batch.account.cash_quote_units);
    const positions = new Map(
      batch.account.positions.map((position) => [position.symbol, position]),
    );

    const tradable = [...this.history.keys()].filter(
      (ticker) => this.history.get(ticker).length >= 2,
    );
    if (tradable.length === 0 || equity === 0n) return orders;

    const strength = new Map(
      tradable.map((ticker) => [ticker, compositeStrength(this.history.get(ticker))]),
    );
    const ranked = [...tradable].sort(
      (a, b) => strength.get(b) - strength.get(a) || (a < b ? -1 : 1),
    );

    // Stop-loss sweep on every bar, ahead of any rotation logic. The
    // comparison is integer-scaled by 10000 so the threshold never
    // wobbles with float rounding.
    const stopThreshold = BigInt(
      Math.round((1 - SETTINGS.stopLossFraction) * 10000),
    );
    for (const [ticker, position] of positions) {
      const costBasis = BigInt(position.cost_quote_units);
      const marked = this.markedValue(ticker, BigInt(position.qty));
      if (costBasis > 0n && marked * 10000n < costBasis * stopThreshold) {
        this.queueFullExit(orders, positions, ticker);
      }
    }

    // Warmup bars are observation-only.
    const warmupBars = this.terms.warmup_bars ?? 0;
    const barsSinceWarmup = batch.seq - warmupBars;
    if (batch.seq < warmupBars) return [];

    // Rotations every rotationPeriod bars, the first three bars after
    // warmup so a few closes exist for scoring.
    const rotationDue = barsSinceWarmup % SETTINGS.rotationPeriod
      === 3 % SETTINGS.rotationPeriod || barsSinceWarmup === 3;

    // Trade-count floor: late in the window, if fills still trail the
    // guardrail, allow an off-cycle rotation to catch up.
    const floorTriggered = this.executions + orders.length < SETTINGS.tradeFloor
      && barsSinceWarmup >= SETTINGS.tradeFloorFromBar;

    if (!rotationDue && !floorTriggered) return orders;

    // Regime read: median asset's 16h gain sets total exposure.
    const medianGain16 = upperMedian(tradable.map((ticker) => {
      const series = this.history.get(ticker);
      return lookbackGain(series, Math.min(16, series.length - 1));
    }));
    const { chosen, targetExposure } = this.selectHoldings(
      ranked,
      strength,
      regimeExposure(medianGain16),
      floorTriggered,
    );

    // Anything owned that fell out of the chosen set is sold in full.
    for (const ticker of positions.keys()) {
      if (!chosen.includes(ticker)) this.queueFullExit(orders, positions, ticker);
    }

    const weightPerName = Math.min(
      SETTINGS.singleNameCap,
      targetExposure / chosen.length,
    );
    const harnessWeightCap = equity * BigInt(this.terms.caps.max_weight_bps) / 10000n;

    // Spendable budget: cash plus 99% of this bar's expected exit
    // proceeds (1% haircut covers fees/slippage on the exits).
    let budget = cash;
    for (const order of orders) {
      if (order.side !== 'sell') continue;
      const position = positions.get(order.symbol);
      if (position) {
        budget += this.markedValue(order.symbol, BigInt(position.qty)) * 99n / 100n;
      }
    }

    const minimumNotional = BigInt(this.terms.fees.min_notional_quote_units);
    for (const ticker of chosen) {
      if (this.exitingThisBar(orders, ticker)) continue;
      const position = positions.get(ticker);
      const currentValue = position
        ? this.markedValue(ticker, BigInt(position.qty))
        : 0n;
      let targetValue = equity * BigInt(Math.round(weightPerName * 10000)) / 10000n;
      if (targetValue > harnessWeightCap) targetValue = harnessWeightCap;
      let shortfall = targetValue - currentValue;
      if (shortfall > budget) shortfall = budget;
      if (shortfall > equity / 50n && shortfall >= minimumNotional) {
        orders.push({
          side: 'buy',
          client_id: 'o' + (++this.idCounter),
          symbol: ticker,
          notional_quote_units: shortfall.toString(),
          max_slippage_bps: SETTINGS.slippageBps,
        });
        budget -= shortfall;
      }
    }

    // Respect the per-bar order cap; exits were queued first, so
    // truncation sheds buys before it ever sheds a stop.
    return orders.slice(0, this.terms.caps.max_orders_per_bar);
  }
}

const engine = new SlowRotation();
const lineReader = createInterface({ input: process.stdin });
lineReader.on('line', (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.type === 'hello') {
    engine.openSession(frame);
  } else if (frame.type === 'batch') {
    process.stdout.write(JSON.stringify(engine.answerBatch(frame)) + '\n');
  }
});
