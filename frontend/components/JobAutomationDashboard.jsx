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

const ACCEPTED_RESUME_EXTENSIONS = [".pdf", ".doc", ".docx"];
const MAX_RESUME_SIZE_BYTES = 5 * 1024 * 1024;

function safeParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes)) {
    return "";
  }

  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileExtension(fileName) {
  const dotIndex = fileName.lastIndexOf(".");
  return dotIndex === -1 ? "" : fileName.slice(dotIndex).toLowerCase();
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

  const [resumeFile, setResumeFile] = useState(null); // { name, sizeBytes }
  const [resumeId, setResumeId] = useState("");
  const [resumeStatus, setResumeStatus] = useState("idle"); // idle | uploading | uploaded | error
  const [resumeError, setResumeError] = useState("");
  const [isDraggingResume, setIsDraggingResume] = useState(false);
  const resumeInputRef = useRef(null);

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

  const uploadResume = async (file) => {
    setResumeError("");

    if (!file) {
      return;
    }

    const extension = getFileExtension(file.name);
    if (!ACCEPTED_RESUME_EXTENSIONS.includes(extension)) {
      setResumeStatus("error");
      setResumeError("Please upload a PDF, DOC, or DOCX file.");
      return;
    }

    if (file.size > MAX_RESUME_SIZE_BYTES) {
      setResumeStatus("error");
      setResumeError(
        `That file is too large. Max size is ${formatFileSize(MAX_RESUME_SIZE_BYTES)}.`,
      );
      return;
    }

    setResumeFile({ name: file.name, sizeBytes: file.size });
    setResumeStatus("uploading");

    try {
      const body = new FormData();
      body.append("resume", file);

      const response = await fetch(`${API_BASE_URL}/api/upload-resume`, {
        method: "POST",
        body,
      });

      const payload = await response.json().catch(() => null);

      if (!response.ok) {
        throw new Error(payload?.error || "Unable to upload resume.");
      }

      setResumeId(payload.resumeId);
      setResumeStatus("uploaded");
    } catch (uploadError) {
      setResumeStatus("error");
      setResumeError(uploadError.message || "Unable to upload resume.");
    }
  };

  const handleResumeInputChange = (event) => {
    const file = event.target.files?.[0];
    uploadResume(file);
  };

  const handleResumeDrop = (event) => {
    event.preventDefault();
    setIsDraggingResume(false);
    const file = event.dataTransfer.files?.[0];
    uploadResume(file);
  };

  const handleResumeDragOver = (event) => {
    event.preventDefault();
    setIsDraggingResume(true);
  };

  const handleResumeDragLeave = (event) => {
    event.preventDefault();
    setIsDraggingResume(false);
  };

  const clearResume = () => {
    setResumeFile(null);
    setResumeId("");
    setResumeStatus("idle");
    setResumeError("");
    if (resumeInputRef.current) {
      resumeInputRef.current.value = "";
    }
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

    if (!resumeId) {
      setError("Please upload your resume before starting the bot.");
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
        body: JSON.stringify({ ...form, resumeId }),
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

  const busy = isSubmitting || isPending || resumeStatus === "uploading";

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
                <span className="mb-2 block text-sm font-medium text-slate-200">
                  Resume
                </span>

                <input
                  ref={resumeInputRef}
                  type="file"
                  accept=".pdf,.doc,.docx"
                  onChange={handleResumeInputChange}
                  className="hidden"
                  id="resume-upload-input"
                />

                {resumeFile ? (
                  <div className="flex items-center justify-between gap-3 rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-10 w-10 flex-none items-center justify-center rounded-xl bg-cyan-400/10 text-cyan-200">
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          className="h-5 w-5"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M9 12h6m-6 4h6M9 8h1M6 3.75h8.379a1.5 1.5 0 0 1 1.06.44l2.371 2.37a1.5 1.5 0 0 1 .44 1.061V18.5A1.75 1.75 0 0 1 16.5 20.25h-10.5A1.75 1.75 0 0 1 4.25 18.5V5.5A1.75 1.75 0 0 1 6 3.75Z"
                          />
                        </svg>
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-slate-100">
                          {resumeFile.name}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-400">
                          {formatFileSize(resumeFile.sizeBytes)}
                          {resumeStatus === "uploading" && " · Uploading..."}
                          {resumeStatus === "uploaded" && " · Uploaded"}
                          {resumeStatus === "error" && " · Upload failed"}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-none items-center gap-2">
                      {resumeStatus === "uploaded" ? (
                        <span className="rounded-full border border-emerald-400/20 bg-emerald-400/10 px-3 py-1 text-xs font-medium text-emerald-200">
                          Ready
                        </span>
                      ) : null}
                      {resumeStatus === "uploading" ? (
                        <span className="rounded-full border border-white/10 bg-white/5 px-3 py-1 text-xs font-medium text-slate-300">
                          Uploading
                        </span>
                      ) : null}
                      <button
                        type="button"
                        onClick={clearResume}
                        className="rounded-full border border-white/10 bg-white/5 px-3 py-1 text-xs font-medium text-slate-300 transition hover:border-rose-400/40 hover:text-rose-200"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <label
                    htmlFor="resume-upload-input"
                    onDrop={handleResumeDrop}
                    onDragOver={handleResumeDragOver}
                    onDragLeave={handleResumeDragLeave}
                    className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed px-4 py-8 text-center transition ${
                      isDraggingResume
                        ? "border-cyan-400/60 bg-cyan-400/5"
                        : "border-white/15 bg-slate-950/40 hover:border-white/25"
                    }`}
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      className="h-7 w-7 text-slate-400"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M12 16V4m0 0 4 4m-4-4L8 8m-4 8v3.5A1.5 1.5 0 0 0 5.5 21h13a1.5 1.5 0 0 0 1.5-1.5V16"
                      />
                    </svg>
                    <div className="text-sm font-medium text-slate-200">
                      Drop your resume here, or{" "}
                      <span className="text-cyan-300">browse</span>
                    </div>
                    <div className="text-xs text-slate-500">
                      PDF, DOC, or DOCX · up to{" "}
                      {formatFileSize(MAX_RESUME_SIZE_BYTES)}
                    </div>
                  </label>
                )}

                {resumeError ? (
                  <div className="mt-2 text-xs text-rose-300">
                    {resumeError}
                  </div>
                ) : (
                  <div className="mt-2 text-xs text-slate-500">
                    Required. Attached to every application email the bot
                    sends — upload it before starting the bot.
                  </div>
                )}
              </div>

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
                disabled={busy || apiStatus === "offline" || !resumeId}
                title={
                  !resumeId ? "Upload a resume to enable this" : undefined
                }
                className="inline-flex items-center justify-center rounded-2xl bg-gradient-to-r from-cyan-400 via-sky-500 to-indigo-500 px-6 py-3 text-sm font-semibold text-slate-950 shadow-[0_18px_60px_-25px_rgba(34,211,238,0.85)] transition hover:scale-[1.01] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busy ? "Starting bot..." : "Start Automation Bot"}
              </button>
            </div>

            {error ? (
              <div className="mt-5 whitespace-pre-wrap break-words rounded-2xl border border-rose-400/20 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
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
                        <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-slate-200">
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
