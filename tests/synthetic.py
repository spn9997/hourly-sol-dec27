"""Synthetic harness check: feed hello + 80 hourly batches, assert replies
are well-formed, orders appear, and two runs are byte-identical."""
import json
import math
import subprocess
import sys
from pathlib import Path

BOT = Path(__file__).resolve().parent.parent / "main.ts"
SYMBOLS = ["SOL", "WIF", "JITOSOL", "POPCAT", "FARTCOIN", "RAY", "WETH"]


def frames():
    yield {
        "type": "hello",
        "symbols": [{"symbol": s, "price_scale": 6, "qty_scale": 6} for s in SYMBOLS],
        "capital": {"quote_scale": 6},
        "fees": {"min_notional_quote_units": "1000000"},
        "caps": {"max_weight_bps": 4000, "max_orders_per_bar": 10},
        "warmup_bars": 0,
    }
    equity = 10_000_000_000  # 10,000 USDC at 6dp
    for seq in range(80):
        bars = []
        for i, s in enumerate(SYMBOLS):
            drift = 1 + 0.004 * math.sin(seq / 9 + i) + (0.002 if i < 3 else -0.001)
            price = int(100_000_000 * (drift ** seq) * (1 + i / 10))
            bars.append({"symbol": s, "c": str(price)})
        yield {
            "type": "batch",
            "seq": seq,
            "bars": bars,
            "fills": [],
            "account": {
                "equity_quote_units": str(equity),
                "cash_quote_units": str(equity),
                "positions": [],
            },
        }


def run():
    payload = "\n".join(json.dumps(f) for f in frames()) + "\n"
    out = subprocess.run(
        ["node", str(BOT)], input=payload, capture_output=True, text=True, timeout=60
    )
    assert out.returncode == 0, out.stderr
    return out.stdout


def main():
    first, second = run(), run()
    assert first == second, "non-deterministic output"
    replies = [json.loads(line) for line in first.strip().splitlines()]
    assert len(replies) == 80, len(replies)
    assert all(r["type"] == "reply" for r in replies)
    orders = [o for r in replies for o in r["orders"]]
    assert orders, "no orders emitted"
    assert all(o["side"] in ("buy", "sell") for o in orders)
    print(f"OK: 80 replies, {len(orders)} orders, deterministic across 2 runs")


if __name__ == "__main__":
    sys.exit(main())
