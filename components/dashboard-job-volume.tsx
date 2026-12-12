import Link from "next/link";

/** Current Job counts and matching history links; never financial or action-required measures. */
export default function DashboardJobVolume({ unfinished, completed }: { unfinished: number; completed: number }) {
  const valid = [unfinished, completed].every((value) => Number.isSafeInteger(value) && value >= 0);
  const max = valid ? Math.max(unfinished, completed, 1) : 1;
  const rows = [
    { label: "Unfinished", value: unfinished, color: "bg-froto-blue", href: "/platform/activity?jobView=unfinished#transactions" },
    { label: "Completed", value: completed, color: "bg-froto-green", href: "/platform/activity?jobView=completed#transactions" },
  ];

  return (
    <figure aria-label="Job volume by status" className="rounded-[1.75rem] border border-froto-blue/10 bg-white p-5 shadow-md shadow-froto-navy/5 sm:p-6">
      <figcaption className="text-lg font-semibold text-froto-navy">Job volume by status</figcaption>
      <p className="mt-1 text-sm text-slate-600">Current company business jobs across buying and supplying. Cancelled jobs and guest auctions are excluded. This is not a completion rate, action count or payment measure.</p>
      {valid ? (
        <>
          <ul className="mt-5 space-y-4">
            {rows.map((row) => (
              <li key={row.label} className="space-y-2">
                <Link href={row.href} aria-label={`View ${row.label.toLowerCase()} jobs (${row.value.toLocaleString("en-AU")})`} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-froto-blue">
                  <span className="text-sm font-medium text-froto-blue underline underline-offset-2">{row.label}</span>
                  <span className="text-lg font-semibold tabular-nums text-froto-navy">{row.value.toLocaleString("en-AU")}</span>
                </Link>
                <div aria-hidden="true" className="h-3 overflow-hidden rounded-full bg-slate-100">
                  <div data-job-volume-bar="" className={`h-full rounded-full ${row.color}`} style={{ width: `${row.value / max * 100}%` }} />
                </div>
              </li>
            ))}
          </ul>
          {unfinished === 0 && completed === 0 ? <p className="mt-3 text-sm text-slate-600">No matching business jobs yet.</p> : null}
          <p className="mt-3 text-xs text-slate-500">Bars share one scale. Counts can change between page loads; unfinished includes any status other than completed or cancelled.</p>
        </>
      ) : <p className="mt-4 text-sm text-slate-600">Job counts unavailable.</p>}
    </figure>
  );
}
