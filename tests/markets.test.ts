import { describe, it, expect } from 'vitest';
import { marketFor, QUOTE_SUBUNIT_DIVISOR } from '@/lib/markets';

describe('marketFor', () => {
  it('resolves an ASX ticker to a tier-1 AUD market', () => {
    const m = marketFor('BHP.AX');
    expect(m.currency).toBe('AUD');
    expect(m.tier).toBe(1);
    expect(m.riskFreeSource).toBe('rba');
    expect(m.statutoryTaxRate).toBeCloseTo(0.30, 5);
  });

  it('resolves a bare ticker to the US market', () => {
    const m = marketFor('MSFT');
    expect(m.currency).toBe('USD');
    expect(m.tier).toBe(1);
    expect(m.riskFreeSource).toBe('yahoo-tnx');
  });

  // Tripod (3044.TW) fell to the unknown market's 4.2% + 6.5% and read 14.3% WACC (24/12/2026).
  it.each([
    ['3044.TW', 'TWD', 0.0191, 0.0501, 0.2],
    ['8272.TWO', 'TWD', 0.0191, 0.0501, 0.2],
    ['ARH.WA', 'PLN', 0.0607, 0.0533, 0.19],
  ])('resolves %s to its own market', (ticker, currency, rf, erp, tax) => {
    const m = marketFor(ticker);
    expect(m.currency).toBe(currency);
    expect(m.defaultRiskFreeRate).toBeCloseTo(rf, 5);
    expect(m.equityRiskPremium).toBeCloseTo(erp, 5);
    expect(m.statutoryTaxRate).toBeCloseTo(tax, 5);
  });

  it('resolves an unknown suffix to a tier-2 market with an assumed risk-free rate', () => {
    const m = marketFor('XYZ.ZZ');
    expect(m.tier).toBe(2);
    expect(m.riskFreeSource).toBe('default');
  });

  it('knows GBp is quoted in pence, not pounds', () => {
    expect(QUOTE_SUBUNIT_DIVISOR.GBp).toBe(100);
    expect(QUOTE_SUBUNIT_DIVISOR.ZAc).toBe(100);
    expect(QUOTE_SUBUNIT_DIVISOR.USD).toBeUndefined();
  });
});
