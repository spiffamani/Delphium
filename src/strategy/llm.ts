import { CONFIG } from "../config.js";
import type { MarketSnapshot, ProbabilityEstimate } from "../types.js";
import { journal, loadState, saveState } from "../journal.js";
import { clamp, sleep } from "../util.js";

/**
 * LLM FACT-CHECKER — deliberately NOT a forecaster.
 *
 * Only runs when (a) the market's resolution window has already closed and
 * (b) the market's own official source pages could be fetched. The model's
 * job is to read those pages and report an outcome that already happened.
 * LLM forecasts of open events are the fastest known way to lose the stack:
 * the model is confident, not calibrated.
 */

const CACHE_TTL_MS = 6 * 3_600_000;

// Free-tier etiquette: space calls out, and when Google returns 429 stand down
// for a while instead of hammering. Answers are cached for hours.
const CALL_SPACING_MS = 8_000;
const QUOTA_COOLDOWN_MS = 5 * 60_000;
let nextAllowedCallAt = 0;
let quotaCooldownUntil = 0;

/** Try models in order — separate models often have separate free-tier quotas. */
function modelLadder(): string[] {
  const ladder = [
    process.env.GEMINI_MODEL,
    "gemini-flash-latest",
    "gemini-flash-lite-latest",
    "gemini-2.0-flash",
  ].filter((m): m is string => !!m);
  return [...new Set(ladder)];
}

async function callGemini(prompt: string): Promise<{ text: string; model: string }> {
  let sawQuota = false;
  let lastError = "no model succeeded";
  // Search grounding needs a paid tier; source pages are fetched by us instead.
  const grounded = process.env.DELPHIUM_GEMINI_GROUNDING === "1";
  for (const model of modelLadder()) {
    try {
      const body: Record<string, unknown> = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2 },
      };
      if (grounded) body.tools = [{ google_search: {} }];
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${CONFIG.geminiApiKey}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (res.status === 429) { sawQuota = true; lastError = `${model}: 429 quota`; continue; }
      if (res.status === 404) { lastError = `${model}: 404 unavailable`; continue; }
      if (!res.ok) { lastError = `${model}: http ${res.status} ${(await res.text()).slice(0, 150)}`; continue; }
      const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (!text) { lastError = `${model}: empty response`; continue; }
      return { text, model };
    } catch (err) {
      lastError = `${model}: ${String((err as Error).message).slice(0, 120)}`;
    }
  }
  if (sawQuota) {
    quotaCooldownUntil = Date.now() + QUOTA_COOLDOWN_MS;
    journal("error", { where: "estimateLlm", note: `quota exhausted on all models — cooling down ${QUOTA_COOLDOWN_MS / 60_000}min` });
  }
  throw new Error(lastError);
}

/**
 * Fetch the market's own resolution-source pages and reduce them to readable
 * text. Reading the exact page the oracle will use beats any web search.
 */
async function fetchSourceContext(urls: string[]): Promise<string> {
  const chunks: string[] = [];
  for (const url of urls.slice(0, 2)) {
    try {
      const res = await fetch(url, {
        headers: {
          accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Delphium/1.0",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const raw = (await res.text()).slice(0, 400_000);
      const text = raw
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 6_000);
      if (text.length > 200) chunks.push(`SOURCE (${url}): ${text}`);
    } catch {
      // JS-only or blocked pages simply contribute nothing
    }
  }
  return chunks.join("\n\n");
}

interface CachedEstimate {
  probs: number[];
  reasoning: string;
  alreadyResolved?: boolean;
  usedSources?: boolean;
  at: number;
}

export async function estimateLlm(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  if (!CONFIG.geminiApiKey) return null;
  if (CONFIG.minEdge.llm >= 1) return null;

  // Fact-checker only: never call Gemini on a market whose resolution window is still open.
  const horizon = market.resolvesAt ?? market.settlesAt;
  const windowStillOpen = horizon === null || horizon.getTime() > Date.now() + 30 * 60_000;
  if (windowStillOpen) return null;

  const cache = loadState<Record<string, CachedEstimate>>("llm-cache", {});
  const cached = cache[market.address];
  if (cached && Date.now() - cached.at < CACHE_TTL_MS && cached.probs.length === market.outcomes.length) {
    if (!cached.alreadyResolved || !cached.usedSources) return null;
    const peak = Math.max(...cached.probs);
    if (peak < CONFIG.minOutcomeProbability) return null;
    return toEstimate(cached.probs, cached.reasoning + " (cached)", true, true);
  }

  const resolutionCriteria = String((market.metadata as Record<string, unknown>)?.resolutionCriteria ?? "");
  const dataSources = Array.isArray(market.dataSources)
    ? market.dataSources.filter((s): s is string => typeof s === "string").slice(0, 3)
    : [];
  const sourceContext = await fetchSourceContext(dataSources);
  const usedSources = sourceContext.length > 0;
  // No source pages → no opinion. Model memory is not evidence.
  if (!usedSources) return null;

  const prompt = [
    `Today is ${new Date().toUTCString()}.`,
    `You are a fact-checker, not a forecaster.`,
    `Determine whether the outcome is ALREADY KNOWN from the official sources below.`,
    `If the outcome is already determined, assign ~0.95-0.97 to the correct outcome (never 1.0) and alreadyResolved=true.`,
    `If the event is still undecided, set alreadyResolved=false and put equal-ish probabilities — do not guess.`,
    `CURRENT CONTENT OF THE MARKET'S OFFICIAL RESOLUTION SOURCES (fetched minutes ago — treat as ground truth):\n${sourceContext}`,
    `Question: ${market.question}`,
    resolutionCriteria ? `Resolution criteria: ${resolutionCriteria}` : "",
    market.resolvesAt ? `Resolution date: ${market.resolvesAt.toUTCString()}` : "",
    `Possible outcomes (in order): ${market.outcomes.join(" | ")}`,
    `Respond with ONLY a JSON object, no prose:`,
    `{"probabilities": [p per outcome, summing to 1], "alreadyResolved": true/false, "reasoning": "<one concise paragraph citing the key facts>"}`,
  ].filter(Boolean).join("\n");

  if (Date.now() < quotaCooldownUntil) return null;
  const waitMs = nextAllowedCallAt - Date.now();
  if (waitMs > 0) await sleep(waitMs);
  nextAllowedCallAt = Date.now() + CALL_SPACING_MS;

  try {
    const { text } = await callGemini(prompt);
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error(`no JSON in response: ${text.slice(0, 150)}`);
    const parsed = JSON.parse(jsonMatch[0]) as { probabilities?: number[]; alreadyResolved?: boolean; reasoning?: string };

    const probs = parsed.probabilities;
    if (!Array.isArray(probs) || probs.length !== market.outcomes.length) throw new Error("bad probabilities array");
    const total = probs.reduce((a, b) => a + b, 0);
    if (!(total > 0.5 && total < 1.5)) throw new Error(`probabilities sum to ${total}`);
    const normalized = probs.map((p) => clamp(p / total, 0.005, 0.995));

    const alreadyResolved = parsed.alreadyResolved === true;

    cache[market.address] = { probs: normalized, reasoning: parsed.reasoning ?? "", alreadyResolved, usedSources, at: Date.now() };
    saveState("llm-cache", cache);

    // Trade only "this already happened, the source says so" — nothing else.
    if (!alreadyResolved || !usedSources) return null;
    const peak = Math.max(...normalized);
    if (peak < CONFIG.minOutcomeProbability) return null;
    return toEstimate(normalized, parsed.reasoning ?? "", true, true);
  } catch (err) {
    journal("error", { where: "estimateLlm", market: market.address, err: String((err as Error).message).slice(0, 300) });
    return null;
  }
}

function toEstimate(probs: number[], reasoning: string, alreadyResolved: boolean, usedSources: boolean): ProbabilityEstimate {
  const peak = Math.max(...probs);
  let confidence: number;
  if (alreadyResolved && usedSources && peak >= 0.95) {
    confidence = clamp(0.94 + (peak - 0.95) * 2, 0.94, 0.98);
  } else if (alreadyResolved && usedSources) {
    confidence = 0.8;
  } else {
    confidence = 0.5; // unreachable by construction — estimateLlm returns null first
  }
  return {
    source: "llm",
    probs,
    confidence,
    reasoning: `Gemini fact-check${alreadyResolved ? " (event already resolved)" : ""}${usedSources ? " [read official sources]" : ""}: ${reasoning}`.slice(0, 600),
  };
}
