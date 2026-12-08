import { describe, it, expect } from 'vitest';
import { bottomUpBeta, JAPAN_INDUSTRIES } from '@/lib/industryBetas';
import { buildWacc } from '@/lib/wacc';
import { buildValuation } from '@/lib/valuation';
import { readFileSync } from 'node:fs';

const MARKET = JAPAN_INDUSTRIES['Total Market (without financials)'].unleveredCash;

describe('bottomUpBeta', () => {
  it('relevers the cash-corrected industry beta at the company D/E', () => {
    const b = bottomUpBeta('Beverages - Wineries & Distilleries', 96.7 / 539.8, 0.305)!;
    expect(b.beta).toBeCloseTo(0.505627 * (1 + 0.695 * (96.7 / 539.8)), 5);
    expect(b.industry).toBe('Beverage (Alcoholic)');
  });

  it('uses the published levered beta for financials', () => {
    const b = bottomUpBeta('Banks - Regional', 9, 0.305)!;
    expect(b.beta).toBeCloseTo(1.316693, 5);
  });

  it('falls back to the whole market when the industry is thin or out of range', () => {
    expect(bottomUpBeta('Aerospace & Defense', 0, 0.305)!.industry).toBe('Total Market (without financials)');
    expect(bottomUpBeta('Beverages - Non-Alcoholic', 0, 0.305)!.beta).toBeCloseTo(MARKET, 5);
    expect(bottomUpBeta('Shell Companies', 0, 0.305)!.beta).toBeCloseTo(MARKET, 5);
    expect(bottomUpBeta(null, 0.5, 0.305)!.beta).toBeCloseTo(MARKET * (1 + 0.695 * 0.5), 5);
  });
});

describe('a Tokyo listing through the full valuation', () => {
  const deps = {
    fetchTicker: async () => JSON.parse(readFileSync('tests/fixtures/MSFT.json', 'utf8')),
    fetchFxRate: async () => 1,
    resolveRiskFree: async () => ({ rate: 0.0277, source: 'test', assumed: false }),
  };
  it('takes the industry beta in Tokyo and the regression beta elsewhere', async () => {
    const jp = await buildValuation('MSFT.T', { scenario: 'base', horizonYears: 10 }, deps);
    expect(jp.wacc.betaSource).toMatch(/^Software \(System & Application\)/);
    const us = await buildValuation('MSFT', { scenario: 'base', horizonYears: 10 }, deps);
    expect(us.wacc.betaSource).toBeUndefined();
  });
});

describe('buildWacc with a bottom-up beta', () => {
  it('uses it in place of the Blume-adjusted regression beta', () => {
    const w = buildWacc({
      riskFree: { rate: 0.0277, source: 'JGB', assumed: false },
      equityRiskPremium: 0.0514,
      rawBeta: 0.3,
      marketCap: 100,
      totalDebt: 0,
      interestExpense: 0,
      priorTotalDebt: 0,
      taxRate: 0.305,
      bottomUp: { beta: 0.9, industry: 'Machinery', source: 'Damodaran' },
    });
    expect(w.beta).toBeCloseTo(0.9, 9);
    expect(w.costOfEquity).toBeCloseTo(0.0277 + 0.9 * 0.0514, 9);
  });
});
