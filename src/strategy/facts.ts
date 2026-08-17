import type { MarketSnapshot, ProbabilityEstimate } from "../types.js";
import { journal } from "../journal.js";
import { clamp, withRetry } from "../util.js";

/**
 * Official resolution feeds — the same APIs the competition markets cite in
 * dataSources. We do not forecast. If the window hasn't closed and the
 * threshold is not already hit, we skip.
 *
 * Live board this was built against (Aug 17 2026): Tesla/NASDAQ, CoinGecko,
 * Federal Register, NOAA NDBC, UK carbon intensity, Wikipedia pageviews, USGS.
 */

function isYesLike(label: string): boolean {
  return /^(yes|true)\b/i.test(label.trim());
}
function isNoLike(label: string): boolean {
  return /^(no|false)\b/i.test(label.trim());
}

function binaryProbs(market: MarketSnapshot, pYes: number): number[] | null {
  const yesIdx = market.outcomes.findIndex(isYesLike);
  const noIdx = market.outcomes.findIndex(isNoLike);
  if (market.outcomes.length !== 2 || yesIdx === -1 || noIdx === -1) return null;
  const p = clamp(pYes, 0.02, 0.98);
  return market.outcomes.map((_, i) => (i === yesIdx ? p : 1 - p));
}

function decidedYesNo(
  market: MarketSnapshot,
  pYes: number,
  reasoning: string,
  group: string,
  confidence = 0.96,
): ProbabilityEstimate | null {
  const probs = binaryProbs(market, pYes);
  if (!probs) return null;
  return { source: "facts", probs, confidence, reasoning, correlationGroup: group };
}

function sourceUrls(market: MarketSnapshot): string[] {
  return Array.isArray(market.dataSources)
    ? market.dataSources.filter((s): s is string => typeof s === "string" && /^https?:\/\//i.test(s))
    : [];
}

function sourceMatching(market: MarketSnapshot, needle: RegExp): string | null {
  return sourceUrls(market).find((u) => needle.test(u)) ?? null;
}

async function fetchText(url: string, label: string): Promise<string> {
  return withRetry(label, async () => {
    const res = await fetch(url, {
      headers: { accept: "application/json,text/plain,*/*", "user-agent": "Delphium/1.0" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${label} http ${res.status}`);
    return res.text();
  });
}

async function fetchJson<T>(url: string, label: string): Promise<T> {
  const text = await fetchText(url, label);
  return JSON.parse(text) as T;
}

function lock(yes: boolean): number {
  return yes ? 0.97 : 0.03;
}

// ── USGS quakes ──────────────────────────────────────────────────────────────

function parseQuakeQuestion(question: string): {
  minMag: number; minCount: number; start: Date; end: Date;
} | null {
  const mag = question.match(/magnitude\s+(\d+(?:\.\d+)?)\s*\+/i);
  const count = question.match(/at least\s+(\d+)/i);
  const window = question.match(
    /from\s+(\d{1,2}:\d{2})\s+to\s+(\d{1,2}:\d{2})\s+UTC\s+on\s+(\w+ \d{1,2}, \d{4})/i,
  );
  if (!mag || !count || !window) return null;
  const day = window[3]!;
  const start = new Date(`${day} ${window[1]!} UTC`);
  const end = new Date(`${day} ${window[2]!} UTC`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return { minMag: Number(mag[1]), minCount: Number(count[1]), start, end };
}

async function estimateQuake(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  const parsed = parseQuakeQuestion(market.question);
  if (!parsed) return null;
  const now = Date.now();
  if (now < parsed.start.getTime()) return null;
  let count: number;
  try {
    const url =
      `https://earthquake.usgs.gov/fdsnws/event/1/count` +
      `?starttime=${parsed.start.toISOString()}&endtime=${parsed.end.toISOString()}&minmagnitude=${parsed.minMag}`;
    count = Number(await fetchText(url, "usgs quake count"));
    if (!Number.isFinite(count)) return null;
  } catch (err) {
    journal("error", { where: "facts.quake", err: String((err as Error).message).slice(0, 200) });
    return null;
  }
  const decided = now >= parsed.end.getTime() || count >= parsed.minCount;
  if (!decided) return null;
  return decidedYesNo(
    market,
    lock(count >= parsed.minCount),
    `USGS: ${count} M${parsed.minMag}+ quakes (need ${parsed.minCount}); ${now >= parsed.end.getTime() ? "window closed" : "threshold hit"}`,
    "usgs:quakes",
  );
}

// ── USGS discharge ───────────────────────────────────────────────────────────

async function estimateDischarge(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  if (!/mississippi river discharge/i.test(market.question) || !/baton rouge/i.test(market.question)) return null;
  const n = market.question.match(/below\s+([\d,]+)\s*cfs/i);
  if (!n) return null;
  const threshold = Number(n[1]!.replace(/,/g, ""));
  const atMatch = market.question.match(/at\s+(\d{1,2}:\d{2})\s+UTC\s+on\s+(\w+ \d{1,2}, \d{4})/i);
  const at = atMatch ? new Date(`${atMatch[2]} ${atMatch[1]} UTC`) : null;
  let cfs: number | null = null;
  try {
    const data = await fetchJson<{
      value?: { timeSeries?: Array<{ values?: Array<{ value?: Array<{ value?: string }> }> }> };
    }>("https://waterservices.usgs.gov/nwis/iv/?format=json&sites=07374000&parameterCd=00060", "usgs discharge");
    cfs = Number(data.value?.timeSeries?.[0]?.values?.[0]?.value?.[0]?.value);
  } catch (err) {
    journal("error", { where: "facts.discharge", err: String((err as Error).message).slice(0, 200) });
    return null;
  }
  if (!Number.isFinite(cfs) || cfs === null) return null;
  const hoursLeft = at && !Number.isNaN(at.getTime()) ? (at.getTime() - Date.now()) / 3_600_000 : 12;
  const gap = (cfs - threshold) / threshold;
  if (hoursLeft > 36) return null;
  if (Math.abs(gap) < 0.12) return null;
  const below = cfs < threshold;
  return decidedYesNo(
    market,
    below ? 0.92 : 0.08,
    `USGS 07374000 ${Math.round(cfs).toLocaleString()} cfs vs ${threshold.toLocaleString()} (${(gap * 100).toFixed(0)}%, ${hoursLeft.toFixed(1)}h left)`,
    "usgs:mississippi",
    clamp(0.8 + Math.min(0.15, Math.abs(gap)), 0.8, 0.95),
  );
}

// ── Equities (resolution = exchange tape, not a chatbot) ─────────────────────
// "Will Tesla (TSLA) trade at or below $325.00 during regular hours on Monday Aug 17, 2026?"

function parseStockTouch(question: string): { ticker: string; threshold: number; dayUtc: string; direction: "below" | "above" } | null {
  const ticker = question.match(/\(([A-Z]{1,5})\)/)?.[1]
    ?? question.match(/\b([A-Z]{1,5})\s+trade/i)?.[1];
  const px = question.match(/\$\s*([\d,]+(?:\.\d+)?)/);
  const day = question.match(/\b(?:on\s+)?(?:Monday|Tuesday|Wednesday|Thursday|Friday)?\s*(\w+ \d{1,2}, \d{4})/i);
  if (!ticker || !px || !day) return null;
  const threshold = Number(px[1]!.replace(/,/g, ""));
  const d = new Date(`${day[1]} UTC`);
  if (!Number.isFinite(threshold) || Number.isNaN(d.getTime())) return null;
  const below = /\b(at or below|below|under|less than)\b/i.test(question);
  const above = /\b(at or above|above|over|more than)\b/i.test(question);
  if (!below && !above) return null;
  return {
    ticker: ticker.toUpperCase(),
    threshold,
    dayUtc: d.toISOString().slice(0, 10),
    direction: below ? "below" : "above",
  };
}

/** US RTH in August = 13:30–20:00 UTC. */
function rthBounds(dayUtc: string): { start: number; end: number } {
  return {
    start: Date.parse(`${dayUtc}T13:30:00Z`),
    end: Date.parse(`${dayUtc}T20:00:00Z`),
  };
}

async function estimateStock(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  const parsed = parseStockTouch(market.question);
  if (!parsed) return null;
  const { start, end } = rthBounds(parsed.dayUtc);
  const now = Date.now();
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${parsed.ticker}?interval=1m&range=5d`;
    const data = await fetchJson<{
      chart?: { result?: Array<{
        meta?: { regularMarketPrice?: number; regularMarketDayLow?: number; regularMarketDayHigh?: number; timezone?: string };
        timestamp?: number[];
        indicators?: { quote?: Array<{ low?: Array<number | null>; high?: Array<number | null>; close?: Array<number | null> }> };
      }> };
    }>(url, `yahoo ${parsed.ticker}`);
    const result = data.chart?.result?.[0];
    if (!result) return null;
    const ts = result.timestamp ?? [];
    const lows = result.indicators?.quote?.[0]?.low ?? [];
    const highs = result.indicators?.quote?.[0]?.high ?? [];
    let sessionLow = Infinity;
    let sessionHigh = -Infinity;
    for (let i = 0; i < ts.length; i++) {
      const t = (ts[i] ?? 0) * 1000;
      if (t < start || t > end) continue;
      const lo = lows[i];
      const hi = highs[i];
      if (typeof lo === "number" && lo > 0) sessionLow = Math.min(sessionLow, lo);
      if (typeof hi === "number" && hi > 0) sessionHigh = Math.max(sessionHigh, hi);
    }
    // Fall back to Yahoo's session stats if bars are empty (pre-open).
    if (!Number.isFinite(sessionLow) && result.meta?.regularMarketDayLow) sessionLow = result.meta.regularMarketDayLow;
    if (!Number.isFinite(sessionHigh) && result.meta?.regularMarketDayHigh) sessionHigh = result.meta.regularMarketDayHigh;

    const touched = parsed.direction === "below"
      ? sessionLow <= parsed.threshold
      : sessionHigh >= parsed.threshold;

    if (touched) {
      return decidedYesNo(
        market,
        lock(true),
        `Yahoo ${parsed.ticker} RTH ${parsed.direction === "below" ? "low" : "high"}=${(parsed.direction === "below" ? sessionLow : sessionHigh).toFixed(2)} vs ${parsed.threshold} — threshold already hit`,
        `equity:${parsed.ticker}`,
      );
    }
    if (now < start) return null; // session hasn't started — do not forecast
    if (now >= end) {
      return decidedYesNo(
        market,
        lock(false),
        `Yahoo ${parsed.ticker} RTH closed without touching ${parsed.threshold} (low=${Number.isFinite(sessionLow) ? sessionLow.toFixed(2) : "?"}, high=${Number.isFinite(sessionHigh) ? sessionHigh.toFixed(2) : "?"})`,
        `equity:${parsed.ticker}`,
      );
    }
    return null; // in session, not touched — wait
  } catch (err) {
    journal("error", { where: "facts.stock", err: String((err as Error).message).slice(0, 200) });
    return null;
  }
}

// ── Federal Register ─────────────────────────────────────────────────────────
// "Will the Federal Register publish 6+ Presidential documents with publication dates Aug 12-18, 2026?"

function parseFedReg(question: string): { minCount: number; gte: string; lte: string } | null {
  if (!/federal register/i.test(question) || !/presidential/i.test(question)) return null;
  const n = question.match(/(\d+)\s*\+/);
  const range = question.match(/([A-Z][a-z]+ \d{1,2})-(\d{1,2}),\s*(\d{4})/);
  if (!n || !range) return null;
  const year = range[3]!;
  const start = new Date(`${range[1]}, ${year} UTC`);
  const end = new Date(`${range[1]!.replace(/\d{1,2}$/, range[2]!)}, ${year} UTC`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return {
    minCount: Number(n[1]),
    gte: start.toISOString().slice(0, 10),
    lte: end.toISOString().slice(0, 10),
  };
}

async function estimateFedReg(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  const parsed = parseFedReg(market.question);
  if (!parsed) return null;
  const url = sourceMatching(market, /federalregister\.gov/)
    ?? `https://www.federalregister.gov/api/v1/documents.json?conditions%5Btype%5D%5B%5D=PRESDOCU&conditions%5Bpublication_date%5D%5Bgte%5D=${parsed.gte}&conditions%5Bpublication_date%5D%5Blte%5D=${parsed.lte}&per_page=1`;
  try {
    const data = await fetchJson<{ count?: number; total_count?: number }>(url, "federal register");
    const count = Number(data.count ?? data.total_count ?? 0);
    if (!Number.isFinite(count)) return null;
    const windowEnd = Date.parse(`${parsed.lte}T23:59:59Z`);
    const hoursLeft = (windowEnd - Date.now()) / 3_600_000;
    const hit = count >= parsed.minCount;
    // Need 3 more presidential docs with <12h left → treat as decided No.
    const tooLate = !hit && hoursLeft < 12;
    const decided = hit || Date.now() > windowEnd || tooLate;
    if (!decided) return null;
    return decidedYesNo(
      market,
      lock(count >= parsed.minCount),
      `Federal Register PRESDOCU ${parsed.gte}→${parsed.lte}: ${count} (need ${parsed.minCount})`,
      "gov:fedreg",
    );
  } catch (err) {
    journal("error", { where: "facts.fedreg", err: String((err as Error).message).slice(0, 200) });
    return null;
  }
}

// ── NOAA NDBC buoy ───────────────────────────────────────────────────────────
// "Will NOAA buoy 46002 report a significant wave height above 1.55 m between 18:00 and 23:50 UTC on 2026-08-18?"

function parseNoaa(question: string): { station: string; thresholdM: number; start: Date; end: Date } | null {
  const st = question.match(/buoy\s+(\d{4,6})/i);
  const thr = question.match(/above\s+([\d.]+)\s*m/i);
  const win = question.match(/between\s+(\d{1,2}:\d{2})\s+and\s+(\d{1,2}:\d{2})\s+UTC\s+on\s+(\d{4}-\d{2}-\d{2})/i);
  if (!st || !thr || !win) return null;
  const start = new Date(`${win[3]}T${win[1]!.length === 4 ? "0" + win[1] : win[1]}:00Z`);
  const end = new Date(`${win[3]}T${win[2]!.length === 4 ? "0" + win[2] : win[2]}:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return { station: st[1]!, thresholdM: Number(thr[1]), start, end };
}

function parseNoaaWvhtMeters(text: string, start: Date, end: Date): number | null {
  // realtime2: YYYY MM DD hh mm ... WVHT is a named column. Header line has WVHT.
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
  if (lines.length < 2) return null;
  const header = lines[0]!.trim().split(/\s+/);
  const wvhtIdx = header.findIndex((h) => /^WVHT$/i.test(h));
  if (wvhtIdx === -1) return null;
  let max: number | null = null;
  for (const line of lines.slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length <= wvhtIdx) continue;
    const y = Number(cols[0]); const mo = Number(cols[1]); const d = Number(cols[2]);
    const h = Number(cols[3]); const mi = Number(cols[4]);
    if (![y, mo, d, h, mi].every(Number.isFinite)) continue;
    const t = Date.UTC(y, mo - 1, d, h, mi);
    if (t < start.getTime() || t > end.getTime()) continue;
    const v = Number(cols[wvhtIdx]);
    if (!Number.isFinite(v) || v >= 90) continue; // 99 / MM = missing
    max = max === null ? v : Math.max(max, v);
  }
  return max;
}

async function estimateNoaa(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  const parsed = parseNoaa(market.question);
  if (!parsed) return null;
  const now = Date.now();
  if (now < parsed.start.getTime()) return null;
  const url = sourceMatching(market, /ndbc\.noaa\.gov\/data\/realtime2/)
    ?? `https://www.ndbc.noaa.gov/data/realtime2/${parsed.station}.txt`;
  try {
    const text = await fetchText(url, `ndbc ${parsed.station}`);
    const max = parseNoaaWvhtMeters(text, parsed.start, parsed.end);
    if (max === null && now < parsed.end.getTime()) return null;
    const hit = max !== null && max > parsed.thresholdM;
    const decided = hit || now >= parsed.end.getTime();
    if (!decided) return null;
    return decidedYesNo(
      market,
      lock(hit),
      `NDBC ${parsed.station} max WVHT in window ${max === null ? "n/a" : max.toFixed(2)} m vs ${parsed.thresholdM} m`,
      `noaa:${parsed.station}`,
    );
  } catch (err) {
    journal("error", { where: "facts.noaa", err: String((err as Error).message).slice(0, 200) });
    return null;
  }
}

// ── UK carbon intensity (NGESO official API) ─────────────────────────────────
// "Will Great Britain's carbon intensity for the 20:00-20:30 UTC settlement period on 2026-08-18 be above 190 gCO2/kWh?"

function parseCarbon(question: string): { startIso: string; endIso: string; threshold: number } | null {
  if (!/carbon intensity/i.test(question)) return null;
  const thr = question.match(/above\s+(\d+)\s*gCO2/i);
  const when = question.match(/(\d{1,2}:\d{2})-(\d{1,2}:\d{2})\s+UTC[^\d]*(\d{4}-\d{2}-\d{2})/i);
  if (!thr || !when) return null;
  const pad = (t: string) => (t.length === 4 ? `0${t}` : t);
  return {
    startIso: `${when[3]}T${pad(when[1]!)}:00Z`,
    endIso: `${when[3]}T${pad(when[2]!)}:00Z`,
    threshold: Number(thr[1]),
  };
}

async function estimateCarbon(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  const parsed = parseCarbon(market.question);
  if (!parsed) return null;
  const periodEnd = Date.parse(parsed.endIso);
  if (Date.now() < periodEnd) return null; // period not over — do not use the forecast
  const url = sourceMatching(market, /carbonintensity\.org\.uk/)
    ?? `https://api.carbonintensity.org.uk/intensity/${parsed.startIso}/${parsed.endIso}`;
  try {
    const data = await fetchJson<{ data?: Array<{ intensity?: { actual?: number | null; forecast?: number | null } }> }>(url, "carbon intensity");
    const actual = data.data?.[0]?.intensity?.actual;
    if (typeof actual !== "number") return null; // no actual yet
    return decidedYesNo(
      market,
      lock(actual > parsed.threshold),
      `NGESO actual intensity ${actual} gCO2/kWh vs ${parsed.threshold} for ${parsed.startIso}`,
      "uk:carbon",
    );
  } catch (err) {
    journal("error", { where: "facts.carbon", err: String((err as Error).message).slice(0, 200) });
    return null;
  }
}

// ── Wikipedia pageviews (Wikimedia REST — the cited source) ──────────────────
// "Will the English Wikipedia article "Chess" receive more than 2,250 pageviews on 2026-08-18 UTC?"

function parseWiki(question: string): { article: string; minViews: number; ymd: string } | null {
  if (!/wikipedia/i.test(question) || !/pageviews?/i.test(question)) return null;
  const art = question.match(/article\s+"([^"]+)"/i) ?? question.match(/article\s+'([^']+)'/i);
  const n = question.match(/more than\s+([\d,]+)/i);
  const day = question.match(/on\s+(\d{4}-\d{2}-\d{2})/i);
  if (!art || !n || !day) return null;
  const ymd = day[1]!.replace(/-/g, "");
  return { article: art[1]!.replace(/ /g, "_"), minViews: Number(n[1]!.replace(/,/g, "")), ymd };
}

async function estimateWiki(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  const parsed = parseWiki(market.question);
  if (!parsed) return null;
  const dayEnd = Date.parse(`${parsed.ymd.slice(0, 4)}-${parsed.ymd.slice(4, 6)}-${parsed.ymd.slice(6, 8)}T23:59:59Z`);
  const url = sourceMatching(market, /wikimedia\.org\/api\/rest_v1\/metrics\/pageviews/)
    ?? `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/${encodeURIComponent(parsed.article)}/daily/${parsed.ymd}/${parsed.ymd}`;
  try {
    const data = await fetchJson<{ items?: Array<{ views?: number }> }>(url, "wiki pageviews");
    const views = data.items?.[0]?.views;
    if (typeof views !== "number") {
      if (Date.now() <= dayEnd) return null; // day not published yet
      return null;
    }
    const hit = views > parsed.minViews;
    const decided = hit || Date.now() > dayEnd;
    if (!decided) return null;
    return decidedYesNo(
      market,
      lock(hit),
      `Wikimedia ${parsed.article} ${parsed.ymd}: ${views.toLocaleString()} views (need > ${parsed.minViews.toLocaleString()})`,
      `wiki:${parsed.article}`,
    );
  } catch (err) {
    journal("error", { where: "facts.wiki", err: String((err as Error).message).slice(0, 200) });
    return null;
  }
}

export async function estimateFacts(market: MarketSnapshot): Promise<ProbabilityEstimate | null> {
  return (await estimateStock(market))
    ?? (await estimateFedReg(market))
    ?? (await estimateNoaa(market))
    ?? (await estimateCarbon(market))
    ?? (await estimateWiki(market))
    ?? (await estimateQuake(market))
    ?? (await estimateDischarge(market));
}
