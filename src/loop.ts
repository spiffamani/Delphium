import { CONFIG } from "./config.js";
import { Delphi } from "./delphi.js";
import { executeIntent } from "./executor.js";
import { journal, loadState, saveState } from "./journal.js";
import { decideTrade, loadPortfolio, savePortfolio } from "./risk.js";
import { estimateMarket } from "./strategy/index.js";
import { formatProb, sleep } from "./util.js";

/**
 * The main loop. Buy-only by design:
 *   scan  → redeem settled winners → (brake check) → estimate → buy real edges
 *   sweep → redeem/liquidate + gas warning
 * Positions are held to settlement. There is no rotation, no selling, no
 * "freeing cash". If cash is 0, the agent holds and waits — that is correct.
 */

async function notifyDiscord(message: string): Promise<void> {
  if (!CONFIG.discordWebhookUrl) return;
  try {
    await fetch(CONFIG.discordWebhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: message.slice(0, 1900) }),
    });
  } catch {
    // alerting must never crash the agent
  }
}

/** Reconcile local portfolio records against on-chain reality. */
async function reconcilePortfolio(delphi: Delphi): Promise<void> {
  const open = await delphi.openPositions();
  const openKeys = new Set(open.map((p) => `${p.market.toLowerCase()}:${p.outcomeIdx}`));
  const portfolio = loadPortfolio();
  const before = portfolio.positions.length;
  portfolio.positions = portfolio.positions.filter((p) =>
    openKeys.has(`${p.market.toLowerCase()}:${p.outcomeIdx}`),
  );
  if (portfolio.positions.length !== before) savePortfolio(portfolio);
}

interface DayAnchor {
  date: string;     // UTC YYYY-MM-DD
  bankroll: number; // mark at day start
}

/**
 * Daily circuit breaker. Anchors the bankroll at the first scan of each UTC
 * day; if the current mark falls more than maxDailyDrawdown below the anchor,
 * buying stops until tomorrow. Losing days happen — losing WEEKS in one day
 * is what this prevents.
 */
function dailyBrakeActive(currentBankroll: number): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const anchor = loadState<DayAnchor | null>("day-anchor", null);
  if (!anchor || anchor.date !== today) {
    saveState("day-anchor", { date: today, bankroll: currentBankroll } satisfies DayAnchor);
    return false;
  }
  if (anchor.bankroll <= 0) return false;
  const drawdown = (anchor.bankroll - currentBankroll) / anchor.bankroll;
  if (drawdown >= CONFIG.maxDailyDrawdown) {
    journal("brake", {
      note: "daily loss brake — no more buys until next UTC day",
      dayStart: Number(anchor.bankroll.toFixed(2)),
      now: Number(currentBankroll.toFixed(2)),
      drawdown: Number((drawdown * 100).toFixed(1)),
    });
    return true;
  }
  return false;
}

/** In dry-run no position is recorded, so remember session decisions to avoid re-logging every scan. */
const dryRunDecisions = new Set<string>();

async function scanCycle(delphi: Delphi): Promise<void> {
  // Redeem winners BEFORE sizing so recovered cash can be redeployed this cycle.
  const recovered = await delphi.settlementSweep();
  await reconcilePortfolio(delphi);

  const mark = await delphi.bankrollMark();
  const marketsRaw = await delphi.listOpenMarkets();
  // Trade soonest-resolving markets first: faster settlement → faster compounding.
  const markets = [...marketsRaw].sort((a, b) => {
    const ta = (a.resolvesAt ?? a.settlesAt)?.getTime() ?? Number.POSITIVE_INFINITY;
    const tb = (b.resolvesAt ?? b.settlesAt)?.getTime() ?? Number.POSITIVE_INFINITY;
    return ta - tb;
  });

  journal("scan", {
    openMarkets: markets.length,
    cash: mark.cash,
    positionValue: Number(mark.positionValue.toFixed(2)),
    bankroll: Number(mark.bankroll.toFixed(2)),
    recovered,
  });

  // No spendable TST → nothing to do but hold. Shares settle on their own.
  if (mark.cash < CONFIG.minTradeTokens && !CONFIG.dryRun) {
    journal("scan", { done: true, evaluated: 0, traded: 0, cashLeft: mark.cash, note: "hold — no cash to buy" });
    return;
  }

  // Circuit breaker: a bad day ends the day, not the account.
  if (dailyBrakeActive(mark.bankroll)) {
    journal("scan", { done: true, evaluated: 0, traded: 0, note: "daily brake active" });
    return;
  }

  const portfolio = loadPortfolio();
  let evaluated = 0;
  let traded = 0;

  // Single cash tracker for the whole cycle. Before funding arrives, dry-run
  // rehearses with the expected grant; live mode always uses real cash.
  let cash = mark.cash;
  if (CONFIG.dryRun && cash === 0) cash = 1000;

  for (const market of markets) {
    try {
      const estimate = await estimateMarket(market);
      if (!estimate) continue;
      evaluated++;

      journal("estimate", {
        market: market.address,
        question: market.question.slice(0, 140),
        source: estimate.source,
        ours: estimate.probs.map(formatProb).join("/"),
        market_: market.impliedProbs.map(formatProb).join("/"),
      });

      const decision = decideTrade(market, estimate, { cashTokens: cash, portfolio });

      if (decision.action === "skip") {
        if ((decision.edge ?? 0) > 0.02) {
          journal("skip", { market: market.address, question: market.question.slice(0, 140), reason: decision.reason });
        }
        continue;
      }

      const decisionKey = `${market.address}:${decision.intent.outcomeIdx}`;
      if (CONFIG.dryRun && dryRunDecisions.has(decisionKey)) continue;
      if (CONFIG.dryRun) dryRunDecisions.add(decisionKey);

      const result = await executeIntent(delphi, decision.intent);
      if (result.executed || result.dryRun) {
        traded++;
        const spent = Number(result.tokensIn ?? 0n) / 1e6;
        cash -= spent;
        await notifyDiscord(
          `${CONFIG.dryRun ? "[DRY-RUN] " : ""}Delphium ${result.executed ? "traded" : "would trade"}: ` +
          `"${market.question.slice(0, 100)}" → ${market.outcomes[decision.intent.outcomeIdx]} ` +
          `(${decision.intent.budgetTokens} TST, edge ${(decision.intent.signalEdge * 100).toFixed(1)}%, ${decision.intent.estimate.source})`,
        );
      }
    } catch (err) {
      journal("error", { where: "scanCycle", market: market.address, err: String((err as Error).message).slice(0, 300) });
    }
  }

  journal("scan", { done: true, evaluated, traded, cashLeft: Number(cash.toFixed(2)) });
}

async function sweepCycle(delphi: Delphi): Promise<void> {
  const recovered = await delphi.settlementSweep();
  await reconcilePortfolio(delphi);
  const balances = await delphi.balances();
  journal("balance", { cash: balances.collateral, eth: balances.eth, recovered });

  if (balances.eth < CONFIG.minEthReserve) {
    const warning = `LOW GAS: ${balances.eth.toFixed(6)} ETH left — top up now or the agent stops trading soon.`;
    journal("error", { where: "sweepCycle", err: warning });
    await notifyDiscord(warning);
  }
}

export async function runAgent(opts: { once: boolean }): Promise<void> {
  const delphi = new Delphi();
  const { address } = await delphi.init();
  const balances = await delphi.balances();

  journal("startup", {
    wallet: address,
    network: CONFIG.network,
    dryRun: CONFIG.dryRun,
    cash: balances.collateral,
    eth: balances.eth,
    kellyFraction: CONFIG.kellyFraction,
    maxPerMarket: CONFIG.maxFractionPerMarket,
    maxDailyDrawdown: CONFIG.maxDailyDrawdown,
  });
  console.log(`\nDelphium | wallet ${address} | ${CONFIG.network} | ${CONFIG.dryRun ? "DRY-RUN (no real trades)" : "LIVE TRADING"}`);
  console.log(`Balances: ${balances.collateral.toFixed(2)} TST, ${balances.eth.toFixed(6)} ETH\n`);
  if (balances.collateral === 0 && !CONFIG.dryRun) {
    console.log("No TST yet — the agent will hold and keep checking. TST arrives after DoraHacks registration.\n");
  }
  await notifyDiscord(`Delphium started: ${CONFIG.dryRun ? "dry-run" : "LIVE"}, ${balances.collateral.toFixed(2)} TST, ${balances.eth.toFixed(5)} ETH`);

  let lastSweep = 0;
  for (;;) {
    try {
      await scanCycle(delphi);
      if (Date.now() - lastSweep > CONFIG.sweepIntervalMs) {
        await sweepCycle(delphi);
        lastSweep = Date.now();
      }
    } catch (err) {
      journal("error", { where: "mainLoop", err: String((err as Error).message).slice(0, 300) });
      await notifyDiscord(`Delphium loop error (will retry): ${String((err as Error).message).slice(0, 200)}`);
    }
    if (opts.once) break;
    await sleep(CONFIG.scanIntervalMs);
  }
}
