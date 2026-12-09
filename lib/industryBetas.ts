/**
 * Bottom-up betas: Damodaran's industry beta for the listing's region, relevered at
 * the company's own debt. Yahoo regresses every stock on the S&P 500 over two years,
 * which put Takara Holdings at 0.31, MediPal at -0.02 and Cigna at 0.28, and sorted
 * the published ranking by how quiet a stock had been.
 */
import { INDUSTRY_BETAS, YAHOO_TO_DAMODARAN, type BetaRegion, type IndustryRow } from './industryBetaData';

const REGION_BY_SUFFIX: Record<string, BetaRegion> = {
  '': 'US',
  T: 'Japan',
  AX: 'Rest',
  NZ: 'Rest',
  TO: 'Rest',
  L: 'Europe',
  DE: 'Europe',
  PA: 'Europe',
  SW: 'Europe',
  HK: 'Emerging',
  NS: 'Emerging',
  KS: 'Emerging',
};
const REGION_LABEL: Record<BetaRegion, string> = {
  US: 'US',
  Europe: 'Europe',
  Japan: 'Japan',
  Rest: 'Australia, NZ and Canada',
  Emerging: 'emerging markets',
  Global: 'global',
};

const MARKET = 'Total Market (without financials)';
// Banks' and insurers' cash-corrected unlevered betas are meaningless (deposits are
// not debt), so financials take the industry's levered beta as published, floored at
// the company's own regression beta. Damodaran's 0.40 for US regional banks gave a
// 6.7% cost of equity against own betas near 1.0 (09/12/2026).
const FINANCIALS = new Set([
  'Bank (Money Center)', 'Banks (Regional)', 'Brokerage & Investment Banking',
  'Financial Svcs. (Non-bank & Insurance)', 'Insurance (General)', 'Insurance (Life)',
  'Insurance (Prop/Cas.)', 'Investments & Asset Management', 'Reinsurance',
]);
const MIN_FIRMS = 5;
const MIN_BETA = 0.2;
const MAX_BETA = 3.0;

export type BottomUpBeta = { beta: number; industry: string; source: string };

export function betaRegion(suffix: string): BetaRegion {
  return REGION_BY_SUFFIX[suffix] ?? 'Global';
}

function usable(row: IndustryRow | undefined, financial: boolean): row is IndustryRow {
  const b = row && (financial ? row.levered : row.unleveredCash);
  return !!row && row.firms >= MIN_FIRMS && b !== undefined && b >= MIN_BETA && b <= MAX_BETA;
}

export function bottomUpBeta(
  region: BetaRegion,
  yahooIndustry: string | null,
  debtToEquity: number,
  taxRate: number,
  rawBeta: number | null = null
): BottomUpBeta {
  const name = yahooIndustry ? YAHOO_TO_DAMODARAN[yahooIndustry] : undefined;
  const financial = !!name && FINANCIALS.has(name);
  const from = (r: BetaRegion) => `Damodaran ${REGION_LABEL[r]} industry betas, January 2026`;
  const de = Number.isFinite(debtToEquity) && debtToEquity > 0 ? debtToEquity : 0;
  const relever = (unlevered: number) => unlevered * (1 + (1 - taxRate) * de);

  for (const r of [region, 'Global'] as const) {
    const row = name ? INDUSTRY_BETAS[r][name] : undefined;
    if (name && usable(row, financial)) {
      if (financial && rawBeta !== null && rawBeta > row.levered) {
        return { beta: Math.min(rawBeta, MAX_BETA), industry: name, source: `Own regression beta, above ${name} at ${row.levered.toFixed(2)} (${from(r)})` };
      }
      return financial
        ? { beta: row.levered, industry: name, source: `${name} (${from(r)})` }
        : { beta: relever(row.unleveredCash), industry: name, source: `${name}, relevered at this company's debt (${from(r)})` };
    }
  }
  return {
    beta: relever(INDUSTRY_BETAS[region][MARKET].unleveredCash),
    industry: 'Whole market',
    source: `Whole market, relevered at this company's debt (${from(region)})`,
  };
}
