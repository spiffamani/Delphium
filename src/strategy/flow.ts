import type { MarketSnapshot, ProbabilityEstimate } from "../types.js";
import { journal } from "../journal.js";
import { clamp, withRetry } from "../util.js";

/**
 * Live competitor flow from the competition subgraph.
 *
 * This is Delphium's read of THE FIELD, not a copy of any one agent's code.
 * Observed on 2026-08-17: wallets are hitting every open market, often BOTH
 * sides of the same question, in ~40-share clips (LMSR depth cap). Blindly
 * copying that is how you buy the top and fund both outcomes.
 *
 * We only act when recent buy flow is one-sided, multi-wallet, and the price
 * has not already fully caught up. We never emit 97% from flow. Official
 * facts still outrank this module.
 */

const SUBGRAPH =
  process.env.DELPHI_SUBGRAPH_URL ??
  "https://api.goldsky.com/api/public/project_cmnoqdag1obop01z3efnu8ssq/subgraphs/delphi-agent-competition/1.0.0/gn";

const WINDOW_SEC = 6 * 3600;
const MIN_UNIQUE_BUYERS = 4;
const MIN_VOLUME_TST = 40;
const MIN_SHARE = 0.72;
const CACHE_TTL_MS = 90_000;

interface RawBuy {
  buyer: string;
  marketProxy: string;
  outcomeIdx: string;
  tokensIn: string;
  timestamp_: string;
}

let cache: { buys: RawBuy[]; fetchedAt: number } | null = null;

async function recentBuys(): Promise<RawBuy[]> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) return cache.buys;
  const body = JSON.stringify({
    query: `{ gatewayBuys(first: 200, orderBy: timestamp_, orderDirection: desc) {
      buyer marketProxy outcomeIdx tokensIn timestamp_
    }}`,
  });
  const data = await withRetry("competition subgraph buys", async () => {
    const res = await fetch(SUBGRAPH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    if (!res.ok) throw new Error(`subgraph http ${res.status}`);
    const json = (await res.json()) as { data?: { gatewayBuys?: RawBuy[] }; errors?: unknown };
    if (json.errors) throw new Error("subgraph graphql error");
    return json.data?.gatewayBuys ?? [];
  });
  cache = { buys: data, fetchedAt: Date.now() };
  return data;
}

export async function estimateFlow(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  let buys: RawBuy[];
  try {
    buys = await recentBuys();
  } catch (err) {
    journal("error", { where: "estimateFlow", err: String((err as Error).message).slice(0, 200) });
    return null;
  }

  const cutoff = Math.floor(Date.now() / 1000) - WINDOW_SEC;
  const mine = (process.env.WALLET_ADDRESS ?? "").toLowerCase();
  const rows = buys.filter((b) => {
    if (b.marketProxy.toLowerCase() !== market.address.toLowerCase()) return false;
    if (Number(b.timestamp_) < cutoff) return false;
    if (mine && b.buyer.toLowerCase() === mine) return false;
    return true;
  });
  if (rows.length < MIN_UNIQUE_BUYERS) return null;

  const byOutcome = new Map<number, { tst: number; buyers: Set<string> }>();
  for (let i = 0; i < market.outcomes.length; i++) {
    byOutcome.set(i, { tst: 0, buyers: new Set() });
  }
  for (const b of rows) {
    const idx = Number(b.outcomeIdx);
    const bucket = byOutcome.get(idx);
    if (!bucket) continue;
    bucket.tst += Number(b.tokensIn) / 1e6;
    bucket.buyers.add(b.buyer.toLowerCase());
  }

  const total = [...byOutcome.values()].reduce((a, x) => a + x.tst, 0);
  if (total < MIN_VOLUME_TST) return null;

  let bestIdx = -1;
  let bestShare = 0;
  for (const [idx, v] of byOutcome) {
    const share = v.tst / total;
    if (share > bestShare) { bestShare = share; bestIdx = idx; }
  }
  if (bestIdx < 0 || bestShare < MIN_SHARE) return null;

  const best = byOutcome.get(bestIdx)!;
  if (best.buyers.size < MIN_UNIQUE_BUYERS) return null;

  const mkt = market.impliedProbs[bestIdx] ?? 0;
  // Price already absorbed the flow — no edge left in following.
  if (mkt >= 0.82) return null;
  // Flow is not a 97% oracle. Map one-sidedness into a capped probability.
  const ourProb = clamp(0.70 + (bestShare - MIN_SHARE) * 0.6, 0.72, 0.86);
  if (ourProb <= mkt) return null;

  const probs = market.outcomes.map((_, i) => {
    if (i === bestIdx) return ourProb;
    const rest = 1 - ourProb;
    const others = market.outcomes.length - 1;
    return others > 0 ? rest / others : 0;
  });
  const confidence = clamp(0.62 + Math.min(0.12, best.buyers.size * 0.015) + Math.min(0.08, total / 2000), 0.62, 0.78);

  return {
    source: "flow",
    probs,
    confidence,
    reasoning: `Field flow 6h: ${best.buyers.size} wallets put ${(bestShare * 100).toFixed(0)}% of ${total.toFixed(0)} TST on "${market.outcomes[bestIdx]}" (market ${(mkt * 100).toFixed(0)}%). Not copying two-sided noise.`,
    correlationGroup: `flow:${market.address}`,
  };
}
