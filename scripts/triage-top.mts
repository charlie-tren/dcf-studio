/**
 * Triage the Top 50: per name, the model's drivers next to consensus and the ratio with one
 * driver swapped at a time. Raw Yahoo pulls cache to the folder given, so reruns cost nothing.
 *
 *   npx tsx scripts/triage-top.ts <cacheDir> TICKER [TICKER ...]
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { valueFundamentals } from '../lib/valuation';
import { normalise } from '../lib/normalise';
import { majorCurrency } from '../lib/fx';
import { resolveRiskFree } from '../lib/riskfree';
import { fetchFxRate, fetchTicker, type RawTicker } from '../lib/yahoo';

const [dir, ...tickers] = process.argv.slice(2);
await mkdir(dir, { recursive: true });
const rf = new Map<string, any>();

async function raw(t: string): Promise<RawTicker> {
  const p = join(dir, `${t}.json`);
  try {
    return JSON.parse(await readFile(p, 'utf8'));
  } catch {
    const r = await fetchTicker(t);
    await writeFile(p, JSON.stringify(r));
    return r;
  }
}

const pct = (v: number) => (v * 100).toFixed(1);
const num = (v: any) => (v && typeof v === 'object' && 'raw' in v ? v.raw : v);

for (const t of tickers) {
  try {
    const r = await raw(t);
    const f = normalise(t, r);
    const mkt = t.endsWith('.AX') ? 'AX' : 'US';
    if (!rf.has(mkt)) rf.set(mkt, await resolveRiskFree(t));
    const q = majorCurrency(f.quoteCurrency);
    const fx = q === f.reportingCurrency ? 1 : (await fetchFxRate(f.reportingCurrency, q)) ?? 1;
    const base = valueFundamentals(f, rf.get(mkt), fx, { scenario: 'base', horizonYears: 10 });
    const a = base.assumptions;
    const ratio = (o: any) =>
      valueFundamentals(f, rf.get(mkt), fx, { scenario: 'base', horizonYears: 10, overrides: o }).valuePerShareQuoted /
      f.price;
    const ys = f.years;
    const margins = ys.map((y) => y.ebit.value / y.revenue.value);
    const latestM = margins[0];
    const n = a.horizonYears;
    const fd: any = r.quote.financialData ?? {};
    const ks: any = r.quote.defaultKeyStatistics ?? {};
    const trend: any[] = (r.quote.earningsTrend as any)?.trend ?? [];
    const tr = (p: string) => trend.find((x) => x.period === p);
    const eps0 = num(tr('0y')?.earningsEstimate?.avg);
    const eps1 = num(tr('+1y')?.earningsEstimate?.avg);
    const g0 = num(tr('0y')?.revenueEstimate?.growth);
    const g1 = num(tr('+1y')?.revenueEstimate?.growth);
    const er = base.excessReturns ? ' [excess returns]' : '';
    console.log(`\n## ${t} ${f.name} ${f.industry ?? ''}${er}`);
    console.log(
      `ratio ${(base.valuePerShareQuoted / f.price).toFixed(2)}  px ${f.price} ${f.quoteCurrency}  value ${base.valuePerShareQuoted.toFixed(2)}  rep ${f.reportingCurrency} fx ${fx.toFixed(3)}`
    );
    console.log(
      `margins newest->oldest ${margins.map(pct).join(' ')} | model yr1 ${pct(a.ebitMargin[0])} yr10 ${pct(a.ebitMargin[n - 1])}`
    );
    console.log(
      `rev ${ys.map((y) => (y.revenue.value / 1e9).toFixed(2)).join(' ')} bn (${ys.map((y) => y.periodEnd.slice(0, 7)).join(' ')})`
    );
    console.log(
      `growth model ${a.revenueGrowth.slice(0, 3).map(pct).join(' ')} .. ${pct(a.revenueGrowth[n - 1])} | cons 0y ${g0 != null ? pct(g0) : '-'} +1y ${g1 != null ? pct(g1) : '-'}`
    );
    console.log(
      `wacc ${pct(a.wacc)} tg ${pct(a.terminalGrowth)} tax ${pct(a.taxRate)} capex ${pct(a.capexPctRevenue)} D&A ${pct(a.daPctRevenue)} nwc ${pct(a.nwcPctRevenueChange)} | netClaims ${(f.bridge.netClaims / 1e9).toFixed(2)}bn shares ${(f.bridge.shares / 1e6).toFixed(0)}m`
    );
    console.log(
      `trailPE ${num(ks.trailingEps) ? (f.price / num(ks.trailingEps)).toFixed(1) : '-'} fwdPE ${num(ks.forwardPE)?.toFixed?.(1) ?? '-'} | consEPS 0y ${eps0 ?? '-'} +1y ${eps1 ?? '-'} | fcf ${num(fd.freeCashflow) ? (num(fd.freeCashflow) / 1e9).toFixed(2) : '-'}bn  mcap ${(f.marketCap / 1e9).toFixed(2)}bn`
    );
    if (!base.excessReturns && eps0) {
      const rev1 = ys[0].revenue.value * (1 + a.revenueGrowth[0]);
      const int = ys[0].interestExpense?.value ?? 0;
      const eps1Model = ((rev1 * a.ebitMargin[0] - Math.abs(int)) * (1 - a.taxRate)) / f.bridge.shares;
      const yaEps = num(tr('0y')?.earningsEstimate?.yearAgoEps);
      console.log(
        `EPS1 model/cons x${(eps1Model / eps0).toFixed(2)} (x${((eps1Model * fx) / eps0).toFixed(2)} if cons in quote ccy) | model ${eps1Model.toFixed(2)} cons ${eps0} yearAgo ${yaEps}`
      );
    }
    if (!base.excessReturns) {
      const swaps: Record<string, any> = {
        latestMargin: { ebitMargin: Array(n).fill(latestM) },
        flatGrowth: { revenueGrowth: Array(n).fill(0) },
        waccPlus1: { wacc: a.wacc + 0.01 },
      };
      console.log(
        'swaps ' + Object.entries(swaps).map(([k, o]) => `${k} ${ratio(o).toFixed(2)}`).join('  ')
      );
    }
    for (const fl of base.flags) if (fl.severity !== 'info') console.log(`flag ${fl.code}: ${fl.message.slice(0, 140)}`);
  } catch (e: any) {
    console.log(`\n## ${t} ERROR ${String(e.message).slice(0, 200)}`);
  }
}
