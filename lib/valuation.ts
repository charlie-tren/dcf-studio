import { impliedExpectations, type ImpliedExpectations } from './backsolve';
import { runDcf } from './dcf';
import { excessReturns, type ExcessReturns } from './excessReturns';
import { majorCurrency, priceInReportingCurrency, toQuoteDisplayUnits } from './fx';
import { marketFor } from './markets';
import { normalise } from './normalise';
import { resolveRiskFree as liveResolveRiskFree, type RiskFree } from './riskfree';
import { baseRevenue, buildScenario, capMarginToConsensus } from './scenarios';
import { sensitivityGrid, type SensitivityGrid } from './sensitivity';
import { buildWacc } from './wacc';
import { betaRegion, bottomUpBeta } from './industryBetas';
import {
  fetchFxRate as liveFetchFxRate,
  fetchTicker as liveFetchTicker,
  type RawTicker,
} from './yahoo';
import type {
  Assumptions,
  DataQualityFlag,
  DcfResult,
  Fundamentals,
  ScenarioName,
  WaccBreakdown,
} from './types';

export type ValuationRequest = {
  scenario: ScenarioName;
  horizonYears: 5 | 10;
  /** Any subset of the assumption set, applied over the scenario defaults. */
  overrides?: Partial<Assumptions>;
  /** Claims on value after the newest balance sheet (a cash acquisition since), reporting currency. */
  claimsAfterBalance?: number;
};

export type ValuationDeps = {
  fetchTicker: (ticker: string) => Promise<RawTicker>;
  fetchFxRate: (from: string, to: string) => Promise<number | null>;
  resolveRiskFree: (ticker: string) => Promise<RiskFree>;
};

const LIVE_DEPS: ValuationDeps = {
  fetchTicker: liveFetchTicker,
  fetchFxRate: liveFetchFxRate,
  resolveRiskFree: (ticker) => liveResolveRiskFree(ticker),
};

export type Valuation = {
  /**
   * Calendar labels for each forecast year, e.g. ['FY26', ..., 'FY30'].
   * Derived from the latest reported period end rather than the clock, so a
   * shared link always shows the same years the model was built on.
   */
  forecastYearLabels: string[];
  fundamentals: Fundamentals;
  assumptions: Assumptions;
  wacc: WaccBreakdown;
  dcf: DcfResult;
  /**
   * Set for banks and insurers, and then it IS the valuation: the headline, the
   * upside and the published ratio come from it, and the free-cashflow workings
   * are computed but not presented.
   */
  excessReturns: ExcessReturns | null;
  sensitivity: SensitivityGrid;
  /** What each input would have to be for today's price to be right. */
  implied: ImpliedExpectations;
  /** What the company has actually done, for the Priced In panel to compare against. */
  delivered: Delivered;
  /** Value per share in the units the market quotes in, comparable to price. */
  valuePerShareQuoted: number;
  fxRate: number;
  upside: number;
  scenario: ScenarioName;
  /** True when user overrides were applied over the preset. */
  modified: boolean;
  flags: DataQualityFlag[];
  notes: string[];
};

export type Delivered = {
  /** Revenue growth a year across the reported years. */
  revenueGrowth: number | null;
  /**
   * The best EBIT margin in any reported year. Not the average: the model's own
   * margin already IS the historical average, so that would repeat the Model column.
   * The best year is the ceiling the question needs - has it ever earned this?
   */
  bestEbitMargin: number | null;
  /** Reported years the figures span. */
  years: number;
};

export function delivered(f: Fundamentals): Delivered {
  const years = f.years.filter((y) => y.revenue.value > 0);
  const spans = years.length - 1;
  return {
    revenueGrowth:
      spans > 0 ? (years[0].revenue.value / years[spans].revenue.value) ** (1 / spans) - 1 : null,
    bestEbitMargin:
      years.length > 0 ? Math.max(...years.map((y) => y.ebit.value / y.revenue.value)) : null,
    years: years.length,
  };
}

/** Order of magnitude between the model and the market, or null if the gap is
 *  merely a disagreement.
 *
 *  scripts/inspect-valuations.ts has carried the rule for months: a result more
 *  than ~10x off the price is a units or currency bug, not a valuation opinion.
 *  It only ever said so to me, in a terminal. This puts it on the page.
 *
 *  It changes NO number. A flagged valuation still renders in full - the point is
 *  that the page stops presenting "98% overvalued" with the same face it uses for
 *  "15% overvalued", when only one of those is a view the model can support.
 *
 *  Deliberately symmetric and deliberately wide. 10x either way is far outside
 *  any defensible discount-rate or growth disagreement, so anything it catches is
 *  a modelling failure by construction.
 */
export function implausibleResult(
  valuePerShare: number,
  price: number
): DataQualityFlag | null {
  // A missing or non-positive price is already its own flag; dividing by it would
  // manufacture a second, louder one out of a gap already reported.
  if (!Number.isFinite(price) || price <= 0) return null;
  // Negative equity value has its own causes and its own flags. A ratio test would
  // report it as a units bug, which it is not.
  if (!Number.isFinite(valuePerShare) || valuePerShare < 0) return null;
  const ratio = valuePerShare / price;
  if (ratio < 10 && ratio > 0.1) return null;
  const how = ratio >= 10
    ? `${ratio.toFixed(1)}x the market price`
    : `${(ratio * 100).toFixed(1)}% of the market price`;
  return {
    code: 'IMPLAUSIBLE_RESULT',
    severity: 'error',
    message:
      `This model values the shares at ${how}. A gap that size is a modelling `
      + `failure rather than a view - most often an unusable beta, a currency or `
      + `units mismatch, or a cashflow base that does not represent the business. `
      + `Read the figures below as diagnostics, not as a call.`,
  };
}

export async function buildValuation(
  ticker: string,
  request: ValuationRequest,
  deps: ValuationDeps = LIVE_DEPS
): Promise<Valuation> {
  const raw = await deps.fetchTicker(ticker);
  const fundamentals = normalise(ticker, raw);

  if (fundamentals.years.length === 0) {
    throw new Error(`No annual financial statements available for ${ticker}.`);
  }

  const riskFree = await deps.resolveRiskFree(ticker);
  const quoteMajor = majorCurrency(fundamentals.quoteCurrency);
  const fxRate =
    quoteMajor === fundamentals.reportingCurrency
      ? 1
      : (await deps.fetchFxRate(fundamentals.reportingCurrency, quoteMajor)) ?? 1;
  return valueFundamentals(fundamentals, riskFree, fxRate, request);
}

/**
 * Everything after the fetch: the model itself, on fundamentals supplied by the caller.
 *
 * Split out of buildValuation (07/10/2026) so Crosscheck can rebuild this model's
 * history from SEC filings as they stood at past dates (crosscheck/dcf_history.py via
 * scripts/value-history.ts) and run the SAME code the live page runs, rather than a
 * second implementation that drifts. Synchronous and network-free by construction.
 */
export function valueFundamentals(
  fundamentals: Fundamentals,
  riskFree: RiskFree,
  fxRate: number,
  request: ValuationRequest
): Valuation {
  if (fundamentals.years.length === 0) {
    throw new Error(`No annual financial statements available for ${fundamentals.ticker}.`);
  }
  const market = marketFor(fundamentals.ticker);
  const latest = fundamentals.years[0];
  const prior = fundamentals.years[1] ?? latest;

  // The scenario needs a tax rate and the WACC needs that tax rate, so build the
  // scenario once with a placeholder discount rate purely to obtain the tax
  // rate, then rebuild with the real WACC. Cheap, and it keeps both modules
  // ignorant of each other.
  const fxContext = {
    reportingCurrency: fundamentals.reportingCurrency,
    quoteCurrency: fundamentals.quoteCurrency,
    fxRate,
  };
  // Yahoo's market cap is in the trading currency; the debt it is weighed against
  // is in the reporting currency.
  const marketCap =
    priceInReportingCurrency(fundamentals.price, fxContext) * fundamentals.bridge.shares || fundamentals.marketCap;
  const inReporting = { ...fundamentals, marketCap };
  const provisional = buildScenario(inReporting, request.scenario, request.horizonYears, riskFree.rate);

  const bottomUp = bottomUpBeta(
    betaRegion(market.suffix),
    fundamentals.industry,
    marketCap > 0 ? latest.totalDebt.value / marketCap : 0,
    provisional.assumptions.taxRate,
    fundamentals.rawBeta
  );
  const wacc = buildWacc({
    riskFree,
    equityRiskPremium: market.equityRiskPremium,
    rawBeta: fundamentals.rawBeta,
    marketCap,
    totalDebt: latest.totalDebt.value,
    interestExpense: latest.interestExpense?.value ?? null,
    priorTotalDebt: prior.totalDebt.value,
    taxRate: provisional.assumptions.taxRate,
    ebit: latest.ebit.value,
    bottomUp,
  });

  const scenario = buildScenario(inReporting, request.scenario, request.horizonYears, wacc.wacc);
  const epsToReporting = (c: string) => (c === fundamentals.reportingCurrency ? 1 : c === fxContext.quoteCurrency || c === majorCurrency(fundamentals.quoteCurrency) ? 1 / fxRate : null);
  const capped = capMarginToConsensus(scenario.assumptions, fundamentals, epsToReporting);
  const overrides = request.overrides ?? {};
  const assumptions: Assumptions = { ...scenario.assumptions, ebitMargin: capped, ...overrides };

  const inputs = {
    baseRevenue: baseRevenue(fundamentals),
    netDebt: fundamentals.bridge.netClaims + (request.claimsAfterBalance ?? 0),
    dilutedShares: fundamentals.bridge.shares,
    minorities: {
      book: fundamentals.bridge.minorityInterest,
      earningsShare: fundamentals.bridge.minorityEarningsShare,
    },
  };

  const dcf = runDcf(inputs, assumptions);
  const sensitivity = sensitivityGrid(inputs, assumptions, {
    waccSteps: 2,
    waccStep: 0.01,
    growthSteps: 2,
    growthStep: 0.005,
  });

  const isFinancial = fundamentals.flags.some((f) => f.code === 'FINANCIAL_SECTOR');
  const er = isFinancial
    ? excessReturns(fundamentals, wacc.costOfEquity, assumptions.horizonYears, assumptions.terminalGrowth, epsToReporting)
    : null;
  const { value: valuePerShareQuoted } = toQuoteDisplayUnits(
    er ? er.valuePerShare : dcf.gordon.valuePerShare,
    fxContext
  );

  // Backsolve against the price in REPORTING currency, because that is the space
  // the engine works in. Comparing a quoted pence price to a dollar model would
  // solve for nonsense.
  const implied = impliedExpectations(
    inputs,
    assumptions,
    priceInReportingCurrency(fundamentals.price, fxContext)
  );

  // With an excess-returns value the sector flag stops being a refusal: the model
  // that is wrong for a bank is no longer the one producing the number.
  const flags: DataQualityFlag[] = [
    // Derived line items are cashflow-statement lines the bank page does not show.
    ...fundamentals.flags
      .filter((f) => !(er && f.code === 'MISSING_FIELD_DERIVED'))
      .map((f): DataQualityFlag =>
        er && f.code === 'FINANCIAL_SECTOR'
          ? { code: 'FINANCIAL_SECTOR', severity: 'info', message: 'A financial, valued on excess returns over book equity.' }
          : f
      ),
    ...(er ? [] : scenario.flags),
  ];
  if (wacc.betaClamped) {
    flags.push({
      code: 'BETA_CLAMPED',
      severity: 'warn',
      message: `The industry beta relevered at this debt load is ${bottomUp.beta.toFixed(2)}, not usable in a cost of equity. Clamped to ${wacc.beta.toFixed(2)}.`,
    });
  }
  if (wacc.riskFreeAssumed) {
    flags.push({
      code: 'RISK_FREE_ASSUMED',
      severity: 'info',
      message: `Risk-free rate is an assumption: ${wacc.riskFreeSource}.`,
    });
  }
  if (!er && dcf.forecast.some((y) => y.fcff < 0)) {
    flags.push({
      code: 'NEGATIVE_FCFF',
      severity: 'warn',
      message: `Free cashflow is negative in year ${dcf.forecast.flatMap((y, i) => (y.fcff < 0 ? [i + 1] : [])).join(', ')}. Terminal value is ${Math.round((100 * dcf.gordon.terminal.presentValue) / dcf.gordon.enterpriseValue)}% of enterprise value.`,
    });
  }
  // The engine raises its own warnings (terminal capex normalisation, negative
  // cashflow). Surface them as flags so they actually reach the page - they were
  // being computed and then silently dropped.
  for (const warning of er ? [] : dcf.warnings) {
    if (/steady state/i.test(warning)) {
      flags.push({ code: 'CAPEX_BELOW_DA', severity: 'warn', message: warning });
    }
  }
  const implausible = implausibleResult(
    valuePerShareQuoted,
    fundamentals.price
  );
  if (implausible) flags.push(implausible);
  if (!er && dcf.gordon.terminal.blocked) {
    flags.push({
      code: 'TERMINAL_GROWTH_BLOCKED',
      severity: 'error',
      message: dcf.gordon.terminal.blocked,
    });
  }

  // Label forecast years off the last reported fiscal year end. A June
  // year-end (BHP, ARB) is labelled by the year it ends in, matching how the
  // company reports it.
  const baseFiscalYear = Number(latest.periodEnd.slice(0, 4));
  const forecastYearLabels = Array.from(
    { length: assumptions.horizonYears },
    (_, i) => `FY${String((baseFiscalYear + i + 1) % 100).padStart(2, '0')}`
  );

  return {
    forecastYearLabels,
    fundamentals,
    assumptions,
    wacc,
    dcf,
    excessReturns: er,
    sensitivity,
    implied,
    delivered: delivered(fundamentals),
    valuePerShareQuoted,
    fxRate,
    upside: fundamentals.price > 0 ? valuePerShareQuoted / fundamentals.price - 1 : 0,
    scenario: request.scenario,
    modified: Object.keys(overrides).length > 0,
    flags,
    // Scenario notes are about the exit multiple and capex, neither shown for a bank.
    notes: er ? [] : scenario.notes,
  };
}
