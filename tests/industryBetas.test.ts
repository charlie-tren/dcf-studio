import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { betaRegion, bottomUpBeta } from '@/lib/industryBetas';
import { INDUSTRY_BETAS } from '@/lib/industryBetaData';
import { buildWacc } from '@/lib/wacc';
import { buildValuation } from '@/lib/valuation';

const JP = INDUSTRY_BETAS.Japan;
const MARKET = 'Total Market (without financials)';

describe('bottomUpBeta', () => {
  it('relevers the cash-corrected industry beta at the company D/E', () => {
    const b = bottomUpBeta('Japan', 'Beverages - Wineries & Distilleries', 96.7 / 539.8, 0.305);
    expect(b.beta).toBeCloseTo(JP['Beverage (Alcoholic)'].unleveredCash * (1 + 0.695 * (96.7 / 539.8)), 9);
    expect(b.industry).toBe('Beverage (Alcoholic)');
    expect(b.source).toMatch(/Japan/);
  });

  it('uses the published levered beta for financials', () => {
    expect(bottomUpBeta('Japan', 'Banks - Regional', 9, 0.305).beta).toBeCloseTo(JP['Banks (Regional)'].levered, 9);
  });

  it("floors a financial's beta at its own regression beta", () => {
    // Huntington, 09/12/2026: US regional banks at 0.40 gave a 6.7% cost of equity; its own beta is 0.99.
    const US = INDUSTRY_BETAS.US;
    const hban = bottomUpBeta('US', 'Banks - Regional', 1, 0.21, 0.986);
    expect(hban.beta).toBeCloseTo(0.986, 9);
    expect(hban.source).toMatch(/^Own regression beta/);
    expect(bottomUpBeta('US', 'Insurance - Property & Casualty', 0.1, 0.21, 0.113).beta).toBeCloseTo(
      US['Insurance (Prop/Cas.)'].levered,
      9
    );
    expect(bottomUpBeta('US', 'Banks - Regional', 1, 0.21, 7).beta).toBe(3);
    expect(bottomUpBeta('US', 'Software - Application', 0, 0.21, 2.5).beta).toBeCloseTo(
      bottomUpBeta('US', 'Software - Application', 0, 0.21).beta,
      9
    );
  });

  it('takes the global row when the regional one is thin or out of range', () => {
    const aero = bottomUpBeta('Japan', 'Aerospace & Defense', 0, 0.305);
    expect(aero.beta).toBeCloseTo(INDUSTRY_BETAS.Global['Aerospace/Defense'].unleveredCash, 9);
    expect(aero.source).toMatch(/global/i);
    const soft = bottomUpBeta('Japan', 'Beverages - Non-Alcoholic', 0, 0.305);
    expect(soft.beta).toBeCloseTo(INDUSTRY_BETAS.Global['Beverage (Soft)'].unleveredCash, 9);
  });

  it('falls back to the regional market when the industry is unknown', () => {
    expect(bottomUpBeta('Japan', 'Shell Companies', 0, 0.305).beta).toBeCloseTo(JP[MARKET].unleveredCash, 9);
    expect(bottomUpBeta('US', null, 0.5, 0.21).beta).toBeCloseTo(INDUSTRY_BETAS.US[MARKET].unleveredCash * (1 + 0.79 * 0.5), 9);
  });

  it('maps each listing to its region', () => {
    expect(betaRegion('')).toBe('US');
    expect(betaRegion('T')).toBe('Japan');
    expect(betaRegion('AX')).toBe('Rest');
    expect(betaRegion('L')).toBe('Europe');
    expect(betaRegion('HK')).toBe('Emerging');
    expect(betaRegion('XX')).toBe('Global');
  });
});

describe('a listing through the full valuation', () => {
  const deps = {
    fetchTicker: async () => JSON.parse(readFileSync('tests/fixtures/MSFT.json', 'utf8')),
    fetchFxRate: async () => 1,
    resolveRiskFree: async () => ({ rate: 0.0277, source: 'test', assumed: false }),
  };
  it('takes its region\'s industry beta', async () => {
    const jp = await buildValuation('MSFT.T', { scenario: 'base', horizonYears: 10 }, deps);
    expect(jp.wacc.betaSource).toMatch(/^Software \(System & Application\).*Japan/);
    const us = await buildValuation('MSFT', { scenario: 'base', horizonYears: 10 }, deps);
    expect(us.wacc.betaSource).toMatch(/^Software \(System & Application\).*US/);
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
