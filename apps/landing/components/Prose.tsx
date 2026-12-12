import { CopyButton } from "@/components/CopyButton";

/** Inline code, command blocks, bullet lists and tables shared by the docs and the blog. */

export function Code({ children }: { children: string }) {
  return <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[0.85em] text-foreground">{children}</code>;
}

export function Block({ children }: { children: string }) {
  return (
    <div className="relative rounded-md bg-card">
      {/* Long lines wrap rather than scroll sideways; the copy button still copies the exact text. */}
      <pre className="p-4 pr-12 font-mono text-[13px] leading-6 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{children}</pre>
      <CopyButton text={children} className="absolute top-2 right-2" />
    </div>
  );
}

export function List({ items }: { items: React.ReactNode[] }) {
  return (
    <ul className="space-y-2">
      {items.map((item, i) => (
        <li key={i} className="flex gap-3">
          <span aria-hidden className="mt-[13px] h-px w-2.5 shrink-0 bg-white/30" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * From sm a plain table. Below sm each row stacks into a block, the first cell as its
 * title and every other cell under its column name, so a phone never scrolls sideways.
 * The wrapper still scrolls as a quiet fallback if a wide row ever outgrows the column.
 */
export function Table({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  return (
    <div className="scrollbar-quiet overflow-x-auto rounded-md border border-white/10">
      <table className="w-full text-left text-sm max-sm:block sm:min-w-[560px]">
        <thead className="bg-card max-sm:hidden">
          <tr>
            {head.map((cell, i) => (
              <th key={i} className="px-4 py-2.5 font-mono text-[12px] font-normal text-faint">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-white/10 max-sm:block">
          {rows.map((row, i) => (
            <tr key={i} className="max-sm:block max-sm:px-4 max-sm:py-3">
              {row.map((cell, j) => (
                <td
                  key={j}
                  data-label={head[j]}
                  className={`px-4 py-2.5 align-top max-sm:block max-sm:p-0 ${j === 0 ? "text-foreground" : "max-sm:mt-2 max-sm:before:block max-sm:before:font-mono max-sm:before:text-[12px] max-sm:before:text-faint max-sm:before:content-[attr(data-label)]"}`}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
