import { CONFIG } from "./config.js";
import type { MarketSnapshot, ProbabilityEstimate, TradeIntent } from "./types.js";
import { loadState, saveState } from "./journal.js";

/**
 * Position sizing and portfolio limits.
 *
 * Fractional Kelly for a binary share paying 1 token, bought at price p with
 * our probability q:  f* = (q − p) / (1 − p), scaled by CONFIG.kellyFraction
 * and the estimator's confidence, then clipped by per-market, per-group and
 * per-source caps, the cash floor, and the position count.
 *
 * ALL sizing is against SPENDABLE CASH. Wealth locked in open shares cannot
 * buy anything, and pretending it can is how accounts die.
 */

export interface OpenPositionRecord {
  market: string;
  outcomeIdx: number;
  costTokens: number;
  shares: string; // bigint as string
  group: string;
  source: string;
  openedAt: string;
}

export interface PortfolioState {
  positions: OpenPositionRecord[];
}

export function loadPortfolio(): PortfolioState {
  return loadState<PortfolioState>("portfolio", { positions: [] });
}

export function savePortfolio(state: PortfolioState): void {
  saveState("portfolio", state);
}

export function groupKey(market: MarketSnapshot, estimate: ProbabilityEstimate): string {
  return estimate.correlationGroup ?? `market:${market.address}`;
}

export interface SizingContext {
  cashTokens: number;
  portfolio: PortfolioState;
}

export type SizingResult =
  | { action: "trade"; intent: TradeIntent }
  | { action: "skip"; reason: string; market: string; edge?: number };

export function decideTrade(
  market: MarketSnapshot,
  estimate: ProbabilityEstimate,
  ctx: SizingContext,
): SizingResult {
  // Pick the outcome with the largest positive edge.
  let bestIdx = -1;
  let bestEdge = 0;
  for (let i = 0; i < market.outcomes.length; i++) {
    const edge = estimate.probs[i]! - market.impliedProbs[i]!;
    if (edge > bestEdge) { bestEdge = edge; bestIdx = i; }
  }
  if (bestIdx === -1) return { action: "skip", reason: "no positive edge", market: market.address };

  const minEdge = CONFIG.minEdge[estimate.source];
  if (bestEdge < minEdge) {
    return { action: "skip", reason: `edge ${(bestEdge * 100).toFixed(1)}% < min ${(minEdge * 100).toFixed(1)}% (${estimate.source})`, market: market.address, edge: bestEdge };
  }

  const q = estimate.probs[bestIdx]!;
  const p = market.impliedProbs[bestIdx]!;

  // Conviction gates: near-locks only, from estimators we actually trust.
  if (q < CONFIG.minOutcomeProbability) {
    return {
      action: "skip",
      reason: `ourProb ${(q * 100).toFixed(1)}% < ${CONFIG.minOutcomeProbability * 100}% conviction floor`,
      market: market.address,
      edge: bestEdge,
    };
  }
  if (estimate.confidence < CONFIG.minConfidence) {
    return {
      action: "skip",
      reason: `confidence ${(estimate.confidence * 100).toFixed(0)}% < ${CONFIG.minConfidence * 100}% floor`,
      market: market.address,
      edge: bestEdge,
    };
  }

  if (p >= 0.995) return { action: "skip", reason: "price already at ceiling", market: market.address };

  if (ctx.portfolio.positions.length >= CONFIG.maxOpenPositions) {
    return { action: "skip", reason: `max open positions (${CONFIG.maxOpenPositions})`, market: market.address };
  }

  const positionCost = (posList: OpenPositionRecord[]) => posList.reduce((a, x) => a + x.costTokens, 0);
  const cash = ctx.cashTokens;

  const kellyStar = (q - p) / (1 - p);
  let fraction = kellyStar * CONFIG.kellyFraction * Math.sqrt(estimate.confidence);
  fraction *= 1 + CONFIG.edgeSizeBoost * bestEdge;
  if (fraction <= 0) return { action: "skip", reason: "non-positive Kelly fraction", market: market.address };

  let budget = fraction * cash;

  // Near-locks from official numbers / crypto close: use more of the cash cap.
  // Flow copy stays on the normal cap — that is how accounts get wrecked.
  const punch = (estimate.source === "facts" || estimate.source === "deterministic") && estimate.confidence >= 0.9 && q >= 0.85;
  const marketCap = punch ? Math.min(0.32, CONFIG.maxFractionPerMarket + 0.08) : CONFIG.maxFractionPerMarket;
  const marketExposure = positionCost(ctx.portfolio.positions.filter((x) => x.market === market.address));
  budget = Math.min(budget, marketCap * cash - marketExposure);

  // Correlation-group cap.
  const group = groupKey(market, estimate);
  const groupExposure = positionCost(ctx.portfolio.positions.filter((x) => x.group === group));
  budget = Math.min(budget, CONFIG.maxFractionPerGroup * cash - groupExposure);

  // Per-source cap — no single signal type may ever hold the whole stack.
  const sourceCap = CONFIG.maxFractionPerSource[estimate.source];
  const sourceExposure = positionCost(ctx.portfolio.positions.filter((x) => x.source === estimate.source));
  budget = Math.min(budget, sourceCap * cash - sourceExposure);

  // Cash floor — always keep a liquid slice.
  budget = Math.min(budget, cash * (1 - CONFIG.cashFloorFraction));

  if (budget < CONFIG.minTradeTokens) {
    return { action: "skip", reason: `budget ${budget.toFixed(2)} below minimum after caps`, market: market.address, edge: bestEdge };
  }

  return {
    action: "trade",
    intent: {
      market,
      estimate,
      outcomeIdx: bestIdx,
      signalEdge: bestEdge,
      budgetTokens: Math.floor(budget * 100) / 100,
    },
  };
}
