import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { normalise } from '@/lib/normalise';
import { buildValuation } from '@/lib/valuation';
import type { RawTicker } from '@/lib/yahoo';

// The fixture's summary date (31/03/2026) is nine months past its newest balance sheet; these cases are
// about the statements, so it goes. The summary path has its own case below.
const raw = (): RawTicker => {
  const r: RawTicker = JSON.parse(readFileSync('tests/fixtures/MSFT.json', 'utf8'));
  delete r.quote.defaultKeyStatistics!.mostRecentQuarter;
  return r;
};
const deps = (r: RawTicker) => ({
  fetchTicker: async () => r,
  fetchFxRate: async () => 1,
  resolveRiskFree: async () => ({ rate: 0.042, source: 'test', assumed: false }),
});

// A quarter after MSFT's FY6/2025 annual: shares up 10%, cash up 50bn, outside holders 5bn.
function withQuarter(): RawTicker {
  const r = raw();
  const a = r.statements[0] as Record<string, number>;
  r.quarterBalance = {
    date: '2025-09-30',
    totalDebt: a.totalDebt,
    cashCashEquivalentsAndShortTermInvestments: a.cashCashEquivalentsAndShortTermInvestments + 50e9,
    minorityInterest: 5e9,
    ordinarySharesNumber: a.ordinarySharesNumber * 1.1,
  };
  return r;
}

describe('equity bridge', () => {
  it('uses the annual balance sheet when there is no newer quarter', () => {
    const f = normalise('MSFT', raw());
    const y = f.years[0];
    expect(f.bridge.source).toBe('annual');
    expect(f.bridge.netClaims).toBe(y.totalDebt.value - y.cash.value);
    expect(f.bridge.shares).toBe(y.shares.value);
  });

  it('takes debt, cash, minority interests and the share change from a newer quarter, and says so', () => {
    const f = normalise('MSFT', withQuarter());
    const y = f.years[0];
    expect(f.bridge.source).toBe('quarter');
    expect(f.bridge.netClaims).toBeCloseTo(y.totalDebt.value - (y.cash.value + 50e9) + 5e9, 0);
    expect(f.bridge.shares).toBeCloseTo(y.shares.value * 1.1, 0);
    expect(f.flags.some((x) => x.code === 'QUARTER_BALANCE')).toBe(true);
  });

  it('takes debt and cash from the summary when it is a half-year or more past any balance sheet given', () => {
    // Eagers 18/12/2026: statements to December 2025, summary at June 2026 after the CanadaOne deal.
    const r: RawTicker = JSON.parse(readFileSync('tests/fixtures/MSFT.json', 'utf8'));
    Object.assign(r.quote.financialData!, { totalDebt: 90e9, totalCash: 70e9 });
    const f = normalise('MSFT', r);
    expect(f.bridge.source).toBe('summary');
    expect(f.bridge.asOf).toBe('2026-03-31');
    expect(f.bridge.netClaims).toBeCloseTo(20e9, 0);
  });

  it('keeps the statements when the summary is only a quarter newer', () => {
    const r: RawTicker = JSON.parse(readFileSync('tests/fixtures/MSFT.json', 'utf8'));
    r.quote.defaultKeyStatistics!.mostRecentQuarter = '2025-09-30T00:00:00.000Z';
    expect(normalise('MSFT', r).bridge.source).toBe('annual');
  });

  it('ignores a quarter older than the annual report', () => {
    const r = withQuarter();
    r.quarterBalance!.date = '2025-03-31';
    expect(normalise('MSFT', r).bridge.source).toBe('annual');
  });

  it('deducts minority interests and claims after the balance sheet from equity value', async () => {
    const r = withQuarter();
    const req = { scenario: 'base' as const, horizonYears: 5 as const };
    const base = await buildValuation('MSFT', req, deps(r));
    const after = await buildValuation('MSFT', { ...req, claimsAfterBalance: 20e9 }, deps(r));
    const ev = base.dcf.gordon.enterpriseValue;
    expect(base.dcf.gordon.equityValue).toBeCloseTo(ev - base.fundamentals.bridge.netClaims, 0);
    expect(after.dcf.gordon.equityValue).toBeCloseTo(base.dcf.gordon.equityValue - 20e9, 0);
  });
});

describe('minority interests', () => {
  it('measures the minorities share of earnings over the reported years', () => {
    // BHP: Escondida and the other partly-owned assets; 7.4bn of 68.1bn over four years.
    const r: RawTicker = JSON.parse(readFileSync('tests/fixtures/BHP_AX.json', 'utf8'));
    const rows = r.statements as Record<string, number>[];
    const minority = rows.reduce((s, x) => s - (x.minorityInterests ?? 0), 0);
    const parent = rows.reduce((s, x) => s + (x.minorityInterests !== undefined ? x.netIncome : 0), 0);
    const f = normalise('BHP.AX', r);
    expect(f.bridge.minorityEarningsShare).toBeCloseTo(minority / (minority + parent), 10);
    expect(normalise('MSFT', raw()).bridge.minorityEarningsShare).toBe(0);
  });

  it('claims nothing once the minority has gone from the balance sheet', () => {
    // SMR.AX: a minority in its oldest year only, bought out since; it read 8% of earnings.
    const r: RawTicker = JSON.parse(readFileSync('tests/fixtures/BHP_AX.json', 'utf8'));
    delete (r.statements[0] as Record<string, unknown>).minorityInterest;
    delete r.quarterBalance;
    expect(normalise('BHP.AX', r).bridge.minorityEarningsShare).toBe(0);
  });

  it('values them at that share of equity value when it beats book', async () => {
    const r: RawTicker = JSON.parse(readFileSync('tests/fixtures/BHP_AX.json', 'utf8'));
    const v = await buildValuation('BHP.AX', { scenario: 'base', horizonYears: 10 }, deps(r));
    const b = v.fundamentals.bridge;
    const beforeMinorities = v.dcf.gordon.enterpriseValue - b.netClaims + b.minorityInterest;
    expect(b.minorityEarningsShare * beforeMinorities).toBeGreaterThan(b.minorityInterest);
    expect(v.dcf.gordon.equityValue).toBeCloseTo(beforeMinorities * (1 - b.minorityEarningsShare), 0);
  });
});
