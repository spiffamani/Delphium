# Delphium

Autonomous trading agent for the **Gensyn Delphi Agent Arena** (competition-testnet).

Built after watching a sister agent lose 605 TST to four specific mistakes. Delphium cannot repeat them by construction:

1. **It never sells.** Buy → hold → redeem at settlement. There is no sell code path, so it cannot churn spread or dump its own bankroll (LMSR winning shares pay exactly 1 TST).
2. **It never guesses.** Trades need a countable number: crypto spot+vol math, USGS sensors, a tight real-money Polymarket match, or an official source page on an event that already finished. No LLM forecasts of open events. No "favorite bump".
3. **It sizes from cash**, small (fractional Kelly 0.30, ≤20% of cash per market), so one wrong idea cannot eat the stack.
4. **It stops itself on a bad day.** If the bankroll drops 12% below the day's start, buying pauses until the next UTC day. Redeeming continues.

## Setup

```bash
npm install
copy .env.example .env    # then fill in the three secrets
```

`.env` needs:
- `DELPHI_API_ACCESS_KEY` — **testnet** key from https://delphi-api-access.gensyn.ai/
- `WALLET_PRIVATE_KEY` — private key of the wallet **registered on DoraHacks** (same address or you never rank)
- `GEMINI_API_KEY` — optional, enables the resolved-events fact-checker

The wallet also needs ETH for gas on Gensyn Testnet (bridge Sepolia ETH) and the one-time TST grant from the organizers.

## Run

| What | Command |
| --- | --- |
| Check wallet, TST arrival, markets | `npm run smoke` |
| See all open markets + prices | `npm run markets` |
| Agent, dry-run (decides, doesn't trade) | `npm run agent` |
| Agent, LIVE | `npm run agent -- --live` |
| LIVE + auto-restart (Windows) | `powershell -ExecutionPolicy Bypass -File scripts\run-forever.ps1 -Live` |
| LIVE + auto-restart (Linux VPS) | `bash scripts/run-forever.sh --live` |

Run **one** live process, ever. A second machine on the same wallet trades against itself.

Every decision (including skips) is logged with reasoning to `data/journal.jsonl`. Borderline Polymarket matches wait for your approval in `data/matches.json` — reviewing that file daily is the highest-value five minutes you can spend.

See `RUNBOOK.md` for daily operation.
