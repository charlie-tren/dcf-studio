import { marketFor } from './markets';
import type { RiskFree } from './riskfree';
import { implausibleResult } from './valuation';

/**
 * Rules for the batch that publishes this model's output as data.
 *
 * Kept in lib/ rather than in the script because they decide what a sibling site
 * shows, so they are worth testing. The script itself is a driver.
 */

/** Below this share of the previous run, a smaller universe is a broken run. */
export const MIN_COVERAGE_SHARE = 0.5;

/**
 * True where the company's own page refuses to call its result a valuation.
 *
 * An `error` flag is the model declining: "Wrong tool" on a bank or insurer, or a
 * perpetuity that cannot converge. The page prints the refusal; this file used to
 * publish the number anyway, and Crosscheck ranked it. Financials were the cost:
 * their median ratio was 1.28x against 0.61x for everything else on 05/10/2026, so
 * 71 banks and insurers rode a number their own source disowns into a composite
 * whose top fifth came out 26% Financials against 14% of the universe.
 *
 * Since 10/10/2026 banks and insurers carry an excess-returns value instead, their
 * sector flag drops to info, and they publish; this now catches the rest.
 *
 * Same rule as `publishableRatio`, one level up: a row the page disowns must not
 * reappear as a rank on another site.
 */
export function declinedByModel(flags: readonly { severity: string }[]): boolean {
  return flags.some((f) => f.severity === 'error');
}

/**
 * Implied value over market price, or null where the pair cannot support a rank.
 *
 * The plausibility test is `implausibleResult` itself rather than a second threshold
 * written to the same number. That function is what the company's own page uses to
 * disown a result, and a row the page disowns must not quietly reappear as a rank on
 * another site. One definition, one place.
 *
 * A negative implied value is dropped for a different reason: it is often a perfectly
 * legitimate reading of a loss-maker, but in a ranked column it would sort as the
 * cheapest thing on the page when what it actually says is that the model puts no
 * value on the equity at all.
 */
export function publishableRatio(valuePerShare: number, price: number): number | null {
  if (!Number.isFinite(valuePerShare) || !Number.isFinite(price)) return null;
  if (price <= 0 || valuePerShare <= 0) return null;
  if (implausibleResult(valuePerShare, price) !== null) return null;
  return valuePerShare / price;
}

/**
 * Null when this run may be published, or the reason it may not.
 *
 * A batch of network calls fails in the one way that looks like success: most of them
 * throw, the survivors are written, and the file is valid JSON with too few rows in
 * it. The consumer then ranks whatever arrived and renders a column that looks
 * completely normal.
 */
export function guardCoverage(published: number, previous: number | null): string | null {
  if (previous === null || previous <= 0) return null;
  if (published >= previous * MIN_COVERAGE_SHARE) return null;
  return (
    `published ${published} valuations against ${previous} last run, below ` +
    `${(MIN_COVERAGE_SHARE * 100).toFixed(0)}%. That is a failed run rather than a ` +
    `smaller universe, so nothing was written.`
  );
}

/** Above this many companies that threw on their retry, the run was throttled, not the companies. */
export const MAX_FAILED = 20;

/**
 * 13/12/2026: a second publish that day lost every ticker after VRT to Yahoo 429s (41 failed,
 * against 1 the run before) and wrote 499 rows over 541. guardCoverage passed it, and Crosscheck
 * lost its DCF leg on ~40 names until the next run. Keeping yesterday's file is the better failure.
 * Past fortnight: 0-1 failed on clean runs, 9-19 on mild ones, 29-105 when throttled.
 */
export function guardFailures(failed: number, attempted: number): string | null {
  if (failed <= MAX_FAILED) return null;
  return `${failed} of ${attempted} companies failed on their retry, above ${MAX_FAILED}. That is a throttled run, so nothing was written.`;
}

/** A carried row older than this is dropped: the company is gone or broken, not throttled. */
export const MAX_CARRY_DAYS = 7;

type PriorFile = {
  as_of: string;
  ratios: Record<string, number>;
  prices: Record<string, (number | string)[]>;
  names: Record<string, string>;
  debt_heavy: string[];
  carried?: Record<string, string>;
};
export type CarriedRow = { ticker: string; name: string; ratio: number; price: number; currency: string; debtHeavy: boolean; since: string };

/**
 * The last published row for each company that threw on its retry, dated by the day its price was struck.
 * 13/12/2026: a throttled run dropped VZ, WDS, WHC and MTS off the Top 50 until the next day's run.
 */
export function carryForward(failed: string[], prior: PriorFile | null, today: string): CarriedRow[] {
  if (!prior) return [];
  return failed.flatMap((ticker) => {
    const ratio = prior.ratios[ticker];
    const since = prior.carried?.[ticker] ?? prior.as_of;
    const age = (Date.parse(today) - Date.parse(since)) / 86_400_000;
    if (ratio === undefined || !(age <= MAX_CARRY_DAYS)) return [];
    const [price, currency] = prior.prices[ticker] ?? [];
    return [{ ticker, name: prior.names[ticker] ?? ticker, ratio, price: Number(price), currency: String(currency), debtHeavy: prior.debt_heavy.includes(ticker), since }];
  });
}

/**
 * One risk-free rate per market for the whole run, resolved before any company is valued. Where the
 * market has a live source, an assumed rate means the fetch failed: retry, then refuse the run.
 * 10/12/2026: a failed ^TNX fetch dropped silently to 4.2% against a live 4.97%, and every US name
 * published on it would have read high. The interactive page keeps the fallback, labelled.
 */
export async function riskFreeForRun(
  tickers: string[],
  resolve: (ticker: string) => Promise<RiskFree>,
  attempts = 4,
  pause: () => Promise<void> = () => new Promise((r) => setTimeout(r, 60_000))
): Promise<(ticker: string) => RiskFree> {
  const byMarket = new Map<string, RiskFree>();
  for (const ticker of tickers) {
    const market = marketFor(ticker);
    if (byMarket.has(market.suffix)) continue;
    for (let attempt = 1; ; attempt++) {
      const rf = await resolve(ticker);
      if (!rf.assumed || market.riskFreeSource === 'default') {
        byMarket.set(market.suffix, rf);
        break;
      }
      if (attempt >= attempts) {
        throw new Error(`No live risk-free rate for ${market.name} after ${attempts} tries; not publishing on the ${(rf.rate * 100).toFixed(1)}% assumption.`);
      }
      await pause();
    }
  }
  return (ticker) => byMarket.get(marketFor(ticker).suffix) as RiskFree;
}
