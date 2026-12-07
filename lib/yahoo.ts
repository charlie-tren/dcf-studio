import YahooFinance from 'yahoo-finance2';
import { isoDay } from './format';

export type YahooInstance = InstanceType<typeof YahooFinance>;

export type RawStatementRow = Record<string, unknown> & { date?: unknown; periodType?: string };

export type RawTicker = {
  /** Merged annual rows from all three statement modules, newest first. */
  statements: RawStatementRow[];
  /** Newest quarterly balance sheet, where Yahoo has one. */
  quarterBalance?: RawStatementRow;
  quote: {
    price?: Record<string, unknown>;
    defaultKeyStatistics?: Record<string, unknown>;
    summaryProfile?: Record<string, unknown>;
    financialData?: Record<string, unknown>;
    earningsTrend?: Record<string, unknown>;
  };
};

const STATEMENT_MODULES = ['financials', 'cash-flow', 'balance-sheet'] as const;

/**
 * Coerces a period end date to a sortable YYYY-MM-DD string.
 *
 * Yahoo returns a live Date object here. String(date) on a Date gives
 * "Mon Jun 30 2025 ..." which sorts by DAY NAME, not chronologically - so a
 * naive sort silently picks the wrong latest year, and that year drives base
 * revenue, net debt and the share count. Normalising to ISO at the boundary
 * also means the recorded fixtures and the live path sort identically.
 */
function periodKey(date: unknown): string {
  if (date instanceof Date) return date.toISOString().slice(0, 10);
  const parsed = new Date(String(date));
  return Number.isNaN(parsed.getTime()) ? String(date) : parsed.toISOString().slice(0, 10);
}

export type SearchHit = { symbol: string; name: string; exchange: string };

function toHits(res: { quotes?: unknown[] }): SearchHit[] {
  return (res.quotes ?? [])
    .filter((q) => {
      const r = q as Record<string, unknown>;
      return r.quoteType === 'EQUITY' && typeof r.symbol === 'string';
    })
    .map((q) => {
      const r = q as Record<string, unknown>;
      return {
        symbol: String(r.symbol),
        name: String(r.shortname ?? r.longname ?? r.symbol),
        exchange: String(r.exchange ?? ''),
      };
    });
}

/** The Yahoo calls this model makes, bound to one yahoo-finance2 instance. */
export function yahooApi(instance: () => YahooInstance | Promise<YahooInstance>) {
  /**
   * quoteSummary's statement submodules have returned almost nothing since
   * Nov 2024 - the library itself warns about it. fundamentalsTimeSeries is the
   * only working source for statements.
   */
  async function fetchTicker(ticker: string): Promise<RawTicker> {
    const yf = await instance();
    const perModule = await Promise.all(
      STATEMENT_MODULES.map((module) =>
        yf
          .fundamentalsTimeSeries(ticker, { period1: '2015-01-01', module, type: 'annual' })
          .catch(() => [] as RawStatementRow[])
      )
    );

    // Merge the three modules on period end date, newest first.
    const byDate = new Map<string, RawStatementRow>();
    for (const rows of perModule) {
      for (const row of rows as RawStatementRow[]) {
        const key = periodKey(row.date);
        byDate.set(key, { ...(byDate.get(key) ?? {}), ...row, date: key });
      }
    }
    const statements = [...byDate.values()].sort((a, b) => periodKey(b.date).localeCompare(periodKey(a.date)));

    // A raise, a buyback or a cash acquisition since the annual report moves net debt and the share count
    // (MDA.TO 2026: 126m -> 162m shares, C$1.1bn raised). The quarterly balance sheet carries it.
    const quarters = (await yf
      .fundamentalsTimeSeries(ticker, { period1: '2015-01-01', module: 'balance-sheet', type: 'quarterly' })
      .catch(() => [] as RawStatementRow[])) as RawStatementRow[];
    const newest = quarters
      .map((r) => ({ ...r, date: periodKey(r.date) }))
      .sort((a, b) => b.date.localeCompare(a.date))[0];

    const quote = await yf.quoteSummary(ticker, {
      modules: ['price', 'defaultKeyStatistics', 'summaryProfile', 'financialData', 'earningsTrend'],
    });

    return { statements, quote: quote as RawTicker['quote'], ...(newest ? { quarterBalance: newest } : {}) };
  }

  /**
   * Yahoo caps `search` at five quotes whatever `quotesCount` asks for, and which
   * five depends on the caller's region. A bare "woolworths" from the default
   * region spends them on Frankfurt, Hamburg and Chi-X lines; from an AU region it
   * returns WOW.AX. Neither call alone is enough, so both run and merge.
   *
   * Two requests per keystroke-debounce is a real cost, but the alternative is an
   * Australian user searching an Australian company by name and not finding it -
   * which is the single most likely first interaction with this site.
   */
  async function searchTickers(query: string): Promise<SearchHit[]> {
    const yf = await instance();
    const [primary, auRegion] = await Promise.all([
      yf.search(query, { quotesCount: 25, newsCount: 0 }).catch(() => ({ quotes: [] })),
      yf
        .search(query, { quotesCount: 25, newsCount: 0, region: 'AU', lang: 'en-AU' } as never)
        .catch(() => ({ quotes: [] })),
    ]);

    // Dedupe on symbol, keeping first-seen order so the primary region still leads.
    const seen = new Map<string, SearchHit>();
    for (const hit of [...toHits(primary), ...toHits(auRegion)]) {
      if (!seen.has(hit.symbol)) seen.set(hit.symbol, hit);
    }
    return [...seen.values()];
  }

  /** Spot FX. Returns null when the pair cannot be resolved. */
  async function fetchFxRate(from: string, to: string): Promise<number | null> {
    if (from === to) return 1;
    try {
      const q = await (await instance()).quote(`${from}${to}=X`);
      const price = (q as { regularMarketPrice?: number }).regularMarketPrice;
      return typeof price === 'number' ? price : null;
    } catch {
      return null;
    }
  }

  /** US 10-year Treasury yield as a decimal. ^TNX quotes in percent. */
  async function fetchUsTenYear(): Promise<{ rate: number; asOf: string | null } | null> {
    try {
      const q = await (await instance()).quote('^TNX');
      const { regularMarketPrice: price, regularMarketTime: at } =
        q as { regularMarketPrice?: number; regularMarketTime?: Date | string | number };
      if (typeof price !== 'number') return null;
      return { rate: price / 100, asOf: isoDay(at) };
    } catch {
      return null;
    }
  }

  return { fetchTicker, searchTickers, fetchFxRate, fetchUsTenYear };
}

let nodeInstance: YahooInstance | null = null;
// v4 requires instantiation. The v2 default-export-as-object pattern throws.
const nodeApi = yahooApi(() => (nodeInstance ??= new YahooFinance({ suppressNotices: ['yahooSurvey'] })));

export const { fetchTicker, searchTickers, fetchFxRate, fetchUsTenYear } = nodeApi;
