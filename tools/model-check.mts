/**
 * Revalues every published company with the working tree's model and compares it with the
 * live valuations.json: distribution, and every name that moved more than 5%.
 *
 *   npx tsx tools/model-check.mts [out.json]
 *
 * One Yahoo fetch per company, two at a time; Yahoo refuses past roughly that.
 */
import { writeFile } from 'node:fs/promises';
import { buildValuation } from '../lib/valuation';

const pub: any = await fetch('https://dcf.charlietrenorden.com/valuations.json').then((r) => r.json());
const tickers = Object.keys(pub.ratios);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function one(t: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const v: any = await buildValuation(t, { scenario: 'base', horizonYears: 10 });
      return { t, live: pub.ratios[t], now: v.valuePerShareQuoted / v.fundamentals.price };
    } catch (e: any) {
      if (/Too Many/.test(e.message) && attempt < 2) {
        await pause(60000);
        continue;
      }
      return { t, live: pub.ratios[t], error: String(e.message).slice(0, 120) };
    }
  }
}

const rows: any[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: 2 }, async () => {
    for (;;) {
      const i = next++;
      if (i >= tickers.length) return;
      rows.push(await one(tickers[i]));
    }
  })
);
if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(rows));

const ok = rows.filter((r) => !r.error);
const median = (x: number[]) => [...x].sort((a, b) => a - b)[Math.floor(x.length / 2)];
const line = (label: string, x: number[]) =>
  console.log(
    `${label}  median ${median(x).toFixed(2)}  0.5-2x ${x.filter((v) => v >= 0.5 && v <= 2).length}  >2x ${x.filter((v) => v > 2).length}  <0.5x ${x.filter((v) => v < 0.5).length}`
  );
console.log(`${ok.length} valued, ${rows.length - ok.length} errors`);
line('live', ok.map((r) => r.live));
line('now ', ok.map((r) => r.now));
for (const r of ok.filter((r) => Math.abs(r.now / r.live - 1) > 0.05).sort((a, b) => a.now / a.live - b.now / b.live)) {
  console.log(`  ${r.t.padEnd(9)} ${r.live.toFixed(2)} -> ${r.now.toFixed(2)}`);
}
