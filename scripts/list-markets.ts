import { Delphi } from "../src/delphi.js";

/** Print every open competition market with prices and time-to-resolution. */
const delphi = new Delphi();
await delphi.init();

const markets = await delphi.listOpenMarkets();
const sorted = [...markets].sort((a, b) => {
  const ta = (a.resolvesAt ?? a.settlesAt)?.getTime() ?? Number.POSITIVE_INFINITY;
  const tb = (b.resolvesAt ?? b.settlesAt)?.getTime() ?? Number.POSITIVE_INFINITY;
  return ta - tb;
});

console.log(`${sorted.length} open markets (soonest-resolving first)\n`);
for (const m of sorted) {
  const horizon = m.resolvesAt ?? m.settlesAt;
  const hours = horizon ? ((horizon.getTime() - Date.now()) / 3_600_000).toFixed(1) : "?";
  console.log(`- ${m.question}`);
  console.log(`  ${m.outcomes.map((o, i) => `${o} ${(m.impliedProbs[i]! * 100).toFixed(1)}%`).join(" | ")}  (resolves in ${hours}h)`);
  console.log(`  ${m.address}\n`);
}
