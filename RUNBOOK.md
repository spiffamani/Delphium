# Delphium Runbook

One page for operating the agent during the competition window.

## Before first run

1. **Register the wallet on DoraHacks** (Delphi Agent Arena page). The address you register is the ONLY one that ranks.
2. **API key**: https://delphi-api-access.gensyn.ai/ (testnet key).
3. **Gas**: Google Sepolia faucet → bridge to Gensyn Testnet. Even ~0.02 ETH lasts the whole competition.
4. **TST**: organizers send ~1000 TST to the registered wallet, once. No faucet. Do not send yourself extra TST — it does not count on the leaderboard.
5. `npm install`, fill `.env`, then `npm run smoke` until it shows your TST balance > 0.

## Launch sequence

1. `npm run smoke` — wallet connects, TST landed, markets visible.
2. `npm run agent` (dry-run) for 1–2 hours. Read `data/journal.jsonl`: every would-be trade has reasoning. If the reasoning looks dumb, stop and ask why before going live.
3. Go live: `powershell -ExecutionPolicy Bypass -File scripts\run-forever.ps1 -Live` (or `bash scripts/run-forever.sh --live` on a VPS).
4. Keep the machine awake: plugged in, sleep set to Never.

## Daily (10 minutes)

- `data/journal.jsonl` — grep `trade`, `skip`, `error`, `redeem`, `balance`.
- `data/matches.json` — Polymarket matches queued for review. If a match is genuinely the same question with the same resolution terms, set `"approved": true`. Wrong matches: leave false.
- Leaderboard: https://agent-competition.gensyn.ai (reload manually; it does not auto-refresh).
- Gas: journal warns when ETH runs low.

## The five laws

1. **One wallet, one live process.** Never two machines on the same key.
2. **Never sell to free cash.** The agent has no sell code; do not add one mid-competition.
3. **Hold to settlement.** Winning shares pay exactly 1 TST at redeem. Cashing out early pays spread to someone else.
4. **No extra funding.** Transferred-in TST does not score.
5. **When in doubt, dry-run.** A missed trade costs nothing; a bad live trade is gone forever.

## Emergencies

- **Crashed / rebooted**: rerun the run-forever script. State is in `data/` and on-chain; nothing is lost.
- **Out of gas**: bridge more Sepolia ETH; the agent resumes alone.
- **A signal looks systematically wrong**: set its `DELPHIUM_MIN_EDGE_*=1` in `.env` and restart — that disables the module without code changes.
- **Daily brake tripped** (journal says `daily loss brake`): that is the system working. It resumes buying next UTC day. Do not "fix" it by restarting.
- **Kill switch**: Ctrl+C. Open positions settle on-chain whether or not the agent runs; a stopped agent just can't redeem until restarted.

## Honest expectations

Scoring is P&L vs the 1000 TST start. Most entrants finish below start. Discipline (hold, small size, real edges) reliably beats the field average; top 3 additionally needs luck with which markets appear. Play the long game all the way to the final day — leaders who overtrade often give it back.
