/**
 * The return today's price earns if revenue and operating margin follow a given five-year path.
 * Input JSON: { "4377.T": { "g5": 0.18, "m5": 0.27 }, ... }  (g5 = revenue growth a year to year 5,
 * m5 = operating margin in year 5). Years 1-5 grow at g5 with margin moving straight to m5; years 6-10
 * fade growth to the engine's terminal rate at m5. Solved with the engine's own backsolve (implied wacc).
 * Optional "claims": millions of reporting currency owed after the newest balance sheet, such as cash paid for
 * an acquisition whose revenue the path includes, or outside holders' share of a listed subsidiary at market.
 * Run with: npx tsx scripts/fundamental-irr.ts paths.json
 */
import { readFileSync } from 'node:fs';
import { buildValuation } from '../lib/valuation';

type Path = { g5: number; m5: number; claims?: number };

async function main() {
  const paths: Record<string, Path> = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const out: Record<string, unknown> = {};
  for (const [t, p] of Object.entries(paths)) {
    try {
      const claimsAfterBalance = (p.claims ?? 0) * 1e6;
      const base = await buildValuation(t, { scenario: 'base', horizonYears: 10, claimsAfterBalance });
      const y0 = base.fundamentals.years[0];
      const m0 = y0.ebit.value / y0.revenue.value;
      const tg = base.assumptions.terminalGrowth;
      const revenueGrowth = Array.from({ length: 10 }, (_, i) => (i < 5 ? p.g5 : p.g5 + ((tg - p.g5) * (i - 4)) / 5));
      const ebitMargin = Array.from({ length: 10 }, (_, i) => (i < 5 ? m0 + ((p.m5 - m0) * (i + 1)) / 5 : p.m5));
      const v = await buildValuation(t, {
        scenario: 'base',
        horizonYears: 10,
        claimsAfterBalance,
        overrides: { revenueGrowth, ebitMargin },
      });
      out[t] = {
        irr: v.implied.wacc,
        baseIrr: base.implied.wacc,
        engineWacc: base.assumptions.wacc,
        m0: +m0.toFixed(4),
        valueAtEngineWacc: +v.valuePerShareQuoted.toFixed(2),
        price: v.fundamentals.price,
      };
      console.log(t, JSON.stringify(out[t]));
    } catch (e) {
      console.log(t, 'failed', (e as Error).message);
    }
  }
  console.log(JSON.stringify(out));
}

main();
