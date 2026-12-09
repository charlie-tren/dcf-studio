import { describe, it, expect } from 'vitest';
import { parseMofJgb, parseRbaF2, parseRbaF2Dated, resolveRiskFree, RBA_TEN_YEAR_SERIES_ID } from '@/lib/riskfree';
import { isoDay } from '@/lib/format';

/**
 * Shaped exactly like the real F2 CSV, verified against a live download on
 * 30/07/2026. The 10-year is the FIFTH column, not the second - reading
 * cells[1] would silently return the 2-YEAR yield, a ~43bp error in every
 * ASX discount rate. The parser must select by series ID.
 */
const F2_SAMPLE = `F2 CAPITAL MARKET YIELDS - GOVERNMENT BONDS
Title,Australian Government 2 year bond,Australian Government 3 year bond,Australian Government 5 year bond,Australian Government 10 year bond,Australian Government Indexed Bond
Frequency,Daily,Daily,Daily,Daily,Daily
Units,Per cent per annum,Per cent per annum,Per cent per annum,Per cent per annum,Per cent per annum
Source,RBA,RBA,RBA,RBA,RBA
Series ID,FCMYGBAG2D,FCMYGBAG3D,FCMYGBAG5D,FCMYGBAG10D,FCMYGBAGID
20-Jul-2026,4.566,4.558,4.616,4.974,2.624
21-Jul-2026,4.539,4.530,4.588,4.955,2.616
22-Jul-2026,4.561,4.554,4.615,4.989,2.637
`;

describe('parseRbaF2', () => {
  it('reads the 10-year column by series ID, not by position', () => {
    // 4.989 is the 10-year. 4.561 is the 2-year on the same row.
    expect(parseRbaF2(F2_SAMPLE)).toBeCloseTo(0.04989, 10);
  });

  it('exposes the series ID it looks for', () => {
    expect(RBA_TEN_YEAR_SERIES_ID).toBe('FCMYGBAG10D');
  });

  it('skips trailing blank observations and takes the latest real one', () => {
    const withBlanks = F2_SAMPLE + '23-Jul-2026,,,,\n24-Jul-2026,,,,\n';
    expect(parseRbaF2(withBlanks)).toBeCloseTo(0.04989, 10);
  });

  it('returns null when the series ID is absent', () => {
    const renamed = F2_SAMPLE.replace('FCMYGBAG10D', 'SOMETHINGELSE');
    expect(parseRbaF2(renamed)).toBeNull();
  });

  it('returns null when there are no numeric observations', () => {
    const headerOnly = F2_SAMPLE.split('\n').slice(0, 6).join('\n');
    expect(parseRbaF2(headerOnly)).toBeNull();
  });

  it('tolerates a BOM and quoted cells', () => {
    const messy = '﻿' + F2_SAMPLE.replace('20-Jul-2026,4.566', '"20-Jul-2026","4.566"');
    expect(parseRbaF2(messy)).toBeCloseTo(0.04989, 10);
  });
});

describe('resolveRiskFree', () => {
  const deps = (us: number | null, au: number | null) => ({
    fetchUsTenYear: async () => us,
    fetchRbaTenYear: async () => au,
  });

  it('marks a tier-2 market rate as assumed and uses the market default', async () => {
    const r = await resolveRiskFree('SAP.DE', deps(0.045, 0.042));
    expect(r.assumed).toBe(true);
    expect(r.source).toMatch(/assumption/i);
    expect(r.rate).toBeCloseTo(0.026, 10);
  });

  it('sources USD from the US 10-year', async () => {
    const r = await resolveRiskFree('MSFT', deps(0.0462, 0.042));
    expect(r.assumed).toBe(false);
    expect(r.rate).toBeCloseTo(0.0462, 10);
    expect(r.source).toMatch(/TNX/);
  });

  it('sources AUD from the RBA', async () => {
    const r = await resolveRiskFree('BHP.AX', deps(0.0462, 0.0415));
    expect(r.assumed).toBe(false);
    expect(r.rate).toBeCloseTo(0.0415, 10);
    expect(r.source).toMatch(/RBA/);
  });

  it('falls back to the market default and says so when the live fetch fails', async () => {
    const r = await resolveRiskFree('BHP.AX', deps(null, null));
    expect(r.assumed).toBe(true);
    expect(r.rate).toBeCloseTo(0.042, 10);
    // It read "no free live source available for this market" for the US and Australia (10/12/2026).
    expect(r.source).toMatch(/could not be fetched/);
  });

  it('rejects an implausible live rate rather than trusting it', async () => {
    // A parser reading the wrong column or a units slip (4.9 vs 0.049) must not
    // silently become a 490% discount rate.
    const r = await resolveRiskFree('BHP.AX', deps(null, 4.989));
    expect(r.assumed).toBe(true);
    expect(r.rate).toBeCloseTo(0.042, 10);
  });
});

describe('the rate is dated', () => {
  /**
   * An external review on 03/10/2026 read the page's 5.28% "US 10-year" as the
   * 30-year, off an undated quote of its own. It was the 10-year exactly - the
   * 30-year was 5.63% - but nothing on the page said what day the rate was from,
   * so there was no way to check. The date now travels with the source label.
   */
  it('takes the date of the RBA row the rate came from, as ISO', () => {
    expect(parseRbaF2Dated(F2_SAMPLE)).toEqual({ rate: expect.closeTo(0.04989, 10), asOf: '2026-07-22' });
  });

  it('prints the date in the source when the fetcher knows it', async () => {
    const us = await resolveRiskFree('MSFT', {
      fetchUsTenYear: async () => ({ rate: 0.05277, asOf: '2026-10-02' }),
      fetchRbaTenYear: async () => null,
    });
    expect(us.source).toBe('US 10-year Treasury (^TNX), 2026-10-02');
    const au = await resolveRiskFree('BHP.AX', {
      fetchUsTenYear: async () => null,
      fetchRbaTenYear: async () => ({ rate: 0.0415, asOf: '2026-10-03' }),
    });
    expect(au.source).toBe('Australian Government 10-year (RBA F2), 2026-10-03');
  });

  it('still accepts a bare rate, and says nothing about a date it was not given', async () => {
    const r = await resolveRiskFree('MSFT', { fetchUsTenYear: async () => 0.0462, fetchRbaTenYear: async () => null });
    expect(r.source).toBe('US 10-year Treasury (^TNX)');
  });

  it('reads a Yahoo timestamp in any of the shapes it arrives in', () => {
    expect(isoDay('2026-07-29T20:00:01.000Z')).toBe('2026-07-29');
    expect(isoDay(new Date('2026-10-02T20:00:00Z'))).toBe('2026-10-02');
    expect(isoDay(1790971200)).toBe('2026-10-02');        // epoch seconds
    expect(isoDay(undefined)).toBeNull();
    expect(isoDay('not a date')).toBeNull();
  });
});

/**
 * Shaped like the Ministry of Finance's current-month JGB CSV, verified live on
 * 09/12/2026: a title row, a tenor header, one row a day, then a blank row and a
 * note. The 10-year is selected by its header, not its position (the 1-year is first).
 */
const MOF_SAMPLE = `Interest Rate (December 2026),,,,,,,,,,,,,,,(Unit : %)
Date,1Y,2Y,3Y,4Y,5Y,6Y,7Y,8Y,9Y,10Y,15Y,20Y,25Y,30Y,40Y
2026/12/1,1.678,1.81,1.871,2.012,2.117,2.2,2.311,2.446,2.581,2.724,3.3,3.625,3.935,3.937,4.035
2026/12/7,1.704,1.858,1.92,2.059,2.167,2.248,2.359,2.498,2.636,2.771,3.357,3.701,4.016,4.019,4.09
,,,,,,,,,,,,,,,
"If you cannot download the latest csv data, please clear the browser's cache and download again.",,,,,,,,,,,,,,,
`;

describe('parseMofJgb', () => {
  it('reads the newest 10-year by its header, with the date as ISO', () => {
    expect(parseMofJgb(MOF_SAMPLE)).toEqual({ rate: 0.02771, asOf: '2026-12-07' });
  });

  it('returns null early in a month, before the first row is published', () => {
    const headerOnly = MOF_SAMPLE.split('\n').slice(0, 2).join('\n');
    expect(parseMofJgb(headerOnly)).toBeNull();
  });
});

describe('resolveRiskFree - Tokyo', () => {
  it('sources JPY from the 10-year JGB', async () => {
    const r = await resolveRiskFree('7203.T', {
      fetchUsTenYear: async () => 0.0462,
      fetchRbaTenYear: async () => 0.0415,
      fetchMofTenYear: async () => ({ rate: 0.02771, asOf: '2026-12-07' }),
    });
    expect(r.rate).toBeCloseTo(0.02771, 10);
    expect(r.assumed).toBe(false);
    expect(r.source).toMatch(/JGB.*2026-12-07/);
  });

  it('falls back to the documented assumption when the MoF fetch fails', async () => {
    const r = await resolveRiskFree('7203.T', {
      fetchUsTenYear: async () => 0.0462,
      fetchRbaTenYear: async () => 0.0415,
      fetchMofTenYear: async () => null,
    });
    expect(r.assumed).toBe(true);
  });
});
