import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { normalise } from '@/lib/normalise';
import { excessReturns, ROE_SPREAD_CEILING } from '@/lib/excessReturns';
import { buildValuation } from '@/lib/valuation';
import { declinedByModel } from '@/lib/batch';
import type { RawTicker } from '@/lib/yahoo';

function raw(t: string): RawTicker {
  return JSON.parse(readFileSync(`tests/fixtures/${t.replace('.', '_')}.json`, 'utf8'));
}
const deps = (t: string) => ({
  fetchTicker: async () => raw(t),
  fetchFxRate: async () => 1,
  resolveRiskFree: async () => ({ rate: 0.042, source: 'test', assumed: false }),
});

describe('excessReturns', () => {
  const f = normalise('CBA.AX', raw('CBA.AX'));
  const er = excessReturns(f, 0.09, 10, 0.025)!;

  it('never earns more in years 1-2 than consensus EPS on the opening book, then fades from there', () => {
    // GQG 18/12/2026: valued on a 112% median ROE while consensus 2027 EPS fell 36%.
    const shares = f.years[0].shares.value;
    const low = { ...f, analystEps: [
      { period: '0y', eps: (0.5 * er.roe * er.years[0].openingBook) / shares, currency: f.reportingCurrency },
      { period: '+1y', eps: (0.5 * er.roe * er.years[1].openingBook) / shares, currency: f.reportingCurrency },
    ] };
    const c = excessReturns(low, 0.09, 10, 0.025, () => 1)!;
    expect(c.years[0].roe).toBeCloseTo(0.5 * er.roe, 6);
    expect(c.years[1].roe).toBeCloseTo(0.5 * er.roe, 6);
    expect(c.years[2].roe).toBeLessThan(er.years[2].roe);
    expect(c.years[9].roe).toBeCloseTo(er.years[9].roe, 6);
    expect(c.equityValue).toBeLessThan(er.equityValue);
  });

  it('is book equity plus the discounted excess returns, recomputed independently', () => {
    expect(er).not.toBeNull();
    let pv = 0;
    for (const y of er.years) {
      expect(y.excessReturn).toBeCloseTo((y.roe - 0.09) * y.openingBook, 4);
      pv += y.excessReturn / 1.09 ** y.year;
    }
    expect(er.pvExcess).toBeCloseTo(pv, 2);
    expect(er.equityValue).toBeCloseTo(er.bookValue + pv + er.terminalPresentValue, 2);
    expect(er.valuePerShare).toBeCloseTo(er.equityValue / f.years[0].shares.value, 6);
  });

  it('measures ROE on opening book and starts from the latest book', () => {
    expect(er.bookValue).toBe(f.years[0].bookEquity!.value);
    expect(er.years[0].openingBook).toBe(er.bookValue);
    const first = f.years[0].netIncomeCommon!.value / f.years[1].bookEquity!.value;
    expect(er.roe).toBeGreaterThan(0.05);
    expect(Math.abs(er.roe - first)).toBeLessThan(0.05);
  });

  it('fades ROE to the cost of equity plus the spread ceiling, never past its own starting level', () => {
    // ALL 09/12/2026: a 20% ROE ceiling against a 7.1% cost of equity held a 13pp spread
    // forever, 6.9x book and 2.8x price.
    const last = er.years[er.years.length - 1].roe;
    expect(last).toBeCloseTo(Math.min(er.roe, 0.09 + ROE_SPREAD_CEILING), 10);
    const hot = { ...f, years: f.years.map((y) => ({ ...y, netIncomeCommon: y.netIncomeCommon && { ...y.netIncomeCommon, value: y.netIncomeCommon.value * 3 } })) };
    for (const ke of [0.07, 0.09]) {
      const h = excessReturns(hot, ke, 10, 0.025)!;
      expect(h.roe).toBeGreaterThan(ke + ROE_SPREAD_CEILING);
      expect(h.years[9].roe).toBeCloseTo(ke + ROE_SPREAD_CEILING, 10);
    }
  });

  it('counts buybacks in the payout, read off the raw cashflow statement', () => {
    // GL 10/12/2026: dividends 7% of earnings, buybacks 80%; book compounded at 20% a year.
    const r = raw('RY.TO');
    const rows = [...r.statements].sort((a, b) => String(b.date).localeCompare(String(a.date))) as any[];
    const ratios: number[] = [];
    for (let i = 0; i < rows.length - 1; i++) {
      const ni = rows[i].netIncomeCommonStockholders;
      if (!(ni > 0) || !(rows[i + 1].commonStockEquity > 0)) continue;
      ratios.push(-((rows[i].cashDividendsPaid ?? 0) + (rows[i].repurchaseOfCapitalStock ?? 0)) / ni);
    }
    const s = ratios.sort((a, b) => a - b);
    const m = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
    const ry = excessReturns(normalise('RY.TO', r), 0.09, 10, 0.025)!;
    expect(ry.payout).toBeCloseTo(Math.min(m, 1), 10);
    expect(normalise('RY.TO', r).years[0].buybacks?.value).toBe(15845000000);
  });

  it('refuses where the model cannot hold: no book, a loss, or growth at the cost of equity', () => {
    expect(excessReturns(f, 0.025, 10, 0.025)).toBeNull();
    const noBook = { ...f, years: f.years.map((y) => ({ ...y, bookEquity: null })) };
    expect(excessReturns(noBook, 0.09, 10, 0.025)).toBeNull();
    const loss = { ...f, years: f.years.map((y) => ({ ...y, netIncomeCommon: y.netIncomeCommon && { ...y.netIncomeCommon, value: -1e9 } })) };
    expect(excessReturns(loss, 0.09, 10, 0.025)).toBeNull();
  });
});

describe('a bank through the full valuation', () => {
  it.each(['CBA.AX', 'RY.TO'])('%s is valued on excess returns and published, not declined', async (t) => {
    const v = await buildValuation(t, { scenario: 'base', horizonYears: 10 }, deps(t));
    expect(v.excessReturns).not.toBeNull();
    expect(v.valuePerShareQuoted).toBeCloseTo(v.excessReturns!.valuePerShare, 6);
    expect(v.flags.find((x) => x.code === 'FINANCIAL_SECTOR')?.severity).toBe('info');
    expect(declinedByModel(v.flags)).toBe(false);
  });

  it('leaves a non-financial on free cashflow', async () => {
    const v = await buildValuation('MSFT', { scenario: 'base', horizonYears: 10 }, deps('MSFT'));
    expect(v.excessReturns).toBeNull();
    expect(v.valuePerShareQuoted).toBeCloseTo(v.dcf.gordon.valuePerShare, 6);
  });
});
