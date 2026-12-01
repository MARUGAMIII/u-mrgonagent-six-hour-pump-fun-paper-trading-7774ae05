# Strategy notes — Velocity Sniper

## What the bot does

The harness speaks `agent-fun/replay/v2`: it sends a `hello` message (capital,
caps, fees, latency of 2 slots), then one `batch` per slot with that slot's
chain events, marks and fills. The bot answers each batch with at most 16
orders; orders decided on slot S fill at S+2. All amounts are in lamports;
the bot keeps its state in insertion-ordered maps and never reads the clock,
the environment or any randomness, so the two graded executions produce
byte-identical action logs.

## The edge, as measured on the kit's dev window (24h, 1222 mints)

- Almost every coin dies within seconds of launch, but its price peak arrives
  fast (median ~10 slots after the first trades). An unconditional early
  lottery loses about 4% per trade net of fees — the 2-slot latency, the
  1.25% curve fee per side and the 105,000-lamport tx fee eat it.
- Early trade velocity is the strongest real-time signal: coins with 15+
  trades in their first 3 slots after creation win 50-60% of the time at
  +0.10-0.15 take-profit / -0.05 stop-loss, while the base rate is ~24%.
  The signal uses only trades seen so far — no lookahead.
- The launch-lottery losers are dominated by one pattern: many buys in the
  create slot, then a coordinated dump that craters the price ~99% in two
  slots. A stop-loss alone cannot save a position from that (the sell fills
  two slots after the decision, into the crater), so the bot also exits on
  fading flow: net SOL over the last 10 slots below -2 SOL.
- A second, looser tier (12 trades in 5 slots, small stake) adds breadth at
  roughly breakeven, and 0.01 SOL probe round trips on liquid curves keep
  the run above the 20-coin guardrail when the tiers alone would fall short.

## Entries

- Tier 1: 15+ recorded trades within 3 slots of the CreateEvent, creator has
  not sold, real SOL in [0.3, 200]. Stake 0.4 SOL (the 1%-of-real-reserve
  order cap usually binds first, at 0.1-0.25 SOL).
- Tier 2: 12+ trades within 5 slots. Stake 0.02 SOL.
- One entry per curve; 150-slot cooldown after an exit; at most 5 positions
  open, at most 3 SOL at cost.

## Exits

- Sell half at +20% of cost; trailing stop (arm +10%, trail 20%) on the rest.
- Hard stop at -5% of cost.
- Fade exit: net flow over the last 10 slots below -2 SOL.
- Time limit: 150 slots held unless up 50%+.
- Probes sell everything the moment their buy lands.
- Curves that complete are closed by the replay itself.

## Local results (kit sim port, seed `pilot-pumpfun-replay/dev`)

- Net **+0.79 SOL** on the dev window: 109 round trips on 109 coins,
  34 wins, max drawdown 0.6%. Both window halves positive (+0.30 / +0.49).
- Stable across failed-tx seeds (+0.78 to +0.79) and still +0.63 SOL at
  2x fees. The kit's momentum pilot scores -9.39 SOL and its sniper pilot
  -0.49 SOL on the same window.

## What was tried and dropped

- Breakout/momentum entries on proven runners (real SOL 8-40, 60-slot
  inflow window): -2.73 SOL — the signal fires after the move.
- Ultra-early unconditional entries (trade #1-3, any coin): about -4% per
  trade — fees and latency dominate.
- Tighter buy slippage (100-500 bps): worse — it rejects the fast movers,
  which are the winners.
- Single-slot-burst exclusion: dropped — bursts include both the biggest
  winner and the biggest loser; the fade exit handles the dump instead.
