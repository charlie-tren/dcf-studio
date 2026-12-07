import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { normalise } from '@/lib/normalise';
import { buildValuation } from '@/lib/valuation';
import type { RawTicker } from '@/lib/yahoo';

const raw = (): RawTicker => JSON.parse(readFileSync('tests/fixtures/MSFT.json', 'utf8'));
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
