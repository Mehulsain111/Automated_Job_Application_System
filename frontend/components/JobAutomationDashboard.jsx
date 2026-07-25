"use client";

import {
  useDeferredValue,
  useEffect,
  useRef,
  useState,
  useTransition,
} from "react";

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:4000";

const initialForm = {
  targetJobTitle: "Java Developer",
  coreSkills: "Java\nSpring Boot\nREST APIs\nMicroservices\nSQL",
  linkedinEmail: "",
  linkedinPassword: "",
  gmailAddress: "",
  gmailAppPassword: "",
};

function safeParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function formatClock(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function MetricCard({ label, value }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3 shadow-[0_15px_40px_-25px_rgba(15,23,42,0.85)] backdrop-blur">
      <div className="text-xs uppercase tracking-[0.28em] text-slate-400">
        {label}
      </div>
      <div className="mt-2 text-2xl font-semibold text-white">{value}</div>
    </div>
  );
}

export default function JobAutomationDashboard() {
  const [form, setForm] = useState(initialForm);
  const [jobId, setJobId] = useState("");
  const [phase, setPhase] = useState("idle");
  const [statusLines, setStatusLines] = useState([]);
  const [summary, setSummary] = useState({
    emailsFound: 0,
    emailsSent: 0,
    emailsFailed: 0,
  });
  const [error, setError] = useState("");
  const [apiStatus, setApiStatus] = useState("checking");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isPending, startTransition] = useTransition();
  const eventSourceRef = useRef(null);
  const deferredStatusLines = useDeferredValue(statusLines);

  useEffect(() => {
    let cancelled = false;

    async function checkApiHealth() {
      try {
        const response = await fetch(`${API_BASE_URL}/health`, {
          cache: "no-store",
        });

        if (!response.ok) {
          throw new Error("API health check failed.");
        }

        if (!cancelled) {
          setApiStatus("online");
        }
      } catch {
        if (!cancelled) {
          setApiStatus("offline");
        }
      }
    }

    checkApiHealth();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () => () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
      }
    },
    [],
  );

  const closeEventStream = () => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  };

  const pushStatus = (entry) => {
    startTransition(() => {
      setStatusLines((current) => {
        const next = [
          ...current,
          {
            ...entry,
            timestamp: entry.timestamp || new Date().toISOString(),
          },
        ];

        return next.slice(-12);
      });

      if (entry.phase) {
        setPhase(entry.phase);
      }

      if (entry.counters) {
        setSummary((current) => ({ ...current, ...entry.counters }));
      }
    });
  };

  const openJobStream = (nextJobId) => {
    closeEventStream();

    const stream = new EventSource(
      `${API_BASE_URL}/api/jobs/${nextJobId}/events`,
    );
    eventSourceRef.current = stream;

    stream.onerror = () => {
      if (stream.readyState === EventSource.CLOSED) {
        return;
      }

      setError(
        "Lost connection to the backend job stream. Check that the API is still running.",
      );
      setIsSubmitting(false);
      closeEventStream();
    };

    stream.addEventListener("snapshot", (event) => {
      const payload = safeParseJson(event.data);
      if (!payload) {
        return;
      }

      if (Array.isArray(payload.events)) {
        startTransition(() => {
          setStatusLines(payload.events.slice(-12));
        });
      }

      if (payload.phase) {
        setPhase(payload.phase);
      }

      if (payload.result) {
        setSummary((current) => ({ ...current, ...payload.result }));
      }

      if (payload.error) {
        setError(payload.error);
      }
    });

    stream.addEventListener("status", (event) => {
      const payload = safeParseJson(event.data);
      if (payload) {
        pushStatus(payload);
      }
    });

    stream.addEventListener("complete", (event) => {
      const payload = safeParseJson(event.data);
      const summaryPayload = payload?.summary || {};

      pushStatus({
        type: "complete",
        phase: "complete",
        message: payload?.message || "Automation complete.",
        counters: summaryPayload,
      });
      setIsSubmitting(false);
      closeEventStream();
    });

    stream.addEventListener("failure", (event) => {
      const payload = safeParseJson(event.data);
      const message = payload?.message || "The bot failed to finish.";

      setError(message);
      pushStatus({
        type: "failure",
        phase: "failed",
        message,
      });
      setIsSubmitting(false);
      closeEventStream();
    });
  };

  const handleChange = (field) => (event) => {
    const value = event.target.value;
    setForm((current) => ({ ...current, [field]: value }));
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError("");

    if (apiStatus === "offline") {
      setError(
        `Backend API is unreachable at ${API_BASE_URL}. Start the backend server and try again.`,
      );
      return;
    }

    setIsSubmitting(true);
    setPhase("starting");
    setStatusLines([]);
    setSummary({
      emailsFound: 0,
      emailsSent: 0,
      emailsFailed: 0,
    });

    try {
      const response = await fetch(`${API_BASE_URL}/api/start-bot`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(form),
      });

      const payload = await response.json().catch(() => null);

      if (!response.ok) {
        throw new Error(payload?.error || "Unable to start the bot.");
      }

      setJobId(payload.jobId);
      pushStatus({
        type: "status",
        phase: "queued",
        message: payload.message || "Bot queued.",
      });

      openJobStream(payload.jobId);
    } catch (submitError) {
      setError(submitError.message || "Something went wrong.");
      setIsSubmitting(false);
    }
  };

  const busy = isSubmitting || isPending;

  return (
    <main className="relative min-h-screen overflow-hidden bg-[#020617] text-slate-100">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top_left,_rgba(45,212,191,0.18),_transparent_32%),radial-gradient(circle_at_top_right,_rgba(96,165,250,0.14),_transparent_28%),linear-gradient(180deg,_rgba(15,23,42,0.94),_rgba(2,6,23,1))]" />
      <div className="pointer-events-none absolute inset-x-0 top-0 h-64 bg-[linear-gradient(90deg,rgba(16,185,129,0.18),rgba(59,130,246,0.18),rgba(168,85,247,0.12))] blur-3xl" />

      <section className="relative mx-auto flex min-h-screen w-full max-w-7xl flex-col px-4 py-8 sm:px-6 lg:px-8">
        <div className="mb-8 flex items-center justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-4 py-1 text-xs font-medium uppercase tracking-[0.3em] text-cyan-200/90">
              Live job-application automation
            </div>
            <div
              className={`mt-3 inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ${
                apiStatus === "online"
                  ? "border border-emerald-400/20 bg-emerald-400/10 text-emerald-200"
                  : apiStatus === "offline"
                    ? "border border-rose-400/20 bg-rose-500/10 text-rose-200"
                    : "border border-white/10 bg-white/5 text-slate-300"
              }`}
            >
              API {apiStatus}
            </div>
            <h1 className="mt-4 max-w-3xl text-4xl font-semibold tracking-tight text-white sm:text-5xl">
              Control the LinkedIn scrape, AI email draft, and Gmail send from a
              single dashboard.
            </h1>
            <p className="mt-4 max-w-2xl text-sm leading-6 text-slate-300 sm:text-base">
              Enter the exact target role and core skills you want the model to
              use, then trigger the bot. Your credentials are posted to the API
              only for the run and never persisted in the browser.
            </p>
          </div>

          <div className="hidden rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-right shadow-[0_15px_40px_-25px_rgba(15,23,42,0.85)] backdrop-blur lg:block">
            <div className="text-xs uppercase tracking-[0.3em] text-slate-400">
              Current Phase
            </div>
            <div className="mt-1 text-lg font-semibold text-white">{phase}</div>
            <div className="mt-1 text-xs text-slate-400">
              Job ID: {jobId || "waiting to start"}
            </div>
          </div>
        </div>

        <div className="grid flex-1 gap-6 lg:grid-cols-[minmax(0,1.45fr)_minmax(320px,0.85fr)]">
          <form
            onSubmit={handleSubmit}
            className="rounded-[28px] border border-white/10 bg-white/[0.06] p-6 shadow-[0_30px_120px_-50px_rgba(15,23,42,0.9)] backdrop-blur-xl sm:p-8"
          >
            <div className="grid gap-6 md:grid-cols-2">
              <label className="md:col-span-2">
                <span className="mb-2 block text-sm font-medium text-slate-200">
                  Target Job Title
                </span>
                <input
                  type="text"
                  required
                  value={form.targetJobTitle}
                  onChange={handleChange("targetJobTitle")}
                  placeholder="Java Developer"
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20"
                />
              </label>

              <label className="md:col-span-2">
                <span className="mb-2 block text-sm font-medium text-slate-200">
                  My Core Skills
                </span>
                <textarea
                  rows={6}
                  required
                  value={form.coreSkills}
                  onChange={handleChange("coreSkills")}
                  placeholder="Java, Spring Boot, Node.js, REST APIs, SQL..."
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20"
                />
              </label>

              <div className="md:col-span-2">
                <div className="mb-2 text-sm font-medium text-slate-200">
                  Credentials
                </div>
              </div>

              <label>
                <span className="mb-2 block text-sm text-slate-300">
                  LinkedIn Email
                </span>
                <input
                  type="email"
                  required
                  autoComplete="off"
                  value={form.linkedinEmail}
                  onChange={handleChange("linkedinEmail")}
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20"
                />
              </label>

              <label>
                <span className="mb-2 block text-sm text-slate-300">
                  LinkedIn Password
                </span>
                <input
                  type="text"
                  required
                  autoComplete="off"
                  value={form.linkedinPassword}
                  onChange={handleChange("linkedinPassword")}
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20"
                />
              </label>

              <label>
                <span className="mb-2 block text-sm text-slate-300">
                  Gmail Address
                </span>
                <input
                  type="email"
                  required
                  autoComplete="off"
                  value={form.gmailAddress}
                  onChange={handleChange("gmailAddress")}
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20"
                />
              </label>

              <label>
                <span className="mb-2 block text-sm text-slate-300">
                  Gmail App Password
                </span>
                <input
                  type="text"
                  required
                  autoComplete="off"
                  value={form.gmailAppPassword}
                  onChange={handleChange("gmailAppPassword")}
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20"
                />
              </label>
            </div>

            <div className="mt-6 flex flex-col gap-4 border-t border-white/10 pt-6 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-sm text-slate-400">
                The backend forwards the exact skills text into the OpenAI prompt
                so the generated email reflects the user input verbatim.
              </div>

              <button
                type="submit"
                disabled={busy || apiStatus === "offline"}
                className="inline-flex items-center justify-center rounded-2xl bg-gradient-to-r from-cyan-400 via-sky-500 to-indigo-500 px-6 py-3 text-sm font-semibold text-slate-950 shadow-[0_18px_60px_-25px_rgba(34,211,238,0.85)] transition hover:scale-[1.01] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busy ? "Starting bot..." : "Start Automation Bot"}
              </button>
            </div>

            {error ? (
              <div className="mt-5 rounded-2xl border border-rose-400/20 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
                {error}
              </div>
            ) : null}
          </form>

          <aside className="flex flex-col gap-6">
            <div className="grid grid-cols-3 gap-3">
              <MetricCard label="Emails found" value={summary.emailsFound} />
              <MetricCard label="Emails sent" value={summary.emailsSent} />
              <MetricCard label="Failed" value={summary.emailsFailed} />
            </div>

            <section className="flex min-h-[480px] flex-1 flex-col rounded-[28px] border border-white/10 bg-slate-950/60 p-5 shadow-[0_30px_120px_-50px_rgba(15,23,42,0.85)] backdrop-blur-xl">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-white">
                    Live status
                  </h2>
                  <p className="mt-1 text-sm text-slate-400">
                    Streaming updates from the backend job runner.
                  </p>
                </div>

                <div className="rounded-full border border-emerald-400/20 bg-emerald-400/10 px-3 py-1 text-xs font-medium uppercase tracking-[0.3em] text-emerald-200">
                  {phase}
                </div>
              </div>

              <div className="mt-5 grid grid-cols-2 gap-3 text-sm text-slate-300">
                <div className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
                  <div className="text-xs uppercase tracking-[0.24em] text-slate-500">
                    Job
                  </div>
                  <div className="mt-2 break-all font-medium text-white">
                    {jobId || "not started"}
                  </div>
                </div>
                <div className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
                  <div className="text-xs uppercase tracking-[0.24em] text-slate-500">
                    State
                  </div>
                  <div className="mt-2 font-medium text-white">
                    {isSubmitting ? "Running" : "Idle"}
                  </div>
                </div>
              </div>

              <div className="mt-5 flex-1 overflow-hidden rounded-3xl border border-white/10 bg-[#020617]">
                <div className="border-b border-white/10 px-4 py-3 text-xs uppercase tracking-[0.3em] text-slate-500">
                  Console
                </div>

                <div className="max-h-[360px] space-y-3 overflow-y-auto p-4">
                  {deferredStatusLines.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-white/10 bg-white/5 px-4 py-8 text-center text-sm text-slate-500">
                      Start the bot to see LinkedIn scraping, email generation,
                      and send progress here.
                    </div>
                  ) : (
                    deferredStatusLines.map((entry, index) => (
                      <div
                        key={`${entry.timestamp || index}-${index}`}
                        className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold uppercase tracking-[0.28em] text-cyan-200">
                            {entry.phase || entry.type || "status"}
                          </span>
                          <span className="text-[11px] text-slate-500">
                            {formatClock(entry.timestamp)}
                          </span>
                        </div>
                        <div className="mt-2 text-sm leading-6 text-slate-200">
                          {entry.message}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </section>
          </aside>
        </div>
      </section>
    </main>
  );
}
