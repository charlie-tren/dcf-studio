import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { normalise } from '@/lib/normalise';
import type { RawTicker } from '@/lib/yahoo';

function fixture(ticker: string): RawTicker {
  return JSON.parse(readFileSync(`tests/fixtures/${ticker.replace('.', '_')}.json`, 'utf8'));
}

describe('normalise - identity and currency', () => {
  it('reads name, sector and both currencies', () => {
    const f = normalise('BHP.AX', fixture('BHP.AX'));
    expect(f.name).toMatch(/BHP/);
    expect(f.reportingCurrency).toBe('USD');
    expect(f.quoteCurrency).toBe('AUD');
    expect(f.flags.some((x) => x.code === 'CURRENCY_MISMATCH')).toBe(true);
  });

  it('does not flag a currency mismatch when there is none', () => {
    const f = normalise('ARB.AX', fixture('ARB.AX'));
    expect(f.reportingCurrency).toBe('AUD');
    expect(f.quoteCurrency).toBe('AUD');
    expect(f.flags.some((x) => x.code === 'CURRENCY_MISMATCH')).toBe(false);
  });

  it('treats a sub-unit quote as a mismatch against a different reporting currency', () => {
    const f = normalise('SHEL.L', fixture('SHEL.L'));
    expect(f.reportingCurrency).toBe('USD');
    expect(f.quoteCurrency).toBe('GBp');
    expect(f.flags.some((x) => x.code === 'CURRENCY_MISMATCH')).toBe(true);
  });
});

describe('normalise - fallback chains', () => {
  it('reads operatingRevenue when Yahoo omits totalRevenue (as it has since Dec 2026)', () => {
    const raw = fixture('MSFT');
    for (const row of raw.statements) delete (row as Record<string, unknown>).totalRevenue;
    const f = normalise('MSFT', raw);
    expect(f.years.length).toBeGreaterThan(0);
    expect(f.years[0].revenue.value).toBe(281724000000);
    expect(f.years[0].revenue.provenance.sourceField).toBe('operatingRevenue');
  });

  it('falls back to operating income when EBIT is absent', () => {
    const f = normalise('MSFT', fixture('MSFT'));
    expect(f.years[0].ebit.value).toBeGreaterThan(0);
    expect(f.years[0].ebit.provenance.sourceField).toBe('operatingIncome');
  });

  it('falls back to reconciledDepreciation for D&A where the primary field is missing', () => {
    // ARB has no depreciationAndAmortization in the cashflow module.
    const f = normalise('ARB.AX', fixture('ARB.AX'));
    expect(f.years[0].dAndA.value).toBeGreaterThan(0);
    expect(f.years[0].dAndA.provenance.sourceField).toBe('reconciledDepreciation');
  });

  it('derives change in NWC from the balance sheet where the cashflow field is missing', () => {
    const f = normalise('ARB.AX', fixture('ARB.AX'));
    const nwc = f.years[0].changeInNwc;
    expect(nwc.provenance.derived).toBe(true);
    expect(nwc.provenance.derivation).toBeTruthy();
    expect(f.flags.some((x) => x.code === 'MISSING_FIELD_DERIVED')).toBe(true);
  });

  it('sums the debt components when totalDebt is missing', () => {
    const raw = fixture('MSFT');
    const latest = [...raw.statements].sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
    const reported = latest.totalDebt as number;
    delete latest.totalDebt;
    const f = normalise('MSFT', raw);
    expect(f.years[0].totalDebt.value).toBe(reported);
    expect(f.years[0].totalDebt.provenance.derived).toBe(true);
    expect(f.flags.some((x) => x.code === 'DEBT_UNREPORTED')).toBe(false);
  });

  it('carries the prior year forward and flags it when no debt line exists at all', () => {
    const raw = fixture('MSFT');
    const sorted = [...raw.statements].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    for (const k of Object.keys(sorted[0])) if (/debt/i.test(k) && !/issuance|payments|repayment/i.test(k)) delete sorted[0][k];
    const f = normalise('MSFT', raw);
    expect(f.years[0].totalDebt.value).toBe(f.years[1].totalDebt.value);
    expect(f.years[0].totalDebt.value).toBeGreaterThan(0);
    expect(f.flags.some((x) => x.code === 'DEBT_UNREPORTED')).toBe(true);
  });

  it('derives EBIT for a bank that reports neither EBIT nor operating income', () => {
    const f = normalise('CBA.AX', fixture('CBA.AX'));
    expect(f.years[0].ebit.provenance.derived).toBe(true);
    expect(f.years[0].ebit.provenance.derivation).toMatch(/pretax/i);
  });

  it('does not add interest expense back for a financial, which would double-count', () => {
    // A bank's reported revenue is already net of interest expense, so adding
    // it back gave CBA a 194% EBIT margin and RBC 145%. Pretax income is the
    // only defensible proxy. Guard: the margin must stay below 100%.
    for (const t of ['CBA.AX', 'RY.TO']) {
      const f = normalise(t, fixture(t));
      const y = f.years[0];
      expect(y.ebit.value, `${t} EBIT`).toBeGreaterThan(0);
      expect(y.ebit.value / y.revenue.value, `${t} EBIT margin`).toBeLessThan(1);
      expect(y.ebit.value).toBeCloseTo(y.pretaxIncome.value, 2);
    }
  });

  it('still adds interest expense back for a non-financial missing operating income', () => {
    // The generic derivation is unchanged for industrials - only financials are
    // special-cased. Synthesised because no fixture happens to hit this path.
    const raw = fixture('ARB.AX');
    const synthetic: RawTicker = {
      ...raw,
      statements: raw.statements.map((s) => {
        const rest = { ...(s as Record<string, unknown>) };
        delete rest.operatingIncome;
        delete rest.ebit;
        return rest as typeof s;
      }),
    };
    const f = normalise('ARB.AX', synthetic);
    const y = f.years[0];
    expect(y.ebit.provenance.derived).toBe(true);
    expect(y.ebit.provenance.derivation).toMatch(/interest expense/i);
    expect(y.ebit.value).toBeGreaterThan(y.pretaxIncome.value);
  });

  it('nets off short-term investments, not just cash on hand', () => {
    // Alphabet holds USD 30.7bn cash against USD 96.1bn of short-term
    // investments; MSFT is similar. Taking cashAndCashEquivalents first
    // understated cash by the securities balance and overstated net debt by the
    // same, costing roughly USD 8 a share on GOOGL. Broadest measure wins.
    const raw = fixture('MSFT');
    const s = raw.statements[0] as Record<string, unknown>;
    const broad = s.cashCashEquivalentsAndShortTermInvestments as number;
    const narrow = s.cashAndCashEquivalents as number;
    expect(broad).toBeGreaterThan(narrow);

    const f = normalise('MSFT', raw);
    expect(f.years[0].cash.value).toBeCloseTo(broad, 2);
    expect(f.years[0].cash.provenance.sourceField).toBe(
      'cashCashEquivalentsAndShortTermInvestments'
    );
  });

  it('nets off no cash for a health insurer, whose cash and securities back claims', () => {
    // HUM 10/12/2026: 25.1bn of float counted as surplus cash, 1.77x price.
    const raw = fixture('MSFT');
    (raw.quote.summaryProfile as Record<string, unknown>).industry = 'Healthcare Plans';
    const s = raw.statements[0] as Record<string, number>;
    raw.quarterBalance = {
      date: '2099-01-01',
      totalDebt: s.totalDebt,
      cashCashEquivalentsAndShortTermInvestments: 9e10,
      cashAndCashEquivalents: 1e10,
    };
    const f = normalise('MSFT', raw);
    expect(f.years[0].cash.value).toBe(0);
    expect(f.bridge.source).toBe('quarter');
    expect(f.bridge.cash).toBe(0);
  });

  it('falls back to plain cash where no securities balance is reported', () => {
    // CBA reports no combined line, so the narrow field is correct there.
    const f = normalise('CBA.AX', fixture('CBA.AX'));
    expect(f.years[0].cash.provenance.sourceField).toBe('cashAndCashEquivalents');
    expect(f.years[0].cash.value).toBeGreaterThan(0);
  });

  it('reads trade payables off the wider payables line when accountsPayable is missing', () => {
    // FOXA 18/12/2026: no accountsPayable, so no level, and a -59% flow ratio stood in for it.
    const raw = fixture('MSFT');
    const before = normalise('MSFT', raw).years[0].tradeWorkingCapital!.value;
    for (const s of raw.statements as Record<string, unknown>[]) {
      s.payables = s.accountsPayable;
      delete s.accountsPayable;
    }
    expect(normalise('MSFT', raw).years[0].tradeWorkingCapital?.value).toBe(before);
  });

  it('normalises capex to a positive outflow', () => {
    for (const t of ['MSFT', 'BHP.AX', 'ARB.AX']) {
      const f = normalise(t, fixture(t));
      expect(f.years[0].capex.value).toBeGreaterThan(0);
    }
  });
});

describe('normalise - working capital sign convention', () => {
  it('treats an increase in NWC as positive, flipping Yahoo cashflow contribution', () => {
    // Yahoo's changeInWorkingCapital is a cashflow contribution: negative when
    // working capital grows. The canonical convention is the opposite, so the
    // normaliser must flip it. MSFT and BHP both have the raw field present.
    for (const t of ['MSFT', 'BHP.AX']) {
      const raw = fixture(t);
      const rawValue = raw.statements[0].changeInWorkingCapital as number;
      expect(typeof rawValue).toBe('number');
      const f = normalise(t, raw);
      expect(f.years[0].changeInNwc.value).toBeCloseTo(-rawValue, 2);
    }
  });

  it('agrees in sign with the balance-sheet derivation for a growing company', () => {
    // MSFT grew revenue in the latest year and consumed working capital, so
    // both paths must agree that the canonical value is a positive outflow.
    const f = normalise('MSFT', fixture('MSFT'));
    expect(f.years[0].changeInNwc.value).toBeGreaterThan(0);
  });
});

describe('normalise - sector and quality flags', () => {
  it('flags financials, which have no meaningful EBIT', () => {
    for (const t of ['CBA.AX', 'RY.TO']) {
      const f = normalise(t, fixture(t));
      expect(f.flags.some((x) => x.code === 'FINANCIAL_SECTOR')).toBe(true);
      expect(f.flags.find((x) => x.code === 'FINANCIAL_SECTOR')?.severity).toBe('error');
    }
  });

  it('does not flag a non-financial as a financial', () => {
    const f = normalise('MSFT', fixture('MSFT'));
    expect(f.flags.some((x) => x.code === 'FINANCIAL_SECTOR')).toBe(false);
  });

  it('passes through the raw beta without clamping it here', () => {
    const f = normalise('SHEL.L', fixture('SHEL.L'));
    expect(f.rawBeta).toBeLessThan(0);
  });

  it('converts analyst revenue quoted in the trading currency to the reporting currency', () => {
    // Perseus, 09/12/2026: USD accounts, AUD estimates, so year one read +84% and hit the cap.
    const raw = fixture('BHP.AX');
    const fx = 1.52;
    for (const t of raw.quote.earningsTrend!.trend as any[]) {
      const r = t.revenueEstimate;
      if (!r) continue;
      r.avg *= fx;
      r.yearAgoRevenue *= fx;
      r.revenueCurrency = 'AUD';
    }
    const f = normalise('BHP.AX', raw);
    const [y1, y2] = f.analystRevenue;
    expect(y1.revenue / 51262000000 - 1).toBeCloseTo(0.1302, 3);
    expect(y2.revenue / y1.revenue - 1).toBeCloseTo(-0.0198, 3);
  });

  it('keeps the analysts growth rates where their year-ago revenue is on another basis', () => {
    // CNC 10/12/2026: year-ago consensus revenue 12% above the reported figure for the same year.
    const raw = fixture('BHP.AX');
    for (const t of raw.quote.earningsTrend!.trend as any[]) {
      if (!t.revenueEstimate) continue;
      t.revenueEstimate.avg *= 1.12;
      t.revenueEstimate.yearAgoRevenue *= 1.12;
    }
    const [y1, y2] = normalise('BHP.AX', raw).analystRevenue;
    expect(y1.revenue).toBeCloseTo(57934222870, -3);
    expect(y2.revenue).toBeCloseTo(56789612380, -3);
  });

  it('puts statements in the units of the trailing figures when revenue, earnings and debt all disagree alike', () => {
    // EBOS 18/12/2026: every FY26 amount 1.2165x the reported A$ figure; consensus is on the reported one.
    const raw = fixture('MSFT');
    const a = raw.statements.find((s) => s.date === '2025-06-30') as Record<string, number>;
    const truth = { revenue: a.totalRevenue, debt: a.totalDebt, cash: a.cashCashEquivalentsAndShortTermInvestments };
    const shares = normalise('MSFT', raw).bridge.shares;
    Object.assign(raw.quote.financialData!, { totalRevenue: a.totalRevenue, totalDebt: a.totalDebt });
    Object.assign(raw.quote.defaultKeyStatistics!, { mostRecentQuarter: '2025-06-30T00:00:00.000Z', netIncomeToCommon: a.netIncomeCommonStockholders ?? a.netIncome });
    for (const s of raw.statements as Record<string, unknown>[])
      for (const [k, v] of Object.entries(s)) if (typeof v === 'number' && !/Shares|shareIssued|EPS|Rate/.test(k)) s[k] = v * 1.2165;
    const f = normalise('MSFT', raw);
    expect(f.years[0].revenue.value).toBeCloseTo(truth.revenue, -3);
    expect(f.bridge.totalDebt).toBeCloseTo(truth.debt, -3);
    expect(f.bridge.cash).toBeCloseTo(truth.cash, -3);
    expect(f.bridge.shares).toBe(shares);
    expect(f.flags.some((x) => x.code === 'STATEMENT_UNITS')).toBe(true);
  });

  it('leaves statements alone when the trailing year is not the annual one', () => {
    const raw = fixture('MSFT');
    const a = raw.statements.find((s) => s.date === '2025-06-30') as Record<string, number>;
    Object.assign(raw.quote.financialData!, { totalRevenue: a.totalRevenue * 1.1, totalDebt: a.totalDebt * 1.1 });
    Object.assign(raw.quote.defaultKeyStatistics!, { mostRecentQuarter: '2025-09-30T00:00:00.000Z', netIncomeToCommon: a.netIncome * 1.1 });
    expect(normalise('MSFT', raw).years[0].revenue.value).toBe(a.totalRevenue);
  });

  it('leaves estimates alone when the year-ago figure is a year the accounts do not have yet', () => {
    // ADI: estimates for FY27, accounts to FY25; the 38% gap is a year of growth, not a basis.
    const raw = fixture('MSFT');
    const before = (raw.quote.earningsTrend!.trend as any[]).find((t) => t.period === '0y').revenueEstimate.avg;
    expect(normalise('MSFT', raw).analystRevenue[0].revenue).toBe(before);
  });

  it('records analyst revenue estimates', () => {
    const f = normalise('MSFT', fixture('MSFT'));
    expect(f.analystRevenue.length).toBeGreaterThan(0);
    expect(f.analystRevenue[0].revenue).toBeGreaterThan(0);
    expect(f.analystRevenue[0].analysts).toBeGreaterThan(0);
  });

  it('orders years newest first with usable revenue in every one', () => {
    const f = normalise('MSFT', fixture('MSFT'));
    expect(f.years.length).toBeGreaterThanOrEqual(4);
    expect(f.years[0].periodEnd > f.years[1].periodEnd).toBe(true);
    expect(f.years.every((y) => y.revenue.value > 0)).toBe(true);
  });

  it('reads price, market cap and share count for every fixture', () => {
    for (const t of ['MSFT', 'BHP.AX', 'ARB.AX', 'CBA.AX', 'SGP.AX', 'MSB.AX', 'SHEL.L', 'RY.TO']) {
      const f = normalise(t, fixture(t));
      expect(f.price, `${t} price`).toBeGreaterThan(0);
      expect(f.marketCap, `${t} market cap`).toBeGreaterThan(0);
      expect(f.years[0].shares.value, `${t} shares`).toBeGreaterThan(0);
    }
  });
});

describe('normalise - non-ordinary lines', () => {
  it('flags a security with no market capitalisation as not ordinary equity', () => {
    // CBAPJ.AX is a CBA hybrid note. Yahoo types it EQUITY like the ordinary
    // line, so quoteType cannot separate them - but a listed ordinary share
    // always has a market cap and a hybrid has none. Left unflagged it was
    // handed CBA's entire A$28.7bn of group revenue and divided by the hybrid's
    // own share count, producing A$79.12 for a A$100 face-value instrument.
    const raw = fixture('CBA.AX');
    const hybrid: RawTicker = {
      ...raw,
      quote: { ...raw.quote, price: { ...raw.quote.price, marketCap: undefined } },
    };
    const f = normalise('CBAPJ.AX', hybrid);
    const flag = f.flags.find((x) => x.code === 'NOT_ORDINARY_EQUITY');
    expect(flag).toBeDefined();
    expect(flag?.severity).toBe('error');
    expect(flag?.message).toMatch(/hybrid|preference|note/i);
  });

  it('counts shares in the units the line trades in when they are depositary units', () => {
    // RMD.AX trades in CDIs, ten to a NYSE share: Yahoo's share count is 1.41bn
    // CDIs against 141m shares in the accounts, which put the value at 8x the price.
    const raw = fixture('MSFT');
    const shares = normalise('MSFT', raw).bridge.shares;
    const stats = (raw.quote.defaultKeyStatistics ?? {}) as Record<string, unknown>;
    const cdi: RawTicker = {
      ...raw,
      quote: { ...raw.quote, defaultKeyStatistics: { ...stats, sharesOutstanding: shares * 10 * 1.004 } },
    };
    const f = normalise('MSFT.AX', cdi);
    expect(f.bridge.shares).toBeCloseTo(shares * 10, 0);
    expect(f.flags.find((x) => x.code === 'DEPOSITARY_UNITS')?.message).toMatch(/10/);
    for (const t of ['MSFT', 'CBA.AX', 'BHP.AX', 'SHEL.L']) {
      expect(normalise(t, fixture(t)).flags.some((x) => x.code === 'DEPOSITARY_UNITS'), t).toBe(false);
    }
  });

  it('counts shares issued since the balance sheet when the quoted count and market cap both carry them', () => {
    // KMB 18/12/2026: 281m shares issued for Kenvue after the 30/09 balance sheet.
    const raw = fixture('MSFT');
    const before = normalise('MSFT', raw).bridge.shares;
    const now = before * 1.845;
    raw.quote.defaultKeyStatistics!.sharesOutstanding = now;
    raw.quote.price!.marketCap = now * (raw.quote.price!.regularMarketPrice as number);
    const f = normalise('MSFT', raw);
    expect(f.bridge.shares).toBe(now);
    expect(f.flags.some((x) => x.code === 'SHARES_SINCE_BALANCE')).toBe(true);
  });

  it('does not flag an ordinary line that reports a market cap', () => {
    for (const t of ['MSFT', 'CBA.AX', 'BHP.AX', 'SHEL.L']) {
      const f = normalise(t, fixture(t));
      expect(f.marketCap, `${t} market cap`).toBeGreaterThan(0);
      expect(f.flags.some((x) => x.code === 'NOT_ORDINARY_EQUITY'), `${t}`).toBe(false);
    }
  });
});

describe('normalise - depreciation of productive assets, split out from D&A', () => {
  // The capex floor exists to catch a business that depreciates more than it
  // invests. That premise holds for PP&E and fails for amortisation of acquired
  // intangibles, which is purchase accounting running off an asset already
  // bought - nothing has to be spent to replace it. So the floor needs the
  // depreciation half on its own, and this is where it comes from.
  it('reads the reported depreciation line where there is one', () => {
    const f = normalise('AMD', fixture('AMD'));
    const y = f.years[0];
    expect(y.dAndA.value).toBeGreaterThan(2.5e9);
    expect(y.depreciation?.value).toBeGreaterThan(0);
    // AMD's D&A is roughly four times its depreciation. That gap is Xilinx.
    expect(y.depreciation!.value).toBeLessThan(y.dAndA.value / 3);
    expect(y.depreciation!.provenance.sourceField).toBe('depreciation');
  });

  it('leaves depreciation equal to D&A for a company with no acquired intangibles', () => {
    // Microsoft reports the same number in both fields. The split must be a
    // no-op here, or this change would move a valuation it has no business
    // moving.
    const f = normalise('MSFT', fixture('MSFT'));
    const y = f.years[0];
    expect(y.depreciation?.value).toBeCloseTo(y.dAndA.value, 0);
  });

  it('derives depreciation as D&A less intangible amortisation where the line is missing', () => {
    // BHP's oldest recorded year reports depreciationAndAmortization but no
    // depreciation line, and the years around it do report one - so the derived
    // branch has to produce something consistent with its neighbours rather
    // than a hole.
    const f = normalise('BHP.AX', fixture('BHP.AX'));
    const withValue = f.years.filter((y) => y.depreciation !== null);
    expect(withValue.length).toBeGreaterThan(0);
    for (const y of withValue) expect(y.depreciation!.value).toBeLessThanOrEqual(y.dAndA.value);
  });

  it('treats fast amortisation with no goodwill as operating, like depreciation', () => {
    // NFLX 10/12/2026: 16.4bn of content amortisation a year on 32.8bn of intangibles, no goodwill.
    const raw = fixture('AMD');
    const s = raw.statements[0] as Record<string, unknown>;
    delete s.goodwill;
    s.otherIntangibleAssets = (s.amortizationOfIntangibles as number) * 2;
    const y = normalise('AMD', raw).years[0];
    expect(y.depreciation?.value).toBe(y.dAndA.value);
  });

  it('keeps the split for an acquirer, whatever the amortisation rate', () => {
    const raw = fixture('AMD');
    const s = raw.statements[0] as Record<string, unknown>;
    s.otherIntangibleAssets = (s.amortizationOfIntangibles as number) * 2;
    const y = normalise('AMD', raw).years[0];
    expect(y.depreciation!.value).toBeLessThan(y.dAndA.value / 3);
  });

  it('reports null rather than guessing when neither the line nor the split exists', () => {
    // Mesoblast reports depreciationAndAmortization and nothing else. Inventing
    // a depreciation figure here would put a number the accounts do not contain
    // underneath a capex decision.
    const f = normalise('MSB.AX', fixture('MSB.AX'));
    expect(f.years[0].depreciation).toBeNull();
  });

  it('never returns a negative depreciation from the derived branch', () => {
    for (const t of ['MSFT', 'BHP.AX', 'ARB.AX', 'CBA.AX', 'SGP.AX', 'MSB.AX', 'SHEL.L', 'RY.TO', 'AMD']) {
      const f = normalise(t, fixture(t));
      for (const y of f.years) {
        if (y.depreciation) expect(y.depreciation.value).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

describe('the price carries its date', () => {
  // Printed in the model strip beside the accounts' year end, so a reader can see
  // the two inputs are of different ages.
  it('reads the trading day off the quote', () => {
    const raw = JSON.parse(readFileSync('tests/fixtures/MSFT.json', 'utf8'));
    expect(normalise('MSFT', raw).priceAsOf).toBe('2026-07-29');
  });
});
