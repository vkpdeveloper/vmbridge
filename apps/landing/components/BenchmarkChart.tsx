export type Benchmark = {
  label: string;
  before: string;
  after: string;
  /** The after value as a share of before, from 0 to 1. Shorter is better on every row. */
  share: number;
  gain: string;
};

/**
 * One row per benchmark: the grey track is the old number (100%) and the violet fill is the new
 * one as a share of it, so every row reads the same way whatever its unit. Fills under the
 * smallest visible width still show as a 3px tick. The text under each bar carries the real
 * values, so the chart never depends on colour, and hovering or focusing a row shows the share.
 */
export function BenchmarkChart({ rows }: { rows: Benchmark[] }) {
  return (
    <figure className="rounded-md border border-white/10 bg-card p-4 sm:p-6">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 font-mono text-[12px] text-faint">
        <span className="flex items-center gap-2">
          <span aria-hidden className="h-2 w-4 rounded-sm bg-white/[0.08]" />
          Before (1.1.31)
        </span>
        <span className="flex items-center gap-2">
          <span aria-hidden className="h-2 w-4 rounded-sm bg-primary" />
          After (1.1.33)
        </span>
        <span className="sm:ml-auto">Shorter is better</span>
      </div>
      <ul className="mt-5 space-y-5">
        {rows.map((row) => {
          const percent = row.share * 100;
          return (
            <li key={row.label} tabIndex={0} className="group relative rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
              <div className="text-[15px] text-foreground">{row.label}</div>
              <div className="relative mt-2 h-2.5 rounded-sm bg-white/[0.08]">
                <div className="h-full min-w-[3px] rounded-sm bg-primary" style={{ width: `${percent}%` }} />
                {/* Sits just past the end of the fill, on the track, so it never covers the row's label. */}
                <span
                  style={{ left: `calc(${percent}% + 12px)` }}
                  className="pointer-events-none absolute top-1/2 -translate-y-1/2 rounded bg-white px-2 py-1 font-mono text-[12px] whitespace-nowrap text-black opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
                >
                  Now {formatShare(percent)} of before
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-4 font-mono text-[12px] text-muted-foreground">
                <span>
                  {row.before} <span className="text-faint">→</span> {row.after}
                </span>
                <span className="text-[13px] font-medium text-foreground">{row.gain}</span>
              </div>
            </li>
          );
        })}
      </ul>
    </figure>
  );
}

function formatShare(percent: number) {
  if (percent < 0.01) return "under 0.01%";
  if (percent < 1) return `${percent.toFixed(2)}%`;
  return `${Math.round(percent)}%`;
}
