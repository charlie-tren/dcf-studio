import { majorCurrency } from './fx';
import { isoDay } from './format';
import type { DataQualityFlag, EquityBridge, FiscalYear, Fundamentals, Sourced } from './types';
import type { RawStatementRow, RawTicker } from './yahoo';

function sourced(value: number, sourceField: string): Sourced<number> {
  return { value, provenance: { sourceField, derived: false } };
}

function derivedValue(value: number, derivation: string): Sourced<number> {
  return { value, provenance: { sourceField: 'derived', derivation, derived: true } };
}

function num(row: RawStatementRow, field: string): number | null {
  const v = row[field];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** First field in the chain with a usable number. */
function firstOf(row: RawStatementRow, fields: string[]): Sourced<number> | null {
  for (const field of fields) {
    const v = num(row, field);
    if (v !== null) return sourced(v, field);
  }
  return null;
}

const EBIT_CHAIN = ['ebit', 'operatingIncome'];
const DA_CHAIN = [
  'depreciationAndAmortization',
  'reconciledDepreciation',
  'depreciationAndAmortizationInIncomeStatement',
];
/** The depreciation half on its own, where the accounts report it directly. */
const DEPRECIATION_CHAIN = ['depreciation'];
/** The amortisation half, so the depreciation half can be derived by difference. */
const INTANGIBLE_AMORTISATION_CHAIN = ['amortizationOfIntangibles', 'amortizationCashFlow'];
/**
 * Broadest measure FIRST. Net debt should net off everything the company could
 * realistically use to repay debt, which includes marketable securities.
 *
 * Taking cashAndCashEquivalents first understated Alphabet's cash by USD 96.1bn
 * - it holds 30.7bn of cash against 96.1bn of short-term investments - and
 * therefore overstated net debt by the same, costing roughly USD 8 a share.
 * The same applies to any cash-rich balance sheet.
 */
const CASH_CHAIN = [
  'cashCashEquivalentsAndShortTermInvestments',
  'cashAndCashEquivalents',
];
/**
 * A health insurer's cash and securities are float, held in regulated subsidiaries against claims, so
 * none of it is surplus to net against debt. Yahoo's payables alone are 71-91% of it at HUM (22.8bn
 * of 25.1bn), ELV and CNC, and several times it at CI and CVS.
 * 10/12/2026, cached data: HUM 1.76 -> 1.26x, ELV 1.56 -> 1.13, CNC 1.45 -> 0.67, CI 2.19 -> 2.09, CVS 1.05 -> 0.91.
 * Netting plain cash only (excluding securities) left HUM 1.41, ELV 1.26, CNC 1.35: CNC holds 20.7bn
 * of its 23.6bn as cash, against claims of the same order.
 */
const FLOAT_INDUSTRIES = ['Healthcare Plans'];
const SHARES_CHAIN = ['dilutedAverageShares', 'ordinarySharesNumber', 'shareIssued'];

const FINANCIAL_SECTORS = ['Financial Services', 'Financial'];

function nested(obj: Record<string, unknown> | undefined, path: string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v !== null && typeof v === 'object' && 'raw' in (v as Record<string, unknown>)) {
    return asNumber((v as { raw: unknown }).raw);
  }
  return null;
}

/**
 * Working capital sign convention, applied here and nowhere else:
 * positive = an increase in net working capital = a cash outflow.
 *
 * Yahoo's changeInWorkingCapital is a cashflow *contribution* with the opposite
 * sign, so it is negated. The balance-sheet fallback already computes the
 * accounting change and needs no flip. Getting this wrong is a 2x error that
 * still looks entirely plausible.
 */
function changeInNwc(
  row: RawStatementRow,
  previous: RawStatementRow | undefined
): Sourced<number> | null {
  const cashflowField = num(row, 'changeInWorkingCapital');
  if (cashflowField !== null) {
    return {
      value: -cashflowField,
      provenance: { sourceField: 'changeInWorkingCapital', derived: false },
    };
  }
  if (!previous) return null;

  const parts = [
    { field: 'accountsReceivable', sign: 1 },
    { field: 'inventory', sign: 1 },
    { field: 'accountsPayable', sign: -1 },
  ];
  let total = 0;
  let found = 0;
  for (const { field, sign } of parts) {
    const now = num(row, field);
    const before = num(previous, field);
    if (now !== null && before !== null) {
      total += sign * (now - before);
      found++;
    }
  }
  if (found === 0) return null;
  return derivedValue(
    total,
    'Balance-sheet movement: change in receivables + inventory - payables'
  );
}

/**
 * Trade working capital as a balance-sheet level: receivables plus inventory less
 * payables. Inventory may be absent (a software or services business holds none);
 * receivables and payables may not. Payables fall back to Yahoo's wider `payables` line: FOXA reports no
 * accountsPayable, so the level was missing and the yearly flow ratio stood in at -59% of each revenue
 * change, a cash release of 2.8bn on FY27's event revenue alone. With `payables` the level is 20% of
 * revenue (2.46 -> 2.08x, 18/12/2026).
 */
function tradeWorkingCapital(row: RawStatementRow): Sourced<number> | null {
  const receivables = num(row, 'accountsReceivable');
  const payables = num(row, 'accountsPayable') ?? num(row, 'payables');
  if (receivables === null || payables === null) return null;
  return derivedValue(
    receivables + (num(row, 'inventory') ?? 0) - payables,
    'Receivables + inventory - payables'
  );
}

/**
 * Total debt, falling back to its components before concluding there is none.
 *
 * Yahoo's totalDebt is intermittent on some names: Naspers came back at 0 in one
 * pull and 18.0bn in the next, which flipped it between net cash and net debt and
 * moved the value from +15.08 to -7.87 a share. The components are usually there
 * when the total is not, and they sum to it exactly where both exist (Microsoft:
 * 57,589m + 2,999m = 60,588m).
 */
function totalDebt(row: RawStatementRow): Sourced<number> | null {
  const reported = firstOf(row, ['totalDebt']);
  if (reported) return reported;
  for (const [long, current] of [
    ['longTermDebtAndCapitalLeaseObligation', 'currentDebtAndCapitalLeaseObligation'],
    ['longTermDebt', 'currentDebt'],
  ]) {
    const l = num(row, long);
    const c = num(row, current);
    if (l !== null || c !== null) {
      return derivedValue((l ?? 0) + (c ?? 0), `Total debt not reported: ${long} + ${current}`);
    }
  }
  return null;
}

/**
 * Capital the business actually has at work, for ROIC. Prefers the reported
 * line; otherwise equity + debt - cash, which is the standard construction.
 */
function investedCapital(row: RawStatementRow): Sourced<number> | null {
  const reported = firstOf(row, ['investedCapital']);
  if (reported && reported.value > 0) return reported;

  const equity = num(row, 'stockholdersEquity') ?? num(row, 'totalEquityGrossMinorityInterest');
  const debt = totalDebt(row)?.value ?? null;
  const cash =
    num(row, 'cashCashEquivalentsAndShortTermInvestments') ?? num(row, 'cashAndCashEquivalents');
  if (equity === null) return null;
  const value = equity + (debt ?? 0) - (cash ?? 0);
  return value > 0
    ? derivedValue(value, 'Shareholders equity + total debt - cash')
    : null;
}

/**
 * The depreciation half of D&A, separated from amortisation of acquired
 * intangibles.
 *
 * These two are added together on the cashflow statement and behave nothing
 * alike. Depreciation is a charge against assets that wear out and have to be
 * replaced, so it is a fair first proxy for maintenance capital. Amortisation of
 * an acquired intangible is purchase accounting unwinding a cheque already
 * written; the company does not have to buy the customer list again.
 *
 * Conflating them is what put AMD at $8 a share. Three quarters of its D&A is
 * Xilinx intangible amortisation, and the capex floor in lib/scenarios.ts read
 * the combined figure, decided AMD was underinvesting, and substituted 5,298m of
 * capex a year against the 974m it actually spends.
 *
 * Two sources, in order of how much they are trusted, and NEITHER is a guess:
 *   1. A reported `depreciation` line. Present for most large issuers, and for a
 *      company with no acquired intangibles it simply equals D&A - so the split
 *      is a no-op exactly where it should be (Microsoft, Shell, Tesla).
 *   2. D&A less a reported intangible-amortisation line, where only that half is
 *      given.
 * Where neither exists this returns null rather than inventing a number, and the
 * caller falls back to the old behaviour and says that it did. Mesoblast and
 * Seagate report the combined figure and nothing else.
 */
function depreciationOnly(
  row: RawStatementRow,
  dAndA: Sourced<number>
): Sourced<number> | null {
  // Amortisation over a quarter of the intangibles a year, with no goodwill, is a short-lived asset
  // bought in the ordinary course and replaced, not an acquisition running off: Netflix's content,
  // 16.4bn a year on 32.8bn. Split out, the terminal added it back as free cash, 2.65x price; with
  // it, 0.92x (10/12/2026). Acquirers carry goodwill (AVGO, MRVL and ABT all amortise over 25%).
  const amortised = firstOf(row, INTANGIBLE_AMORTISATION_CHAIN)?.value ?? 0;
  const intangibles = num(row, 'otherIntangibleAssets') ?? 0;
  if (!num(row, 'goodwill') && intangibles > 0 && amortised > 0.25 * intangibles) {
    return derivedValue(dAndA.value, 'D&A in full: amortisation of short-lived operating assets');
  }
  const reported = firstOf(row, DEPRECIATION_CHAIN);
  if (reported) return reported;
  const amortisation = firstOf(row, INTANGIBLE_AMORTISATION_CHAIN);
  if (!amortisation) return null;
  const difference = dAndA.value - amortisation.value;
  // A negative difference means the two lines are not the pair they look like -
  // different scopes, or one is a duplicate of the other. Better no figure than
  // a negative depreciation charge feeding a capex floor.
  if (difference < 0) return null;
  return derivedValue(
    difference,
    `${dAndA.provenance.sourceField} less ${amortisation.provenance.sourceField}`
  );
}

function buildYear(
  row: RawStatementRow,
  previous: RawStatementRow | undefined,
  isFinancial: boolean,
  float: boolean
): FiscalYear | null {
  const revenue = firstOf(row, ['totalRevenue', 'operatingRevenue']);
  if (!revenue || revenue.value <= 0) return null;

  const pretaxIncome = firstOf(row, ['pretaxIncome']) ?? sourced(0, 'pretaxIncome');
  const interestExpense = firstOf(row, ['interestExpense']);

  let ebit = firstOf(row, EBIT_CHAIN);
  if (!ebit && isFinancial) {
    // For a bank, interest expense is a core operating cost and Yahoo's
    // "revenue" is already net of it, so adding it back double-counts: CBA
    // came out at 194% of revenue and RBC at 145%. Pretax income is the only
    // defensible proxy here - still the wrong model for a financial, which is
    // what the FINANCIAL_SECTOR flag says.
    ebit = derivedValue(
      pretaxIncome.value,
      'Pretax income used as a proxy. Financials report no operating income, and interest expense is not added back because reported revenue is already net of it.'
    );
  }
  if (!ebit && interestExpense) {
    ebit = derivedValue(
      pretaxIncome.value + interestExpense.value,
      'Pretax income + interest expense (no operating income reported)'
    );
  }
  if (!ebit) {
    ebit = derivedValue(
      pretaxIncome.value,
      'Pretax income used as a proxy (no operating income or interest expense reported)'
    );
  }

  const dAndA = firstOf(row, DA_CHAIN) ?? derivedValue(0, 'No depreciation or amortisation reported');
  const depreciation = depreciationOnly(row, dAndA);
  const rawCapex = firstOf(row, ['capitalExpenditure']);
  const capex = rawCapex
    ? { value: -rawCapex.value, provenance: rawCapex.provenance }
    : derivedValue(0, 'No capital expenditure reported');

  const nwc =
    changeInNwc(row, previous) ??
    derivedValue(0, 'Insufficient data to compute the working-capital movement');

  return {
    periodEnd: String(row.date).slice(0, 10),
    revenue,
    ebit,
    taxProvision: firstOf(row, ['taxProvision']) ?? sourced(0, 'taxProvision'),
    pretaxIncome,
    dAndA,
    depreciation,
    capex,
    changeInNwc: nwc,
    totalDebt: totalDebt(row) ?? derivedValue(0, 'No total debt reported'),
    cash: float ? derivedValue(0, 'Health insurer: cash and securities back claims') : firstOf(row, CASH_CHAIN) ?? derivedValue(0, 'No cash balance reported'),
    shares: firstOf(row, SHARES_CHAIN) ?? derivedValue(0, 'No share count reported'),
    minorityInterest: firstOf(row, ['minorityInterest']),
    interestExpense,
    investedCapital: investedCapital(row),
    tradeWorkingCapital: tradeWorkingCapital(row),
    netIncomeCommon: firstOf(row, ['netIncomeCommonStockholders', 'netIncome']),
    bookEquity: firstOf(row, ['commonStockEquity', 'stockholdersEquity']),
    dividendsPaid: (() => {
      const paid = firstOf(row, ['cashDividendsPaid', 'commonStockDividendPaid']);
      return paid ? { value: -paid.value, provenance: paid.provenance } : null;
    })(),
    buybacks: (() => {
      const bought = firstOf(row, ['repurchaseOfCapitalStock']);
      return bought ? { value: -bought.value, provenance: bought.provenance } : null;
    })(),
  };
}

/** The major currency behind a possibly-sub-unit quote code. One table, one answer. */
function majorOf(quoteCurrency: string): string {
  return majorCurrency(quoteCurrency);
}

export function normalise(ticker: string, raw: RawTicker): Fundamentals {
  const flags: DataQualityFlag[] = [];

  const sector = (nested(raw.quote.summaryProfile, ['sector']) as string) ?? null;
  const isFinancial = sector !== null && FINANCIAL_SECTORS.includes(sector);
  const industry = (nested(raw.quote.summaryProfile, ['industry']) as string) ?? null;
  const float = industry !== null && FLOAT_INDUSTRIES.includes(industry);

  // lib/yahoo.ts already normalises period ends to ISO and sorts newest first,
  // but sort again so a hand-built or re-ordered fixture cannot mislead us.
  const sorted = [...raw.statements].sort((a, b) =>
    String(b.date).localeCompare(String(a.date))
  );
  const unit = statementUnit(raw, sorted);
  const rows = unit === 1 ? sorted : sorted.map((r) => inUnit(r, unit));
  const quarterBalance = raw.quarterBalance && unit !== 1 ? inUnit(raw.quarterBalance, unit) : raw.quarterBalance;
  if (unit !== 1) {
    flags.push({
      code: 'STATEMENT_UNITS',
      severity: 'info',
      message: `The statements were in another unit from the company's own trailing figures, so every amount has been multiplied by ${unit.toFixed(4)}.`,
    });
  }
  const years: FiscalYear[] = [];
  for (let i = 0; i < rows.length; i++) {
    const year = buildYear(rows[i], rows[i + 1], isFinancial, float);
    if (year) years.push(year);
  }

  if (years.some((y) => y.changeInNwc.provenance.derived || y.dAndA.provenance.derived)) {
    flags.push({
      code: 'MISSING_FIELD_DERIVED',
      severity: 'warn',
      message:
        'Some line items were not reported and have been derived. Each one is labelled in the workings below.',
    });
  }
  // A zero that is really a missing field: no debt line at all in the latest
  // year, while the company is paying interest or reported debt the year before.
  // Carry the prior year's figure rather than hand the company free net cash.
  const latestYear = years[0];
  if (latestYear && latestYear.totalDebt.provenance.derived && latestYear.totalDebt.value === 0) {
    const prior = years.find((y, i) => i > 0 && !(y.totalDebt.provenance.derived && y.totalDebt.value === 0));
    const payingInterest = (latestYear.interestExpense?.value ?? 0) > 0;
    if (prior && prior.totalDebt.value > 0) {
      latestYear.totalDebt = derivedValue(
        prior.totalDebt.value,
        `No debt reported for the latest year; carried from ${prior.periodEnd}`
      );
    }
    if (payingInterest || (prior && prior.totalDebt.value > 0)) {
      flags.push({
        code: 'DEBT_UNREPORTED',
        severity: 'warn',
        message: prior && prior.totalDebt.value > 0
          ? `No debt figure was reported for the latest year, so the ${prior.periodEnd} figure is used. Override net debt if it has changed.`
          : 'No debt figure was reported, but the company is paying interest, so net cash may be overstated.',
      });
    }
  }
  if (years.length < 4) {
    flags.push({
      code: 'SHORT_HISTORY',
      severity: 'warn',
      message: `Only ${years.length} year(s) of history available to anchor assumptions on.`,
    });
  }

  const reportingCurrency =
    (nested(raw.quote.financialData, ['financialCurrency']) as string) ??
    (nested(raw.quote.price, ['currency']) as string) ??
    'USD';
  const quoteCurrency = (nested(raw.quote.price, ['currency']) as string) ?? reportingCurrency;

  if (isFinancial) {
    flags.push({
      code: 'FINANCIAL_SECTOR',
      severity: 'error',
      message:
        'This is a financial. Banks and insurers report no meaningful operating income, and capex and working capital do not mean what a free-cashflow model assumes, so a DCF will misprice it. The model below runs on best-effort numbers - treat it as an illustration, not a valuation.',
    });
  }
  if (majorOf(quoteCurrency) !== reportingCurrency) {
    flags.push({
      code: 'CURRENCY_MISMATCH',
      severity: 'warn',
      message: `Reports in ${reportingCurrency}, trades in ${quoteCurrency}. Modelled in ${reportingCurrency}, converted at the end.`,
    });
  }

  // A hybrid, preference line or note carries NO market capitalisation, while a
  // listed ordinary share always does. Yahoo types both as EQUITY, so quoteType
  // cannot separate them - CBAPJ.AX (a CBA hybrid note) was being handed CBA's
  // entire A$28.7bn of group revenue and divided by the hybrid's own share
  // count, producing A$79.12 for a A$100 face-value fixed-income instrument.
  // A DCF on a hybrid is category error: its value is the coupon and call
  // schedule, not a claim on group free cashflow.
  const marketCap = asNumber(nested(raw.quote.price, ['marketCap'])) ?? 0;
  if (marketCap <= 0) {
    flags.push({
      code: 'NOT_ORDINARY_EQUITY',
      severity: 'error',
      message:
        'This line has no market capitalisation, which means it is not ordinary shares - typically a hybrid, preference line, note or unlisted stub. A discounted cashflow values a claim on the whole business, so applying it here attributes all of the group’s revenue to a security that has no such claim. Its value is its coupon and call schedule. Look up the ordinary line instead.',
    });
  }

  const trend = ((nested(raw.quote.earningsTrend, ['trend']) as Record<string, unknown>[]) ?? []).filter((t) =>
    ['0y', '+1y'].includes(String(t.period))
  );
  // Some USD reporters on the ASX carry estimates in AUD (Perseus, Stanmore, Regis; Fortescue and
  // Woodside do not). Rescale on the year-ago figure, which keeps the analysts' growth rates exactly.
  const yearOne = trend.find((t) => t.period === '0y');
  const estimateCurrency = nested(yearOne, ['revenueEstimate', 'revenueCurrency']);
  const yearAgo = asNumber(nested(yearOne, ['revenueEstimate', 'yearAgoRevenue']));
  // The same rescale where the year-ago figure is on another basis from the accounts, when that year
  // IS the latest reported one (a year's gap is growth, not basis: ADI's FY27 estimates against FY25
  // accounts). CNC's consensus counted 12% more revenue than its accounts for the same year, so year
  // one read +15% where analysts expect +3%. Cached Top 50, 10/12/2026: CNC 0.67 -> 0.56, CI 2.09 ->
  // 1.92, DVA 1.52 -> 1.41, HCA 1.25 -> 1.20, COP 1.48 -> 1.41, FISV 1.72 -> 1.90. Universe: MAR
  // 0.66 -> 0.43 (consensus 3.7x its accounts, year one at the growth cap), PM 0.23 -> 0.64 (net of excise).
  const reported = years[0]?.revenue.value ?? 0;
  const daysAhead = (Date.parse(String(nested(yearOne, ['endDate']))) - Date.parse(years[0]?.periodEnd ?? '')) / 864e5;
  const otherBasis = yearAgo !== null && reported > 0 && Math.abs(yearAgo / reported - 1) > 0.02 && daysAhead > 300 && daysAhead < 430;
  const toReporting =
    yearAgo && reported > 0 && ((estimateCurrency && estimateCurrency !== reportingCurrency) || otherBasis)
      ? reported / yearAgo
      : 1;
  const analystRevenue = trend
    .map((t) => ({
      period: String(t.period),
      revenue: (asNumber(nested(t, ['revenueEstimate', 'avg'])) ?? 0) * toReporting,
      analysts: asNumber(nested(t, ['revenueEstimate', 'numberOfAnalysts'])) ?? 0,
    }))
    .filter((t) => t.revenue > 0);
  const analystEps = trend.flatMap((t) => {
    const eps = asNumber(nested(t, ['earningsEstimate', 'avg']));
    const currency = nested(t, ['earningsEstimate', 'earningsCurrency']);
    return eps === null ? [] : [{ period: String(t.period), eps, currency: String(currency ?? reportingCurrency) }];
  });
  // Estimates two years past the newest statement: the year between has been reported (consensus's year-ago
  // figure) but Yahoo's statements lack it. Growing from the older year put two years' growth in year one,
  // where the 50% cap cut it (ADI +71%, AMAT +70%) and every later year with it. The forecast starts from
  // the reported year instead (18/12/2026).
  const gapYear = yearAgo !== null && yearAgo > 0 && daysAhead > 600 && daysAhead < 800 && !(estimateCurrency && estimateCurrency !== reportingCurrency);
  const revenueSinceAccounts = gapYear && yearAgo !== null
    ? { periodEnd: isoDay(Date.parse(String(nested(yearOne, ['endDate']))) - 365 * 864e5) ?? '', revenue: yearAgo }
    : undefined;

  if (analystRevenue.length === 0) {
    flags.push({
      code: 'NO_ANALYST_COVERAGE',
      severity: 'info',
      message: 'No analyst revenue estimates available, so the consensus scenario is unavailable.',
    });
  } else {
    const thinnest = Math.min(...analystRevenue.map((a) => a.analysts));
    if (thinnest < 3) {
      flags.push({
        code: 'THIN_ANALYST_COVERAGE',
        severity: 'warn',
        message: `Consensus rests on as few as ${thinnest} analyst estimate(s).`,
      });
    }
  }

  return {
    ticker,
    name:
      (nested(raw.quote.price, ['longName']) as string) ??
      (nested(raw.quote.price, ['shortName']) as string) ??
      ticker,
    exchange: (nested(raw.quote.price, ['exchange']) as string) ?? '',
    sector,
    industry,
    reportingCurrency,
    quoteCurrency,
    years,
    price: asNumber(nested(raw.quote.price, ['regularMarketPrice'])) ?? 0,
    priceAsOf: isoDay(nested(raw.quote.price, ['regularMarketTime'])),
    marketCap,
    rawBeta: asNumber(nested(raw.quote.defaultKeyStatistics, ['beta'])),
    analystRevenue,
    analystEps,
    ...(revenueSinceAccounts ? { revenueSinceAccounts } : {}),
    bridge: inQuotedUnits(
      equityBridge(rows, quarterBalance, years[0], flags, float, isFinancial ? null : {
        asOf: isoDay(asNumber(nested(raw.quote.defaultKeyStatistics, ['mostRecentQuarter'])) ?? nested(raw.quote.defaultKeyStatistics, ['mostRecentQuarter'])),
        debt: asNumber(nested(raw.quote.financialData, ['totalDebt'])),
        cash: asNumber(nested(raw.quote.financialData, ['totalCash'])),
      }),
      raw,
      flags
    ),
    flags,
  };
}

/** Counts and rates in a statement row; every other number is an amount. */
const NON_MONETARY = new Set([
  'taxRateForCalcs', 'shareIssued', 'ordinarySharesNumber', 'treasurySharesNumber', 'preferredSharesNumber',
  'dilutedAverageShares', 'basicAverageShares', 'dilutedEPS', 'basicEPS',
]);

function inUnit(row: RawStatementRow, unit: number): RawStatementRow {
  const out: RawStatementRow = { ...row };
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'number' && !NON_MONETARY.has(k)) out[k] = v * unit;
  }
  return out;
}

/**
 * The factor that puts Yahoo's statement amounts in the units of its own trailing figures, where the
 * trailing twelve months ARE the latest annual year and revenue, net income and debt all disagree by
 * the same factor. EBOS (18/12/2026): FY26 revenue 16.41bn in the statements, A$13.49bn reported,
 * trailing revenue 13.49bn; net income and debt off by the same 1.2165, a currency translation the
 * accounts never had. Consensus is on the reported basis, so the 10/12 rescale carried the error into
 * the forecast: 1.10 -> 1.49x; in reported A$, 1.40 -> 1.19x. Elsewhere TTM matches the year or the
 * three ratios part company.
 */
function statementUnit(raw: RawTicker, rows: RawStatementRow[]): number {
  const fd = raw.quote.financialData;
  const ks = raw.quote.defaultKeyStatistics;
  const latest = rows.find((r) => num(r, 'totalRevenue') !== null || num(r, 'operatingRevenue') !== null);
  const mrq = nested(ks, ['mostRecentQuarter']);
  if (!latest || isoDay(asNumber(mrq) ?? mrq) !== String(latest.date).slice(0, 10)) return 1;
  const pairs: [number | null, number | null][] = [
    [asNumber(nested(fd, ['totalRevenue'])), num(latest, 'totalRevenue') ?? num(latest, 'operatingRevenue')],
    [asNumber(nested(ks, ['netIncomeToCommon'])), num(latest, 'netIncomeCommonStockholders') ?? num(latest, 'netIncome')],
    [asNumber(nested(fd, ['totalDebt'])), num(latest, 'totalDebt')],
  ];
  const ratios = pairs.flatMap(([ttm, st]) => (ttm && st && ttm > 0 && st > 0 ? [ttm / st] : []));
  if (ratios.length < 3) return 1;
  const [rev, ...rest] = ratios;
  if (Math.abs(rev - 1) <= 0.02 || rest.some((r) => Math.abs(r / rev - 1) > 0.01)) return 1;
  return rev;
}

/**
 * A CDI or depositary line trades in fractions of a share (RMD.AX: ten CDIs to a
 * NYSE share), while the accounts count whole shares. Yahoo's share count is in
 * the units the line trades in, so a whole-number multiple of the accounts' count
 * is the units-per-share ratio.
 */
function inQuotedUnits(bridge: EquityBridge, raw: RawTicker, flags: DataQualityFlag[]): EquityBridge {
  const quoted = asNumber(nested(raw.quote.defaultKeyStatistics, ['sharesOutstanding']));
  if (!quoted || bridge.shares <= 0) return bridge;
  const ratio = quoted / bridge.shares;
  const units = Math.round(ratio);
  const marketCap = asNumber(nested(raw.quote.price, ['marketCap']));
  const price = asNumber(nested(raw.quote.price, ['regularMarketPrice']));
  // Shares issued since the newest balance sheet, which Yahoo's count and market cap both carry: KMB paid
  // for Kenvue in 281m new shares after 30/09/2026, while consensus already counts Kenvue's revenue
  // (2027 32.8bn against 16.4bn). On the old count, 2.28x price; 1.27x on the new (18/12/2026). The
  // deal's debt is not in the newest balance sheet either. Multi-class lines quote fewer shares than the
  // group's, never more.
  if (ratio > 1.1 && marketCap && price && Math.abs(marketCap / price / quoted - 1) < 0.03 && (units < 2 || Math.abs(ratio / units - 1) > 0.03)) {
    flags.push({
      code: 'SHARES_SINCE_BALANCE',
      severity: 'info',
      message: `${((ratio - 1) * 100).toFixed(0)}% more shares are on issue than at the ${bridge.asOf} balance sheet, so the current count is used.`,
    });
    return { ...bridge, shares: quoted };
  }
  if (units < 2 || Math.abs(ratio / units - 1) > 0.03) return bridge;
  flags.push({
    code: 'DEPOSITARY_UNITS',
    severity: 'info',
    message: `This line trades in depositary units, ${units} to a share, so the value is per unit.`,
  });
  return { ...bridge, shares: bridge.shares * units };
}

/**
 * Debt, cash, minority interests and shares at the newest balance sheet. A quarter newer than the annual report
 * wins: the annual alone missed MDA.TO's 2026 raise. Its diluted share count is the annual one scaled by the
 * change in shares outstanding, so the dilution adjustment carries over.
 */
function equityBridge(
  rows: RawStatementRow[],
  quarter: RawStatementRow | undefined,
  latest: FiscalYear | undefined,
  flags: DataQualityFlag[],
  float: boolean,
  summary: { asOf: string | null; debt: number | null; cash: number | null } | null
): EquityBridge {
  const annual = {
    asOf: latest?.periodEnd ?? '',
    source: 'annual' as const,
    totalDebt: latest?.totalDebt.value ?? 0,
    cash: latest?.cash.value ?? 0,
    minorityInterest: latest?.minorityInterest?.value ?? 0,
    shares: latest?.shares.value ?? 0,
  };
  const annualRow = rows[0];
  let b: Omit<EquityBridge, 'netClaims' | 'minorityEarningsShare'> = annual;
  const qDate = quarter ? String(quarter.date).slice(0, 10) : '';
  const qCash = quarter ? firstOf(quarter, CASH_CHAIN) : null;
  const qDebt = quarter ? totalDebt(quarter) : null;
  if (quarter && latest && qDate > latest.periodEnd && qCash && qDebt) {
    const qShares = num(quarter, 'ordinarySharesNumber');
    const aShares = annualRow ? num(annualRow, 'ordinarySharesNumber') : null;
    b = {
      asOf: qDate,
      source: 'quarter',
      totalDebt: qDebt.value,
      cash: float ? 0 : qCash.value,
      minorityInterest: num(quarter, 'minorityInterest') ?? annual.minorityInterest,
      shares: qShares && aShares ? annual.shares * (qShares / aShares) : annual.shares,
    };
    flags.push({
      code: 'QUARTER_BALANCE',
      severity: 'info',
      message: `Net debt, minority interests and share count are from the ${qDate} balance sheet, newer than the last annual report.`,
    });
  }
  // Yahoo's quarterly series misses most ASX half-years, while its summary debt and cash are at the newest
  // one. Eagers (18/12/2026): the bridge sat at December 2025 with A$3.06bn of debt including floorplan;
  // June 2026, with CanadaOne's dealerships and their floorplan, carries 5.32bn and 1.17bn of cash. Only
  // past 120 days: on a common date the summary's debt differs from the statements' by up to 12% (AMZN,
  // CME), as much as one quarter's change. Not for financials, whose summary debt and cash count deposits
  // and trading books (CBA 1.6x and 4.3x its statements).
  const days = summary?.asOf && b.asOf ? (Date.parse(summary.asOf) - Date.parse(b.asOf)) / 864e5 : 0;
  if (summary && days > 120 && summary.debt !== null && summary.cash !== null) {
    b = { ...b, asOf: summary.asOf!, source: 'summary', totalDebt: summary.debt, cash: float ? 0 : summary.cash };
    flags.push({
      code: 'QUARTER_BALANCE',
      severity: 'info',
      message: `Debt and cash are Yahoo's summary figures at ${summary.asOf}, newer than any balance sheet it gives in full.`,
    });
  }
  return {
    ...b,
    netClaims: b.totalDebt - b.cash + b.minorityInterest,
    // No outside holders on the newest balance sheet, no claim: Stanmore bought its minority out.
    minorityEarningsShare: b.minorityInterest > 0 ? minorityEarningsShare(rows) : 0,
  };
}

/**
 * Minorities' share of group net income, summed over the reported years so one bad year does not set it. It
 * prices outside holders at that share of equity value where that beats book (lib/dcf.ts): at book, FCX's
 * minorities (44% of four years' earnings, 11.9bn) were a fraction of their claim, 1.50x price; at value, 0.94x
 * (10/12/2026). DVA 1.94 -> 1.52, MPC 1.46 -> 1.27, HCA 1.43 -> 1.25, PRU.AX 3.45 -> 3.09. The latest
 * year alone would put MPC at 31% (1.20x), off refining earnings at a cyclical low.
 */
function minorityEarningsShare(rows: RawStatementRow[]): number {
  let minority = 0;
  let group = 0;
  for (const row of rows) {
    const toMinorities = num(row, 'minorityInterests');
    const toParent = num(row, 'netIncome') ?? num(row, 'netIncomeCommonStockholders');
    if (toMinorities === null || toParent === null) continue;
    minority -= toMinorities;
    group += toParent - toMinorities;
  }
  return minority > 0 && group > 0 ? Math.min(minority / group, 0.95) : 0;
}
