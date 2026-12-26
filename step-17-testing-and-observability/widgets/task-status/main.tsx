import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "./task-status.css";
import { useWidget } from "../shared/useWidget";

// The TaskStatus widget (step 14, prompt 5): the progress of a sales report, and then the report.
// Shown with generate_sales_report, start_sales_report and get_report_status.
//
// It follows the report by itself: it asks get_report_status through the host (app.callServerTool),
// with the user's own token, so the server checks the company and the person every time. A widget can't
// call tasks/get, because the task belongs to the host. Both read the same row, so they always agree.
//
// How the first news arrives depends on the client:
// - Without Tasks, the tool answers at once with a run ID, and the widget follows that run.
// - With Tasks, the host may pass on a result only when the task is finished. Until then the widget
//   knows only the months that were asked for, so it looks for the user's latest report over them.

type Result = {
  orders: number;
  revenue: number;
  averageOrderValue: number;
  months: { month: string; orders: number; revenue: number }[];
  topProducts: { product: string; units: number; revenue: number }[];
  topCustomers: { customer: string; city: string; orders: number; revenue: number }[];
};
type Report = {
  runId: string;
  from: string;
  to: string;
  status: "running" | "waiting" | "ready" | "published" | "refused" | "expired" | "failed" | "cancelled";
  currentStep: string;
  statusReason: string | null;
  startedAt: string;
  stalled: boolean;
  result: Result | null;
};
// What the three tools return: a report's status, the run ID of a new one, or the size of a big one
// that hasn't been started.
type ToolData = { report?: Report | null; runId?: string; status?: string; months?: number; orders?: number };

// Quick at first, then slower, and then only when asked. An open chat must not keep the database busy
// all day for a report that waits for somebody.
const QUICK_MS = 5_000;
const SLOW_MS = 30_000;
const QUICK_UNTIL_MS = 2 * 60_000;
const STOP_AFTER_MS = 15 * 60_000;

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat();

const LABELS: Record<Report["status"], string> = {
  running: "Being built",
  waiting: "Waiting for a yes",
  ready: "Built, waiting for an admin to approve it",
  published: "Published",
  refused: "Stopped",
  expired: "Not approved in time",
  failed: "Failed",
  cancelled: "Cancelled",
};

const isGoing = (report: Report) => !report.stalled && (report.status === "running" || report.status === "waiting");

// "Reading orders, page 2 of 5" is one page done out of five. The other steps are short and come last.
function percentDone(step: string): number {
  const pages = /page (\d+) of (\d+)/.exec(step);
  if (pages) return Math.round(((Number(pages[1]) - 1) / Number(pages[2])) * 90);
  return step === "Starting" ? 0 : 90;
}

function TaskStatus() {
  const { app, data, input, error } = useWidget<ToolData>("TaskStatus");
  const [report, setReport] = useState<Report | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  // Counts up to start following again.
  const [round, setRound] = useState(0);
  const openedAt = useRef(Date.now());

  const runId = data?.report?.runId ?? data?.runId ?? null;
  const asked = typeof input?.from === "string" && typeof input.to === "string" ? { from: input.from, to: input.to } : null;
  const known = data?.report ?? null;
  // Nothing to follow: the tool only stated the size of a big report, or the user has no reports.
  const nothingStarted = data !== null && runId === null;

  useEffect(() => {
    if (known) setReport(known);
  }, [known]);

  useEffect(() => {
    if (!app || nothingStarted || (!runId && !asked)) return;
    if (known && !isGoing(known) && round === 0) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const began = Date.now();
    let sawItGoing = false;
    setPaused(false);

    async function check() {
      try {
        const result = await app!.callServerTool({ name: "get_report_status", arguments: runId ? { runId } : {} });
        if (stopped) return;
        const next = (result.structuredContent as ToolData | undefined)?.report;
        const text = result.content?.find((part) => part.type === "text");
        if (result.isError) setProblem(text && "text" in text ? text.text : "Couldn't check the report.");
        else if (next && (runId || isTheOneAskedFor(next))) {
          setProblem(null);
          setReport(next);
          if (!isGoing(next)) {
            // Tell the model once, so the conversation can carry on from the numbers. A host that
            // doesn't support this ignores it.
            if (sawItGoing && text && "text" in text) app!.updateModelContext({ content: [{ type: "text", text: text.text }] }).catch(() => {});
            return;
          }
          sawItGoing = true;
        }
      } catch {
        if (stopped) return;
        setProblem("Couldn't reach the server. The report carries on, and this will check again.");
      }
      const elapsed = Date.now() - began;
      if (elapsed > STOP_AFTER_MS) setPaused(true);
      else timer = setTimeout(check, elapsed < QUICK_UNTIL_MS ? QUICK_MS : SLOW_MS);
    }

    // The latest report could be an older one: it must cover the same months and be new. A minute's
    // room, because the server's clock and this one can differ.
    function isTheOneAskedFor(latest: Report): boolean {
      return latest.from.startsWith(asked!.from) && latest.to.startsWith(asked!.to) && Date.parse(latest.startedAt) > openedAt.current - 60_000;
    }

    timer = setTimeout(check, round > 0 ? 0 : 2_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [app, runId, asked?.from, asked?.to, known, nothingStarted, round]);

  if (error) return <p className="sr-error" role="alert">{error}</p>;
  if (nothingStarted) {
    return data?.status === "needs_confirmation" ? (
      <p>
        This report would cover {count.format(data.months ?? 0)} months and {count.format(data.orders ?? 0)} orders. It has not been started. Say yes in the chat to build it.
      </p>
    ) : (
      <p className="sr-muted">You haven't started any sales reports yet.</p>
    );
  }
  if (!report) {
    return (
      <section className="task" aria-label="Sales report">
        <h1>Sales report</h1>
        <p className="sr-muted" role="status">Starting…</p>
        {problem && <p className="sr-error" role="alert">{problem}</p>}
      </section>
    );
  }

  const going = isGoing(report);
  const months = [report.from.slice(0, 7), report.to.slice(0, 7)];
  const percent = percentDone(report.currentStep);
  return (
    <section className="task" aria-label="Sales report">
      <header>
        <h1>Sales report</h1>
        <p className="sr-muted">{months[0] === months[1] ? months[0] : `${months[0]} to ${months[1]}`}</p>
      </header>

      <p className="task-status" role="status">
        <strong>{report.stalled ? "Stopped by itself" : LABELS[report.status]}</strong>
        {report.status === "running" && !report.stalled && <span className="sr-muted"> · {report.currentStep}</span>}
      </p>
      {report.status === "running" && !report.stalled && (
        <div className="task-track" role="progressbar" aria-label="Progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <span className="task-fill" style={{ width: `${Math.max(percent, 3)}%` }} />
        </div>
      )}
      {report.status === "waiting" && <p className="sr-muted">It covers more than a year, so the person who started it must confirm it first.</p>}
      {report.stalled && <p>It will not finish. Start a new one in the chat.</p>}
      {report.statusReason && <p>{report.statusReason}</p>}

      {report.result && <Numbers result={report.result} />}

      {problem && <p className="sr-error" role="alert">{problem}</p>}
      {((paused && going) || report.status === "ready") && (
        <button type="button" disabled={!app} onClick={() => setRound(round + 1)}>
          Check again
        </button>
      )}
    </section>
  );
}

function Numbers({ result }: { result: Result }) {
  if (result.orders === 0) return <p className="sr-muted">There were no sales in this period.</p>;
  const largest = Math.max(...result.months.map((m) => m.revenue), 0);
  return (
    <>
      <dl className="task-totals">
        <div><dt>Orders</dt><dd>{count.format(result.orders)}</dd></div>
        <div><dt>Revenue</dt><dd>{money.format(result.revenue)}</dd></div>
        <div><dt>Average order</dt><dd>{money.format(result.averageOrderValue)}</dd></div>
      </dl>
      <h2>By month</h2>
      <ol className="task-months">
        {result.months.map((m) => (
          <li key={m.month}>
            <span>{m.month}</span>
            <span className="task-track" aria-hidden="true">
              <span className="task-fill" style={{ width: `${largest > 0 ? (m.revenue / largest) * 100 : 0}%` }} />
            </span>
            <span className="task-number">{money.format(m.revenue)}</span>
          </li>
        ))}
      </ol>
      <div className="task-tops">
        <Top title="Top products" rows={result.topProducts.map((p) => ({ name: p.product, revenue: p.revenue }))} />
        <Top title="Top customers" rows={result.topCustomers.map((c) => ({ name: `${c.customer} (${c.city})`, revenue: c.revenue }))} />
      </div>
    </>
  );
}

function Top({ title, rows }: { title: string; rows: { name: string; revenue: number }[] }) {
  return (
    <div>
      <h2>{title}</h2>
      <ol>
        {rows.slice(0, 5).map((row, i) => (
          // Two rows can have the same name, so the key is the position.
          <li key={i}>
            <span>{row.name}</span>
            <span className="task-number">{money.format(row.revenue)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
