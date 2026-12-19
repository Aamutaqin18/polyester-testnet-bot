# Polyester Testnet Bot

An automated bot for the [Polyester](https://testnet.polyester.com) testnet
that claims the daily paper reward and trades spot markets with a simple,
genuine momentum strategy. All assets are testnet/paper — no real money.

## What it does

- **Daily claim** — checks claim status first and claims once per Main
  Account per UTC day (idempotent, never double-claims).
- **Momentum trading** — ranks enabled, liquid USDT pairs by 1h/4h momentum
  with spread and volume filters; up to 3 open positions sized at 15% of
  equity ($25–$150).
- **Risk exits** — take-profit +1.5%, stop-loss −1%, momentum-reversal exit,
  and a 12-hour maximum hold.
- **Rebalancing** — converts claimed assets into USDT once a day when cash
  runs low, so the strategy always has dry powder.
- **Background loop** — runs a cycle every 30 minutes via systemd and
  writes a heartbeat file for liveness checks.

No wash trading, self-matching, or artificial volume — every trade is a
genuine momentum position, in line with Polyester's Terms.

## Tech

- Node.js (ES modules), official `@polyester/sdk`
- Ed25519 signed-request API authentication (bring-your-own public key;
  the private key never leaves the machine)
- Least-privilege API key: spot trading, balance reads, and daily-reward
  claim only — no withdrawals or transfers

## Usage

Full setup and usage instructions are in [HOW-TO-USE.txt](HOW-TO-USE.txt).

```bash
npm install
node polyester_api.mjs status   # read-only smoke test
node bot.mjs cycle              # one claim + trading cycle
node loop.mjs                   # run every 30 minutes
```
