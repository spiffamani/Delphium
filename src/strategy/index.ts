import type { MarketSnapshot, ProbabilityEstimate } from "../types.js";
import { estimateDeterministic } from "./deterministic.js";
import { estimateCrossMarket } from "./crossmarket.js";
import { estimateFacts } from "./facts.js";
import { estimateFlow } from "./flow.js";
import { estimateLlm } from "./llm.js";
import { clamp } from "../util.js";

function bestIdx(est: ProbabilityEstimate): number {
  let i = 0;
  for (let k = 1; k < est.probs.length; k++) if (est.probs[k]! > est.probs[i]!) i = k;
  return i;
}

function withNote(est: ProbabilityEstimate, extra: string, confidence: number): ProbabilityEstimate {
  return {
    ...est,
    confidence: clamp(confidence, 0.4, 0.98),
    reasoning: `${est.reasoning} | ${extra}`,
  };
}

/**
 * Delphium's own stack.
 *
 * Official APIs beat everyone. Crypto math uses CoinGecko when the market
 * says CoinGecko. If the field disagrees with the tape, we keep the tape.
 */
export async function estimateMarket(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  const facts = await estimateFacts(market);
  if (facts) return facts;

  const [deterministic, flow] = await Promise.all([
    estimateDeterministic(market),
    estimateFlow(market),
  ]);

  if (deterministic && flow) {
    if (bestIdx(deterministic) === bestIdx(flow)) {
      return withNote(deterministic, "field flow agrees", deterministic.confidence + 0.04);
    }
    return withNote(deterministic, "field flow disagrees — trusting CoinGecko/model not the crowd", deterministic.confidence * 0.95);
  }
  if (deterministic) return deterministic;
  if (flow) return flow;

  const crossMarket = await estimateCrossMarket(market);
  if (crossMarket) return crossMarket;

  return estimateLlm(market);
}
