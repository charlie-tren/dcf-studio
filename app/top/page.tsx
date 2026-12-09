import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Link from 'next/link';

export const metadata = {
  title: 'Top 50 - DCF Studio',
  description: 'The 50 listed companies trading furthest below their DCF value, revalued daily.',
};

type Published = {
  as_of: string;
  published: number;
  ratios: Record<string, number>;
  names?: Record<string, string>;
  debt_heavy?: string[];
};

const N = 50;

export default function Top() {
  const data: Published = JSON.parse(readFileSync(join(process.cwd(), 'public', 'valuations.json'), 'utf8'));
  const heavy = new Set(data.debt_heavy);
  const rows = Object.entries(data.ratios)
    .filter(([t]) => !heavy.has(t))
    .sort((a, b) => b[1] - a[1])
    .slice(0, N);
  const asOf = data.as_of.split('-').reverse().join('/');

  return (
    <main className="mx-auto max-w-3xl px-6 py-16">
      <h1 className="text-3xl font-semibold tracking-tight text-white">Top 50</h1>
      <p className="mt-3 leading-relaxed text-[var(--text-dim)]">
        The {N} companies trading furthest below this model&apos;s value, out of {data.published} ASX
        and US companies valued on {asOf}.
      </p>

      <div className="mt-8 overflow-x-auto scroll-subtle rounded-lg border border-[var(--border)]">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-[var(--text-faint)]">
              <th className="px-4 py-2.5 font-normal">#</th>
              <th className="px-4 py-2.5 font-normal">Company</th>
              <th className="px-4 py-2.5 font-normal text-right">Value vs Price</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([ticker, ratio], i) => (
              <tr key={ticker} className="border-t border-[var(--border)]">
                <td className="nums px-4 py-2.5 text-[var(--text-faint)]">{i + 1}</td>
                <td className="max-w-0 w-full">
                  <Link href={`/${ticker}`} className="flex items-baseline gap-2 px-4 py-2.5 hover:text-[var(--accent)]">
                    <span className="truncate text-[var(--text)]">{data.names?.[ticker] ?? ticker}</span>
                    {data.names?.[ticker] && (
                      <span className="flex-none text-xs text-[var(--text-faint)]">{ticker}</span>
                    )}
                  </Link>
                </td>
                <td className="nums px-4 py-2.5 text-right whitespace-nowrap text-[var(--text)]">
                  +{Math.round((ratio - 1) * 100)}%
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}
