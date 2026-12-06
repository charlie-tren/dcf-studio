/**
 * Reverse DCF for a list of live tickers: what the price implies, next to the base case.
 * Run with: npx tsx scripts/implied-batch.ts 4377.T 2124.T ...
 */
import { buildValuation } from '../lib/valuation';

const pct = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '  n/a' : `${(100 * x).toFixed(1)}%`);

async function main() {
  const out: Record<string, unknown>[] = [];
  for (const t of process.argv.slice(2)) {
    try {
      const v = await buildValuation(t, { scenario: 'base', horizonYears: 10 });
      const a = v.assumptions;
      const row = {
        t,
        price: v.fundamentals.price,
        value: +v.valuePerShareQuoted.toFixed(2),
        upside: +v.upside.toFixed(3),
        wacc: +a.wacc.toFixed(4),
        baseGrowthAvg: +(a.revenueGrowth.reduce((p, g) => p * (1 + g), 1) ** (1 / a.revenueGrowth.length) - 1).toFixed(4),
        baseMargin: +a.ebitMargin[a.ebitMargin.length - 1].toFixed(4),
        impliedGrowth: v.implied.revenueGrowth,
        impliedMargin: v.implied.ebitMargin,
        impliedWacc: v.implied.wacc,
        flags: (v.flags ?? []).map((f: { severity: string; message?: string }) => f.severity).join(','),
      };
      out.push(row);
      console.log(
        `${t.padEnd(10)} px ${row.price}  value ${row.value}  wacc ${pct(row.wacc)}  base g ${pct(row.baseGrowthAvg)} m ${pct(row.baseMargin)}  implied g ${pct(row.impliedGrowth)} m ${pct(row.impliedMargin)} wacc ${pct(row.impliedWacc)}  ${row.flags}`
      );
    } catch (e) {
      console.log(`${t.padEnd(10)} failed: ${(e as Error).message}`);
    }
  }
  console.log(JSON.stringify(out));
}

main();
