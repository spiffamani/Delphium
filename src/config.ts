import "dotenv/config";

/**
 * Every tunable in one place. Defaults ARE the recommended competition values;
 * .env overrides them (and .env wins, so keep it in sync when you change one).
 */

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`Env var ${name}="${raw}" is not a number`);
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return raw === "1" || raw.toLowerCase() === "true";
}

export const CONFIG = {
  // ── Identity / network ────────────────────────────────────────────────────
  network: process.env.DELPHI_NETWORK ?? "competition-testnet",

  // ── Decision thresholds ───────────────────────────────────────────────────
  // A trade needs a countable number, and the required edge scales with how
  // trustworthy the number's source is. Set any of these to 1 to disable it.
  minEdge: {
    deterministic: num("DELPHIUM_MIN_EDGE_DETERMINISTIC", 0.04),
    facts: num("DELPHIUM_MIN_EDGE_FACTS", 0.05),
    flow: num("DELPHIUM_MIN_EDGE_FLOW", 0.08),
    crossmarket: num("DELPHIUM_MIN_EDGE_CROSSMARKET", 0.07),
    llm: num("DELPHIUM_MIN_EDGE_LLM", 0.10),
  },

  minOutcomeProbability: num("DELPHIUM_MIN_OUTCOME_PROB", 0.75),
  minConfidence: num("DELPHIUM_MIN_CONFIDENCE", 0.70),

  // ── Sizing (always from spendable cash — wealth locked in shares is not spendable) ──
  kellyFraction: num("DELPHIUM_KELLY_FRACTION", 0.30),
  edgeSizeBoost: num("DELPHIUM_EDGE_SIZE_BOOST", 0.5),
  maxFractionPerMarket: num("DELPHIUM_MAX_PER_MARKET", 0.20),
  maxFractionPerGroup: num("DELPHIUM_MAX_PER_GROUP", 0.30),
  // Hard ceiling on how much of the stack each signal type may ever hold.
  // The LLM cap is deliberately tiny: overconfident LLM sizing is the single
  // biggest account-killer we have observed in this competition.
  maxFractionPerSource: {
    deterministic: num("DELPHIUM_MAX_SOURCE_DETERMINISTIC", 0.60),
    facts: num("DELPHIUM_MAX_SOURCE_FACTS", 0.60),
    flow: num("DELPHIUM_MAX_SOURCE_FLOW", 0.20),
    crossmarket: num("DELPHIUM_MAX_SOURCE_CROSSMARKET", 0.40),
    llm: num("DELPHIUM_MAX_SOURCE_LLM", 0.10),
  },
  cashFloorFraction: num("DELPHIUM_CASH_FLOOR", 0.05),
  minTradeTokens: num("DELPHIUM_MIN_TRADE_TOKENS", 1),

  // ── Circuit breaker ───────────────────────────────────────────────────────
  // If bankroll drops this far below the UTC-day anchor, stop buying until
  // tomorrow. Redeems keep running. This is the brake the sister agent lacked.
  maxDailyDrawdown: num("DELPHIUM_MAX_DAILY_DRAWDOWN", 0.12),

  // ── Execution ─────────────────────────────────────────────────────────────
  slippageBps: BigInt(num("DELPHIUM_SLIPPAGE_BPS", 300)),
  // The quoted fill must retain at least this fraction of the signal edge,
  // otherwise our own LMSR price impact already ate the trade.
  minEdgeRetainedAfterImpact: num("DELPHIUM_MIN_EDGE_RETAINED", 0.40),

  // ── Scheduling ────────────────────────────────────────────────────────────
  scanIntervalMs: num("DELPHIUM_SCAN_INTERVAL_MS", 90_000),
  sweepIntervalMs: num("DELPHIUM_SWEEP_INTERVAL_MS", 5 * 60_000),

  // ── Safety ────────────────────────────────────────────────────────────────
  dryRun: bool("DELPHIUM_DRY_RUN", true),
  minEthReserve: num("DELPHIUM_MIN_ETH_RESERVE", 0.0005),
  maxOpenPositions: num("DELPHIUM_MAX_OPEN_POSITIONS", 12),

  // ── Optional integrations ─────────────────────────────────────────────────
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  discordWebhookUrl: process.env.DELPHIUM_DISCORD_WEBHOOK ?? "",
} as const;

export const COLLATERAL_DECIMALS = 6;
export const SHARE_DECIMALS = 18;
