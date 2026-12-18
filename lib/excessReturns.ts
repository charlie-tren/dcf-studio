import type { FiscalYear, Fundamentals } from './types';

/**
 * Excess-returns valuation for banks and insurers: book equity plus the present
 * value of what the book earns above the cost of equity.
 *
 * A free-cashflow model cannot value a financial. It has no meaningful operating
 * income, and capex and working capital do not mean what that model assumes, so
 * until 10/10/2026 these names were valued on pretax income as a proxy and then
 * declined as the wrong tool. Measured on 27 US, Australian and Canadian banks and
 * insurers that day, the proxy ran at a median 1.28x of price on the universe; this
 * runs at 0.77x with 22 of 27 inside 0.5-2.0x, in line with the non-financial
 * median of 0.67x.
 *
 * The drivers, all from the company's own history:
 * - ROE is net income to common over OPENING book equity, median across years.
 * - Book grows at ROE x retention after dividends and buybacks, fading to terminal growth by the final year.
 * - ROE fades towards min(ROE, cost of equity + 5pp). Holding it flat put two insurers
 *   at peak-cycle returns (Allstate 29%, Progressive 43%) in perpetuity, at 4.7x and 3.5x
 *   price; fading all the way to the cost of equity assumed no bank keeps any franchise
 *   and put the median at 0.57x. A flat 20% ceiling held until regional industry betas
 *   cut insurers' cost of equity to ~7% (09/12/2026), when it became a 13pp spread
 *   forever and 12 of 79 names priced above 2x. Capping the spread at 4-6pp took that
 *   to 2-6 and put 56 of 79 inside 0.5-2x; 5pp is the middle.
 * - Terminal: the final year's excess return as a growing perpetuity.
 */
export const ROE_SPREAD_CEILING = 0.05;

export type ExcessReturnsYear = {
  year: number;
  openingBook: number;
  roe: number;
  excessReturn: number;
  presentValue: number;
};

export type ExcessReturns = {
  roe: number;
  payout: number;
  costOfEquity: number;
  terminalGrowth: number;
  bookValue: number;
  years: ExcessReturnsYear[];
  pvExcess: number;
  terminalExcess: number;
  terminalValue: number;
  terminalPresentValue: number;
  equityValue: number;
  valuePerShare: number;
};

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Dividends plus buybacks: both leave the book. Dividends alone (to 10/12/2026) had GL paying out
 * 7% of earnings while it spent another 76% on buybacks, so book compounded at the 20% cap with
 * ROE still high. On the cached Top 50 data: GL 1.64 -> 1.19x, AFL 1.46 -> 1.10, HIG 1.47 -> 1.20,
 * ACGL 2.07 -> 1.81, EG 2.01 -> 1.93, CINF 1.59 -> 1.55.
 */
export function paidOut(y: FiscalYear): number | null {
  if (!y.dividendsPaid && !y.buybacks) return null;
  return (y.dividendsPaid?.value ?? 0) + (y.buybacks?.value ?? 0);
}

/** Null where the history cannot support the model: no book, no earnings, a loss. */
export function excessReturns(
  f: Fundamentals,
  costOfEquity: number,
  horizon: number,
  terminalGrowth: number,
  epsToReporting?: (c: string) => number | null
): ExcessReturns | null {
  const years = f.years;
  const book = years[0]?.bookEquity?.value ?? null;
  const shares = years[0]?.shares.value ?? 0;
  if (book === null || book <= 0 || shares <= 0) return null;
  if (costOfEquity <= terminalGrowth) return null;

  const roes: number[] = [];
  const payouts: number[] = [];
  for (let i = 0; i < years.length - 1; i++) {
    const ni = years[i].netIncomeCommon?.value;
    const opening = years[i + 1].bookEquity?.value;
    if (ni === undefined || opening === undefined || opening <= 0) continue;
    roes.push(ni / opening);
    const paid = paidOut(years[i]);
    if (ni > 0 && paid !== null) payouts.push(paid / ni);
  }
  if (roes.length === 0) return null;
  const roe = median(roes);
  if (roe <= 0) return null;
  const payout = payouts.length > 0 ? Math.min(Math.max(median(payouts), 0), 1) : 0;

  const startGrowth = Math.min(Math.max(roe * (1 - payout), 0), 0.2);
  const longRunRoe = Math.min(roe, costOfEquity + ROE_SPREAD_CEILING);
  let opening = book;
  let pvExcess = 0;
  const rows: ExcessReturnsYear[] = [];
  // Consensus EPS caps ROE in years 1-2, then it fades from there to the long-run ROE: the DCF's margin cap
  // (lib/scenarios.ts) applied to the history-only ROE. GQG ran on a 112% median ROE while consensus
  // 2027 EPS fell 36%. Cached 533 names, 18/12/2026: median 0.672 -> 0.669, 0.5-2x 354 -> 354, >2x 19 -> 19,
  // <0.5x 160 -> 160; GQG.AX 3.35 -> 2.42, ACGL 1.91 -> 1.61, CINF 1.67 -> 1.40, AFL 1.22 -> 1.03.
  const eps = ['0y', '+1y'].map((p) => f.analystEps?.find((e) => e.period === p));
  const rates = eps.map((e) => (e && epsToReporting ? epsToReporting(e.currency) : null));
  let capped: number | null = null;
  for (let t = 1; t <= horizon; t++) {
    let roeT = roe + (longRunRoe - roe) * (t / horizon);
    if (t <= 2) {
      const e = eps[t - 1], rate = rates[t - 1];
      if (e && rate !== null && opening > 0) roeT = Math.min(roeT, Math.max((e.eps * rate * shares) / opening, 0));
      if (t === 2 && roeT < roe + (longRunRoe - roe) * (2 / horizon)) capped = roeT;
    } else if (capped !== null) {
      roeT = capped + (longRunRoe - capped) * ((t - 2) / (horizon - 2));
    }
    const excessReturn = (roeT - costOfEquity) * opening;
    const presentValue = excessReturn / (1 + costOfEquity) ** t;
    rows.push({ year: t, openingBook: opening, roe: roeT, excessReturn, presentValue });
    pvExcess += presentValue;
    opening *= 1 + startGrowth + (terminalGrowth - startGrowth) * (t / horizon);
  }
  const terminalExcess = (longRunRoe - costOfEquity) * opening;
  const terminalValue = terminalExcess / (costOfEquity - terminalGrowth);
  const terminalPresentValue = terminalValue / (1 + costOfEquity) ** horizon;
  const equityValue = book + pvExcess + terminalPresentValue;

  return {
    roe,
    payout,
    costOfEquity,
    terminalGrowth,
    bookValue: book,
    years: rows,
    pvExcess,
    terminalExcess,
    terminalValue,
    terminalPresentValue,
    equityValue,
    valuePerShare: equityValue / shares,
  };
}
