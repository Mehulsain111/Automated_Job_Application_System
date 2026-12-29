"use client";

import {
  useDeferredValue,
  useEffect,
  useRef,
  useState,
  useTransition,
} from "react";

const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:4000"
).replace(/\/+$/, "");

const initialForm = {
  targetJobTitle: "Java Developer",
  coreSkills: "Java\nSpring Boot\nREST APIs\nMicroservices\nSQL",
  linkedinEmail: "",
  linkedinPassword: "",
  gmailAddress: "",
  gmailAppPassword: "",
  applicantName: "",
  applicantPhone: "",
  applicantLinkedIn: "",
  tone: "formal",
  dailyLimit: 20,
  delayMs: 30000,
  blocklist: "",
  requireApproval: true,
  dryRun: true,
};

const APPLICATION_STATUSES = [
  "Draft", "PendingApproval", "Approved", "Sent", "Failed",
  "Replied", "Interview", "Rejected", "Offer", "Discarded",
];
const INPUT_CLASS =
  "w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20";
const TABS = [
  ["run", "Run Bot"],
  ["tracker", "Tracker"],
  ["drafts", "Draft Approval"],
  ["match", "Match Score"],
  ["analytics", "Analytics"],
];

function SkillChip({ label, tone }) {
  return (
    <span className={`rounded-full border px-2.5 py-1 text-xs ${
      tone === "good"
        ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-200"
        : "border-rose-400/30 bg-rose-500/10 text-rose-200"
    }`}>{label}</span>
  );
}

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
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function MetricCard({ label, value }) {
  return (
    <div className="flex flex-col justify-between rounded-2xl border border-white/10 bg-white/5 px-4 py-3 shadow-[0_15px_40px_-25px_rgba(15,23,42,0.85)] backdrop-blur">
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
    emailsSkipped: 0,
    draftsPendingApproval: 0,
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
  const resumeUploadTokenRef = useRef(0);

  // --- v2.0: tracker / drafts / match / analytics state -------------------
  const [activeTab, setActiveTab] = useState("run");
  const [applications, setApplications] = useState([]);
  const [stats, setStats] = useState(null);
  const [trackerQ, setTrackerQ] = useState("");
  const [trackerStatus, setTrackerStatus] = useState("");
  const [trackerCompany, setTrackerCompany] = useState("");
  const [panelError, setPanelError] = useState("");
  const [panelMessage, setPanelMessage] = useState("");
  const [notesDraft, setNotesDraft] = useState({});
  const [draftEdits, setDraftEdits] = useState({});
  const [approveGmail, setApproveGmail] = useState({ gmailUser: "", gmailAppPassword: "" });
  const [draftGen, setDraftGen] = useState({ company: "", recipientEmail: "", jobDescription: "" });
  const [manualForm, setManualForm] = useState({ company: "", role: "", recipientEmail: "" });
  const [matchForm, setMatchForm] = useState({ resumeText: "", jobDescription: "" });
  const [matchResult, setMatchResult] = useState(null);
  const [busyAction, setBusyAction] = useState("");

  const api = async (path, options = {}) => {
    const response = await fetch(`${API_BASE_URL}${path}`, {
      headers: { "Content-Type": "application/json" },
      ...options,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error || `Request failed (${response.status}).`);
    return payload;
  };

  const refreshTracker = async (overrides = {}) => {
    const q = overrides.q ?? trackerQ;
    const status = overrides.status ?? trackerStatus;
    const company = overrides.company ?? trackerCompany;
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    if (company) params.set("company", company);
    try {
      const [list, statsPayload] = await Promise.all([
        api(`/api/applications?${params.toString()}`),
        api("/api/applications/stats"),
      ]);
      setApplications(list.applications || []);
      setStats(statsPayload);
    } catch (refreshError) {
      setPanelError(refreshError.message);
    }
  };

  useEffect(() => {
    refreshTracker({ q: "", status: "", company: "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runPanelAction = async (label, action, successMessage) => {
    setPanelError(""); setPanelMessage(""); setBusyAction(label);
    try {
      await action();
      if (successMessage) setPanelMessage(successMessage);
      await refreshTracker();
    } catch (actionError) {
      setPanelError(actionError.message);
    } finally {
      setBusyAction("");
    }
  };

  const patchApplication = (id, patch, message) =>
    runPanelAction(`patch-${id}`, () =>
      api(`/api/applications/${id}`, { method: "PATCH", body: JSON.stringify(patch) }), message);

  const deleteApplication = (app) => {
    if (!window.confirm(`Delete application for ${app.role || "role"} at ${app.company || "company"}?`)) return;
    runPanelAction(`delete-${app.id}`, () =>
      api(`/api/applications/${app.id}`, { method: "DELETE" }), "Application deleted.");
  };

  const createManualApplication = (event) => {
    event.preventDefault();
    runPanelAction("manual", async () => {
      await api("/api/applications", { method: "POST", body: JSON.stringify({ ...manualForm, status: "Draft" }) });
      setManualForm({ company: "", role: "", recipientEmail: "" });
    }, "Application added to the tracker.");
  };

  const generateDraft = (event) => {
    event.preventDefault();
    runPanelAction("generate-draft", async () => {
      await api("/api/drafts/generate", {
        method: "POST",
        body: JSON.stringify({
          applicantName: form.applicantName,
          applicantPhone: form.applicantPhone,
          applicantLinkedIn: form.applicantLinkedIn,
          coreSkills: form.coreSkills,
          jobTitle: form.targetJobTitle,
          company: draftGen.company,
          recipientEmail: draftGen.recipientEmail,
          jobDescription: draftGen.jobDescription,
          tone: form.tone,
        }),
      });
      setDraftGen({ company: "", recipientEmail: "", jobDescription: "" });
    }, "Draft generated and stored as PendingApproval — nothing was sent.");
  };

  const approveDraft = (app) => {
    const edits = draftEdits[app.id] || {};
    runPanelAction(`approve-${app.id}`, async () => {
      if (edits.subject !== undefined || edits.body !== undefined) {
        await api(`/api/applications/${app.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            subject: edits.subject ?? app.subject,
            body: edits.body ?? app.body,
          }),
        });
      }
      await api(`/api/applications/${app.id}/approve`, {
        method: "POST",
        body: JSON.stringify({
          gmailUser: approveGmail.gmailUser || form.gmailAddress,
          gmailAppPassword: approveGmail.gmailAppPassword || form.gmailAppPassword,
          applicantName: form.applicantName,
          ...(resumeId ? { resumeId } : {}),
        }),
      });
    }, `Application sent to ${app.recipientEmail}.`);
  };

  const discardDraft = (app) =>
    runPanelAction(`discard-${app.id}`, () =>
      api(`/api/applications/${app.id}/reject-draft`, { method: "POST", body: "{}" }),
      "Draft discarded.");

  const runMatchScore = (event) => {
    event.preventDefault();
    setPanelError(""); setBusyAction("match");
    api("/api/match-score", {
      method: "POST",
      body: JSON.stringify({
        resumeText: matchForm.resumeText,
        coreSkills: form.coreSkills,
        jobDescription: matchForm.jobDescription,
        jobTitle: form.targetJobTitle,
      }),
    })
      .then((result) => setMatchResult(result))
      .catch((matchError) => setPanelError(matchError.message))
      .finally(() => setBusyAction(""));
  };

  const pendingDrafts = applications.filter((app) => app.status === "PendingApproval");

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
      // EventSource reconnects automatically and the backend replays a
      // snapshot, so a transient drop is not fatal. Only a permanently
      // closed stream means we lost the job.
      if (stream.readyState !== EventSource.CLOSED) {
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

      if (payload.status === "complete" || payload.status === "failed") {
        setIsSubmitting(false);
        closeEventStream();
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
      refreshTracker({ q: "", status: "", company: "" });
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

    const uploadToken = resumeUploadTokenRef.current + 1;
    resumeUploadTokenRef.current = uploadToken;
    setResumeFile({ name: file.name, sizeBytes: file.size });
    setResumeStatus("uploading");
    setResumeId("");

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

      if (resumeUploadTokenRef.current !== uploadToken) return; // superseded
      setResumeId(payload.resumeId);
      setResumeStatus("uploaded");
    } catch (uploadError) {
      if (resumeUploadTokenRef.current !== uploadToken) return;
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
    resumeUploadTokenRef.current += 1; // invalidate any in-flight upload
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

    if (resumeStatus === "uploading") {
      setError("Please wait for the resume upload to finish.");
      return;
    }
    if (resumeStatus === "error") {
      setError("The resume upload failed. Remove it or upload a valid file.");
      return;
    }

    setIsSubmitting(true);
    setPhase("starting");
    setStatusLines([]);
    setSummary({
      emailsFound: 0,
      emailsSent: 0,
      emailsFailed: 0,
      emailsSkipped: 0,
      draftsPendingApproval: 0,
    });

    try {
      const response = await fetch(`${API_BASE_URL}/api/start-bot`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...form,
          dailyLimit: Number(form.dailyLimit),
          delayMs: Number(form.delayMs),
          requireApproval: Boolean(form.requireApproval),
          dryRun: Boolean(form.dryRun),
          ...(resumeId ? { resumeId } : {}),
        }),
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
    <main className="relative min-h-screen overflow-x-clip bg-[#020617] text-slate-100">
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

        <nav className="mb-6 flex flex-wrap gap-2" aria-label="Dashboard sections">
          {TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setActiveTab(key);
                if (key === "drafts" || key === "analytics") {
                  setTrackerQ(""); setTrackerStatus(""); setTrackerCompany("");
                  refreshTracker({ q: "", status: "", company: "" });
                } else if (key === "tracker") refreshTracker();
              }}
              className={`rounded-full px-5 py-2.5 text-sm font-medium transition ${
                activeTab === key
                  ? "bg-gradient-to-r from-cyan-400 to-sky-500 text-slate-950"
                  : "border border-white/10 bg-white/5 text-slate-300 hover:border-cyan-400/40"
              }`}
            >
              {label}{key === "drafts" && pendingDrafts.length ? ` (${pendingDrafts.length})` : ""}
            </button>
          ))}
          <a href={`${API_BASE_URL}/api/applications/export.csv`} className="rounded-full border border-white/10 bg-white/5 px-5 py-2.5 text-sm font-medium text-slate-300 hover:border-cyan-400/40">Export CSV</a>
        </nav>

        {activeTab === "run" ? (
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
                    Optional, but recommended. Upload a PDF, DOC, or DOCX resume
                    to attach it to every application email. No default resume
                    file is bundled on the server.
                  </div>
                )}
              </div>

              <label>
                <span className="mb-2 block text-sm text-slate-300">Your Name (optional)</span>
                <input type="text" autoComplete="name" value={form.applicantName} onChange={handleChange("applicantName")} placeholder="Used in the email signature"
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20" />
              </label>
              <label>
                <span className="mb-2 block text-sm text-slate-300">Phone (optional)</span>
                <input type="tel" autoComplete="tel" value={form.applicantPhone} onChange={handleChange("applicantPhone")}
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20" />
              </label>
              <label className="md:col-span-2">
                <span className="mb-2 block text-sm text-slate-300">Your LinkedIn Profile URL (optional)</span>
                <input type="url" value={form.applicantLinkedIn} onChange={handleChange("applicantLinkedIn")} placeholder="https://www.linkedin.com/in/your-profile"
                  className="w-full rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3 text-slate-100 outline-none transition focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20" />
              </label>

              <div className="md:col-span-2 rounded-2xl border border-cyan-400/20 bg-cyan-400/5 p-4">
                <div className="text-sm font-medium text-slate-200">Safety &amp; sending controls</div>
                <div className="mt-3 grid gap-4 md:grid-cols-3">
                  <label>
                    <span className="mb-2 block text-sm text-slate-300">Email tone</span>
                    <select value={form.tone} onChange={handleChange("tone")} className={INPUT_CLASS}>
                      <option value="formal">Formal</option>
                      <option value="concise">Concise</option>
                      <option value="enthusiastic">Enthusiastic</option>
                    </select>
                  </label>
                  <label>
                    <span className="mb-2 block text-sm text-slate-300">Daily limit (1–200)</span>
                    <input type="number" min="1" max="200" value={form.dailyLimit} onChange={handleChange("dailyLimit")} className={INPUT_CLASS} />
                  </label>
                  <label>
                    <span className="mb-2 block text-sm text-slate-300">Delay between emails (ms)</span>
                    <input type="number" min="0" max="60000" step="500" value={form.delayMs} onChange={handleChange("delayMs")} className={INPUT_CLASS} />
                  </label>
                </div>
                <label className="mt-4 block">
                  <span className="mb-2 block text-sm text-slate-300">Blocklist (emails, domains or companies — comma separated)</span>
                  <textarea rows={2} value={form.blocklist} onChange={handleChange("blocklist")} placeholder="hr@spam.com, spam-domain.com, CompanyToAvoid" className={INPUT_CLASS} />
                </label>
                <label className="mt-4 flex items-start gap-3 text-sm text-slate-200">
                  <input type="checkbox" checked={Boolean(form.requireApproval)} onChange={(e) => setForm((c) => ({ ...c, requireApproval: e.target.checked }))} className="mt-1 h-4 w-4 accent-cyan-400" />
                  <span><strong>Require approval (human-in-the-loop)</strong> — generate drafts into the Draft Approval panel instead of sending automatically. Duplicates and blocklisted recipients are always skipped.</span>
                </label>
                <label className="mt-3 flex items-start gap-3 text-sm text-slate-200">
                  <input type="checkbox" checked={Boolean(form.dryRun)} onChange={(e) => setForm((c) => ({ ...c, dryRun: e.target.checked }))} className="mt-1 h-4 w-4 accent-cyan-400" />
                  <span><strong>Dry-run mode</strong> — preview and track drafts without sending real emails.</span>
                </label>
              </div>

              <div className="md:col-span-2">
                <div className="mb-2 text-sm font-medium text-slate-200">
                  Credentials
                </div>
                <p className="text-xs text-slate-500">
                  Sent to your local backend only for this run and never stored.
                  Note: LinkedIn prohibits automated login/scraping — use at your own risk.
                </p>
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
                  type="password"
                  required
                  autoComplete="new-password"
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
                  type="password"
                  required
                  autoComplete="new-password"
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
                className="inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-2xl bg-gradient-to-r from-cyan-400 via-sky-500 to-indigo-500 px-6 py-3 text-sm font-semibold text-slate-950 shadow-[0_18px_60px_-25px_rgba(34,211,238,0.85)] transition hover:scale-[1.01] disabled:cursor-not-allowed disabled:opacity-60"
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

          <aside className="flex flex-col gap-6 self-start lg:sticky lg:top-6">
            <div className="grid grid-cols-3 gap-3">
              <MetricCard label="Emails found" value={summary.emailsFound} />
              <MetricCard label="Emails sent" value={summary.emailsSent} />
              <MetricCard label="Failed" value={summary.emailsFailed} />
              <MetricCard label="Skipped (safety)" value={summary.emailsSkipped || 0} />
              <MetricCard label="Drafts pending" value={summary.draftsPendingApproval || 0} />
              <MetricCard label="Tracked total" value={stats?.total ?? 0} />
            </div>

            <section className="flex flex-col rounded-[28px] border border-white/10 bg-slate-950/60 p-5 shadow-[0_30px_120px_-50px_rgba(15,23,42,0.85)] backdrop-blur-xl">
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
        ) : null}

        {panelError ? (
          <div className="mb-4 whitespace-pre-wrap break-words rounded-2xl border border-rose-400/20 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">{panelError}</div>
        ) : null}
        {panelMessage ? (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-emerald-400/20 bg-emerald-400/10 px-4 py-3 text-sm text-emerald-200">
            <span>{panelMessage}</span>
            <button type="button" onClick={() => setPanelMessage("")} aria-label="Dismiss message" className="text-emerald-300/80 hover:text-emerald-100">×</button>
          </div>
        ) : null}

        {activeTab === "tracker" ? (
          <section className="rounded-[28px] border border-white/10 bg-white/[0.06] p-6 backdrop-blur-xl sm:p-8">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-2xl font-semibold text-white">Application Tracker</h2>
              <div className="flex gap-2">
                <button type="button" onClick={() => refreshTracker()} className="rounded-2xl border border-white/10 bg-white/5 px-4 py-2 text-sm text-slate-200">Refresh</button>
                <a href={`${API_BASE_URL}/api/applications/export.csv`} className="rounded-2xl bg-gradient-to-r from-cyan-400 to-sky-500 px-4 py-2 text-sm font-semibold text-slate-950">Export CSV</a>
              </div>
            </div>
            <div className="mt-5 grid gap-3 md:grid-cols-4">
              <input value={trackerQ} onChange={(e) => setTrackerQ(e.target.value)} placeholder="Search company, role, email..." className={INPUT_CLASS} />
              <input value={trackerCompany} onChange={(e) => setTrackerCompany(e.target.value)} placeholder="Filter by company" className={INPUT_CLASS} />
              <select value={trackerStatus} onChange={(e) => setTrackerStatus(e.target.value)} className={INPUT_CLASS}>
                <option value="">All statuses</option>
                {APPLICATION_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
              <button type="button" onClick={() => refreshTracker()} className="rounded-2xl border border-cyan-400/40 bg-cyan-400/10 px-4 py-3 text-sm font-medium text-cyan-200">Apply filters</button>
            </div>
            <form onSubmit={createManualApplication} className="mt-4 grid gap-3 rounded-2xl border border-white/10 bg-slate-950/50 p-4 md:grid-cols-4">
              <input required value={manualForm.company} onChange={(e) => setManualForm({ ...manualForm, company: e.target.value })} placeholder="Company" className={INPUT_CLASS} />
              <input required value={manualForm.role} onChange={(e) => setManualForm({ ...manualForm, role: e.target.value })} placeholder="Role" className={INPUT_CLASS} />
              <input type="email" value={manualForm.recipientEmail} onChange={(e) => setManualForm({ ...manualForm, recipientEmail: e.target.value })} placeholder="Recipient email (optional)" className={INPUT_CLASS} />
              <button type="submit" disabled={busyAction === "manual"} className="rounded-2xl bg-white/10 px-4 py-3 text-sm font-medium text-white disabled:opacity-60">Add manually</button>
            </form>
            <div className="mt-5 space-y-3">
              {applications.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-slate-500">No applications yet. Run the bot, generate a draft, or add one manually.</p>
              ) : applications.map((app) => (
                <article key={app.id} className="rounded-2xl border border-white/10 bg-slate-950/60 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="font-medium text-white">{app.role || "Role"} {app.company ? `at ${app.company}` : ""}</div>
                      <div className="mt-1 text-xs text-slate-400">
                        {app.recipientEmail || "no recipient"} · {app.source} · {app.tone}
                        {app.matchScore !== null && app.matchScore !== undefined ? ` · match ${app.matchScore}%` : ""}
                        {app.attempts ? ` · attempts ${app.attempts}` : ""}
                        {app.sentAt ? ` · sent ${new Date(app.sentAt).toLocaleString()}` : ` · created ${new Date(app.createdAt).toLocaleString()}`}
                      </div>
                      {app.subject ? <div className="mt-1 text-sm text-slate-300">{app.subject}</div> : null}
                      {app.lastError ? <div className="mt-1 text-xs text-rose-300">Last error: {app.lastError}</div> : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <select value={app.status} onChange={(e) => patchApplication(app.id, { status: e.target.value }, "Status updated.")} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-slate-100">
                        {APPLICATION_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                      <button type="button" onClick={() => deleteApplication(app)} className="rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">Delete</button>
                    </div>
                  </div>
                  <div className="mt-3 flex gap-2">
                    <input
                      value={notesDraft[app.id] ?? app.notes ?? ""}
                      onChange={(e) => setNotesDraft({ ...notesDraft, [app.id]: e.target.value })}
                      placeholder="Notes (e.g. recruiter replied, interview on Friday)"
                      className={INPUT_CLASS}
                    />
                    <button type="button" onClick={() => patchApplication(app.id, { notes: notesDraft[app.id] ?? app.notes ?? "" }, "Notes saved.")} className="flex-none rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm text-slate-200">Save notes</button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ) : null}

        {activeTab === "drafts" ? (
          <section className="rounded-[28px] border border-white/10 bg-white/[0.06] p-6 backdrop-blur-xl sm:p-8">
            <h2 className="text-2xl font-semibold text-white">Draft Approval</h2>
            <p className="mt-2 text-sm text-slate-400">Human-in-the-loop: nothing is sent until you review and approve a draft here. Uses the target title, core skills and tone from the Run Bot form.</p>
            <form onSubmit={generateDraft} className="mt-5 grid gap-3 rounded-2xl border border-white/10 bg-slate-950/50 p-4 md:grid-cols-2">
              <input required value={draftGen.company} onChange={(e) => setDraftGen({ ...draftGen, company: e.target.value })} placeholder="Company" className={INPUT_CLASS} />
              <input required type="email" value={draftGen.recipientEmail} onChange={(e) => setDraftGen({ ...draftGen, recipientEmail: e.target.value })} placeholder="Recipient email" className={INPUT_CLASS} />
              <textarea rows={4} value={draftGen.jobDescription} onChange={(e) => setDraftGen({ ...draftGen, jobDescription: e.target.value })} placeholder="Job description (optional, used for match score + personalization)" className={`${INPUT_CLASS} md:col-span-2`} />
              <button type="submit" disabled={busyAction === "generate-draft"} className="rounded-2xl bg-gradient-to-r from-cyan-400 to-sky-500 px-4 py-3 text-sm font-semibold text-slate-950 disabled:opacity-60 md:col-span-2">Generate draft (does not send)</button>
            </form>
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              <label className="text-sm text-slate-300">Gmail address for approval sends
                <input type="email" autoComplete="off" value={approveGmail.gmailUser} onChange={(e) => setApproveGmail({ ...approveGmail, gmailUser: e.target.value })} placeholder={form.gmailAddress || "you@gmail.com"} className={`${INPUT_CLASS} mt-2`} />
              </label>
              <label className="text-sm text-slate-300">Gmail app password
                <input type="password" autoComplete="new-password" value={approveGmail.gmailAppPassword} onChange={(e) => setApproveGmail({ ...approveGmail, gmailAppPassword: e.target.value })} placeholder="App password (never stored)" className={`${INPUT_CLASS} mt-2`} />
              </label>
            </div>
            <div className="mt-5 space-y-4">
              {pendingDrafts.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-slate-500">No drafts awaiting approval. Generate one above, or run the bot with “Require approval” enabled.</p>
              ) : pendingDrafts.map((app) => {
                const edits = draftEdits[app.id] || {};
                return (
                  <article key={app.id} className="rounded-2xl border border-amber-400/20 bg-slate-950/60 p-4">
                    <div className="flex flex-wrap justify-between gap-2">
                      <div className="font-medium text-white">{app.role} at {app.company || "—"} → {app.recipientEmail}</div>
                      <span className="rounded-full border border-amber-400/30 bg-amber-400/10 px-3 py-1 text-xs text-amber-200">PendingApproval{app.matchScore != null ? ` · match ${app.matchScore}%` : ""}</span>
                    </div>
                    {(app.matchedSkills?.length || app.missingSkills?.length) ? (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {(app.matchedSkills || []).map((s) => <SkillChip key={`m-${s}`} label={s} tone="good" />)}
                        {(app.missingSkills || []).map((s) => <SkillChip key={`x-${s}`} label={`missing: ${s}`} tone="bad" />)}
                      </div>
                    ) : null}
                    <input value={edits.subject ?? app.subject ?? ""} onChange={(e) => setDraftEdits({ ...draftEdits, [app.id]: { ...edits, subject: e.target.value } })} className={`${INPUT_CLASS} mt-3`} aria-label="Draft subject" />
                    <textarea rows={13} value={edits.body ?? app.body ?? ""} onChange={(e) => setDraftEdits({ ...draftEdits, [app.id]: { ...edits, body: e.target.value } })} className={`${INPUT_CLASS} mt-3`} aria-label="Draft body" />
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" disabled={busyAction === `approve-${app.id}`} onClick={() => approveDraft(app)} className="rounded-2xl bg-gradient-to-r from-emerald-400 to-teal-500 px-5 py-2.5 text-sm font-semibold text-slate-950 disabled:opacity-60">Approve &amp; send</button>
                      <button type="button" onClick={() => patchApplication(app.id, { subject: edits.subject ?? app.subject, body: edits.body ?? app.body }, "Draft edits saved.")} className="rounded-2xl border border-white/10 bg-white/5 px-4 py-2.5 text-sm text-slate-200">Save edits</button>
                      <button type="button" onClick={() => discardDraft(app)} className="rounded-2xl border border-rose-400/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">Discard</button>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        ) : null}

        {activeTab === "match" ? (
          <section className="rounded-[28px] border border-white/10 bg-white/[0.06] p-6 backdrop-blur-xl sm:p-8">
            <h2 className="text-2xl font-semibold text-white">Match Score</h2>
            <p className="mt-2 text-sm text-slate-400">Transparent keyword/skill scoring (70% skill coverage + 30% keyword coverage) against your core skills from the Run Bot form.</p>
            <form onSubmit={runMatchScore} className="mt-5 grid gap-4 md:grid-cols-2">
              <label className="text-sm text-slate-300">Resume text
                <textarea rows={10} value={matchForm.resumeText} onChange={(e) => setMatchForm({ ...matchForm, resumeText: e.target.value })} placeholder="Paste your resume text..." className={`${INPUT_CLASS} mt-2`} />
              </label>
              <label className="text-sm text-slate-300">Job description
                <textarea rows={10} required value={matchForm.jobDescription} onChange={(e) => setMatchForm({ ...matchForm, jobDescription: e.target.value })} placeholder="Paste the job description..." className={`${INPUT_CLASS} mt-2`} />
              </label>
              <button type="submit" disabled={busyAction === "match"} className="rounded-2xl bg-gradient-to-r from-cyan-400 to-sky-500 px-4 py-3 text-sm font-semibold text-slate-950 disabled:opacity-60 md:col-span-2">Calculate match score</button>
            </form>
            {matchResult ? (
              <div className="mt-6 rounded-2xl border border-white/10 bg-slate-950/60 p-5">
                <div className="flex items-center gap-5">
                  <div className="flex h-24 w-24 flex-none items-center justify-center rounded-full border-4 border-cyan-400/50 text-3xl font-bold text-white">{matchResult.score}%</div>
                  <div className="text-sm leading-6 text-slate-300">
                    <div>Skill score: {matchResult.breakdown.skillScore ?? "n/a"} · Keyword score: {matchResult.breakdown.keywordScore}</div>
                    <div>{matchResult.explanation}</div>
                  </div>
                </div>
                <div className="mt-4">
                  <div className="text-xs uppercase tracking-[0.24em] text-slate-500">Matched skills</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">{matchResult.matchedSkills.length ? matchResult.matchedSkills.map((s) => <SkillChip key={s} label={s} tone="good" />) : <span className="text-sm text-slate-500">None</span>}</div>
                </div>
                <div className="mt-4">
                  <div className="text-xs uppercase tracking-[0.24em] text-slate-500">Missing skills</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">{matchResult.missingSkills.length ? matchResult.missingSkills.map((s) => <SkillChip key={s} label={s} tone="bad" />) : <span className="text-sm text-slate-500">None</span>}</div>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {activeTab === "analytics" ? (
          <section className="rounded-[28px] border border-white/10 bg-white/[0.06] p-6 backdrop-blur-xl sm:p-8">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-2xl font-semibold text-white">Analytics</h2>
              <div className="flex gap-2">
                <button type="button" onClick={() => refreshTracker()} className="rounded-2xl border border-white/10 bg-white/5 px-4 py-2 text-sm text-slate-200">Refresh</button>
                <a href={`${API_BASE_URL}/api/applications/export.csv`} className="rounded-2xl bg-gradient-to-r from-cyan-400 to-sky-500 px-4 py-2 text-sm font-semibold text-slate-950">Export CSV</a>
              </div>
            </div>
            {stats ? (
              <>
                <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4">
                  <MetricCard label="Total applications" value={stats.total} />
                  <MetricCard label="Sent" value={stats.sent} />
                  <MetricCard label="Response rate" value={`${stats.responseRate}%`} />
                  <MetricCard label="Success rate" value={`${stats.successRate}%`} />
                </div>
                <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                  {APPLICATION_STATUSES.map((s) => (
                    <div key={s} className="rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-3">
                      <div className="text-xs uppercase tracking-[0.2em] text-slate-500">{s}</div>
                      <div className="mt-1 text-xl font-semibold text-white">{stats.byStatus[s] ?? 0}</div>
                    </div>
                  ))}
                </div>
                <div className="mt-6 rounded-2xl border border-white/10 bg-slate-950/60 p-5">
                  <h3 className="text-sm font-medium text-slate-200">Applications per day (last 14 days)</h3>
                  <div className="mt-4 flex h-36 items-end gap-1.5">
                    {stats.perDay.map((day) => {
                      const max = Math.max(1, ...stats.perDay.map((d) => Math.max(d.created, d.sent)));
                      return (
                        <div key={day.date} className="flex flex-1 flex-col items-center gap-1" title={`${day.date}: ${day.created} created, ${day.sent} sent`}>
                          <div className="flex w-full items-end justify-center gap-0.5" style={{ height: "112px" }}>
                            <div className="w-2 rounded-t bg-cyan-400/80" style={{ height: `${Math.max(3, (day.created / max) * 112)}px` }} />
                            <div className="w-2 rounded-t bg-emerald-400/80" style={{ height: `${Math.max(3, (day.sent / max) * 112)}px` }} />
                          </div>
                          <div className="text-[9px] text-slate-500">{day.date.slice(5)}</div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-2 text-xs text-slate-500"><span className="text-cyan-300">■</span> created · <span className="text-emerald-300">■</span> sent</div>
                </div>
                <div className="mt-5 grid gap-5 md:grid-cols-2">
                  <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-5">
                    <h3 className="text-sm font-medium text-slate-200">Top companies</h3>
                    <ul className="mt-3 space-y-2 text-sm text-slate-300">
                      {stats.topCompanies.length ? stats.topCompanies.map((c) => <li key={c.name} className="flex justify-between"><span>{c.name}</span><span className="text-slate-500">{c.count}</span></li>) : <li className="text-slate-500">No data yet</li>}
                    </ul>
                  </div>
                  <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-5">
                    <h3 className="text-sm font-medium text-slate-200">Top matched skills</h3>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {stats.topSkills.length ? stats.topSkills.map((s) => <SkillChip key={s.name} label={`${s.name} ×${s.count}`} tone="good" />) : <span className="text-sm text-slate-500">No data yet</span>}
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <p className="mt-5 text-sm text-slate-500">Loading analytics… (is the backend running?)</p>
            )}
          </section>
        ) : null}
      </section>
    </main>
  );
}
