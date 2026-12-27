import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { CDPSession } from "playwright-core";
import { outsideBrowserActions } from "./browser-action-deadline";
import { PROFILE_INPUT_LIMITS } from "./browser-control-input";
import { summarizeCpuProfile, TraceCollector, type CpuProfile } from "./browser-profile-summary";
import { recordedString, sourceUrl } from "./diagnostic-redaction";

/** Recording bounds. Durations are wall time from start. */
export const PROFILE_LIMITS = {
  ...PROFILE_INPUT_LIMITS,
  defaultDurationMs: 60_000,
  defaultSamplingIntervalUs: 1_000,
  /** Chrome's trace buffer; recording stops when it is full. */
  traceBufferKb: 32 * 1024,
  /** Raw trace data r5d stores while Chrome delivers it, before the tab filter.
   * Only essential events (ESSENTIAL_EVENTS) may use its last quarter. */
  maxCollectedTraceBytes: 256 * 1024 * 1024,
  /** The saved files. */
  maxTraceBytes: 128 * 1024 * 1024,
  maxCpuProfileBytes: 64 * 1024 * 1024,
  /** A finished recording's result and file stay available this long. */
  retentionMs: 30 * 60_000,
  maxActiveRecordings: 4,
} as const;

/** Chrome DevTools Performance panel categories (as Puppeteer's tracing uses
 * them), without screenshots. */
export const TRACE_CATEGORIES = [
  "devtools.timeline",
  "v8.execute",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "toplevel",
  "blink.console",
  "blink.user_timing",
  "latencyInfo",
  "disabled-by-default-devtools.timeline.stack",
  "disabled-by-default-v8.cpu_profiler",
] as const;

const FILE_PREFIX = ".r5d-profile-";
const RESULT_SUFFIX = ".result.json";
const CDP_CALL_TIMEOUT_MS = 10_000;
const CPU_COLLECT_TIMEOUT_MS = 20_000;
const TRACE_COLLECT_TIMEOUT_MS = 40_000;
/** How long a stop call waits for collection: well within the 60 s action deadline. */
const STOP_WAIT_MS = 40_000;
/** Keys of recorded data that can hold credentials: dropped from traces. */
const DROPPED_KEYS = new Set(["headers", "requestHeaders", "responseHeaders", "cookie", "cookies", "setCookie", "postData", "requestBody", "responseBody", "body"]);
/** Browser-process events a tab's trace keeps; the rest belongs to every tab. */
const BROWSER_PROCESS_EVENTS = new Set([
  "TracingStartedInBrowser",
  "FrameCommittedInBrowser",
  "process_name",
  "process_labels",
  "process_sort_index",
  "process_uptime_seconds",
  "thread_name",
  "thread_sort_index",
]);
/** V8 records one whenever a hot loop in interpreted or baseline code uses up
 * its interrupt budget: a script stuck in a loop emits tens of thousands per
 * second and fills the file. DevTools does not display them, so they are left out. */
const NOISE_EVENTS = new Set(["V8.BytecodeBudgetInterrupt", "V8.BytecodeBudgetInterruptWithStackCheck"]);
/** Events a trace cannot be read without, besides metadata (process and thread
 * names): the frames that place the tab and the JavaScript samples. Chrome
 * delivers events grouped by thread, the samples near the end, so size limits
 * keep room for these and drop other events instead. */
const ESSENTIAL_EVENTS = new Set(["TracingStartedInBrowser", "FrameCommittedInBrowser", "Profile", "ProfileChunk"]);
const ORDINARY_COLLECTED_TRACE_BYTES = (PROFILE_LIMITS.maxCollectedTraceBytes / 4) * 3;

export const PROFILE_PRIVACY =
  "The recording holds this tab's script URLs, function names, timings and page-defined strings such as performance marks. URL query values, credentials and fragments are redacted and response headers removed; it holds no screenshots, request bodies or cookies. Chrome records the tab's renderer process, so another tab of the same site sharing that process can appear.";

type RecordingType = "cpu" | "trace";
type RecordingState = "recording" | "stopping" | "completed" | "failed" | "interrupted";
type StopReason = "agent" | "max_duration" | "buffer_full" | "client_stopped";
type TraceCapture = {
  /** Open while Chrome delivers the trace; -1 once closed. */
  fd: number;
  temporary: string;
  bytes: number;
  dropped: number;
  /** JSON bytes of essential events by process, for the file's size limit. */
  essentialBytes: Map<number, number>;
  percentFull: number;
  collector: TraceCollector;
  complete: Promise<{ dataLossOccurred?: boolean }>;
};
/** What a finished recording keeps, also on disk across client restarts. */
type StoredRecording = {
  recordingId: string;
  tabId: string;
  sessionId?: string;
  type: RecordingType;
  state: RecordingState;
  startedAt: number;
  stoppedAt?: number;
  finishedAt?: number;
  maxDurationMs: number;
  samplingIntervalUs?: number;
  stoppedBy?: StopReason;
  result?: Record<string, unknown>;
  failure?: { code: string; error: string };
  /** Stored file names in the profiler's directory. */
  files: string[];
};
type Recording = StoredRecording & {
  /** The runtime whose connection the recording's session belongs to. */
  owner?: object;
  cdp?: CDPSession;
  timer?: ReturnType<typeof setTimeout>;
  finishing?: Promise<void>;
  trace?: TraceCapture;
};

class ProfileFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function withTimeout<T>(operation: Promise<T>, ms: number, code: string, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProfileFailure(code, message)), ms);
      // It only bounds Chrome's answer: a collection the stopping client gave
      // up on must not keep the process running after it disconnected.
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Release a recording's session without waiting: Playwright's detach first
 * waits on the page's renderer. Chrome ends the session's profiler or
 * trace when it detaches. */
function release(cdp: CDPSession | undefined) {
  if (!cdp) return;
  try {
    void cdp.detach().catch(() => undefined);
  } catch {
    // A replaced connection already closed it.
  }
}

/** Close a trace's collection file once: a reused descriptor number must never be closed. */
function closeCapture(trace: TraceCapture | undefined) {
  if (!trace || trace.fd < 0) return;
  const fd = trace.fd;
  trace.fd = -1;
  try {
    fs.closeSync(fd);
  } catch {
    // Already closed.
  }
}

/** Redact a recorded trace event: URLs in strings lose query values,
 * credentials and fragments; header and cookie fields are removed. */
export function sanitizeTraceEvent(event: Record<string, unknown>): Record<string, unknown> {
  const clean = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") return value.includes(":") ? recordedString(value) : value;
    if (!value || typeof value !== "object") return value;
    if (depth > 32) return "[omitted]";
    if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) if (!DROPPED_KEYS.has(key)) out[key] = clean(item, depth + 1);
    return out;
  };
  return clean(event, 0) as Record<string, unknown>;
}

/** CPU profiles and performance traces of single tabs. One profiler
 * serves the runtimes of every reconnect. A recording in progress ends with
 * its runtime's connection, because Chrome stops it with its session; a
 * finished recording's result stays available for retentionMs, also across a
 * client restart. Files live in the browser downloads directory under hidden
 * names: browser_list_downloads never lists them, and only the recording's
 * session learns their download IDs. */
export class BrowserProfiler {
  private readonly recordings = new Map<string, Recording>();

  constructor(private readonly directory: string) {
    fs.mkdirSync(directory, { recursive: true });
    this.load();
  }

  static capabilities() {
    return {
      supported: true,
      modes: ["start", "stop", "status"],
      types: ["cpu", "trace"],
      durationMs: { default: PROFILE_LIMITS.defaultDurationMs, min: PROFILE_LIMITS.minDurationMs, max: PROFILE_LIMITS.maxDurationMs },
      samplingIntervalUs: {
        default: PROFILE_LIMITS.defaultSamplingIntervalUs,
        min: PROFILE_LIMITS.minSamplingIntervalUs,
        max: PROFILE_LIMITS.maxSamplingIntervalUs,
      },
      traceCategories: [...TRACE_CATEGORIES],
      maxFileBytes: { cpu: PROFILE_LIMITS.maxCpuProfileBytes, trace: PROFILE_LIMITS.maxTraceBytes },
      resultRetentionMs: PROFILE_LIMITS.retentionMs,
      concurrency: "One recording per tab, at most four at once, and one trace at a time in the browser.",
      throttling: "none",
    };
  }

  /** Results of an earlier client process that are still retained. */
  private load() {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.directory).filter((entry) => entry.startsWith(FILE_PREFIX));
    } catch {
      return;
    }
    const kept = new Set<string>();
    for (const entry of entries.filter((name) => name.endsWith(RESULT_SUFFIX))) {
      try {
        const stored = JSON.parse(fs.readFileSync(path.join(this.directory, entry), "utf8")) as StoredRecording;
        if (typeof stored.recordingId !== "string" || entry !== `${FILE_PREFIX}${stored.recordingId}${RESULT_SUFFIX}`) continue;
        if (Date.now() - (stored.finishedAt ?? 0) > PROFILE_LIMITS.retentionMs) continue;
        if (stored.state === "recording" || stored.state === "stopping") continue;
        this.recordings.set(stored.recordingId, { ...stored, files: stored.files.filter((name) => fs.existsSync(path.join(this.directory, name))) });
        kept.add(entry);
        for (const name of stored.files) kept.add(name);
      } catch {
        // An unreadable result is discarded with its files below.
      }
    }
    for (const entry of entries) if (!kept.has(entry)) fs.rmSync(path.join(this.directory, entry), { force: true });
  }

  private persist(recording: Recording) {
    const stored: StoredRecording = {
      recordingId: recording.recordingId,
      tabId: recording.tabId,
      sessionId: recording.sessionId,
      type: recording.type,
      state: recording.state,
      startedAt: recording.startedAt,
      stoppedAt: recording.stoppedAt,
      finishedAt: recording.finishedAt,
      maxDurationMs: recording.maxDurationMs,
      samplingIntervalUs: recording.samplingIntervalUs,
      stoppedBy: recording.stoppedBy,
      result: recording.result,
      failure: recording.failure,
      files: recording.files,
    };
    const target = path.join(this.directory, `${FILE_PREFIX}${recording.recordingId}${RESULT_SUFFIX}`);
    const temporary = `${target}.${crypto.randomUUID()}.next`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(stored), { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, target);
    } catch {
      // The in-memory result still serves this client process.
      fs.rmSync(temporary, { force: true });
    }
  }

  private prune() {
    const now = Date.now();
    for (const [id, recording] of this.recordings) {
      if (recording.finishedAt !== undefined && now - recording.finishedAt > PROFILE_LIMITS.retentionMs) {
        this.removeFiles(recording);
        fs.rmSync(path.join(this.directory, `${FILE_PREFIX}${id}${RESULT_SUFFIX}`), { force: true });
        this.recordings.delete(id);
      }
    }
  }

  private removeFiles(recording: Recording) {
    closeCapture(recording.trace);
    for (const name of recording.files) fs.rmSync(path.join(this.directory, name), { force: true });
    recording.files = [];
  }

  /** How many recordings are under way. */
  get underWay(): number {
    return this.unfinished().length;
  }

  private active(recording: Recording) {
    return recording.state === "recording" || recording.state === "stopping";
  }

  private describe(recording: Recording) {
    const end = recording.stoppedAt ?? (this.active(recording) ? Date.now() : (recording.finishedAt ?? Date.now()));
    return {
      recordingId: recording.recordingId,
      type: recording.type,
      state: recording.state,
      startedAt: new Date(recording.startedAt).toISOString(),
      ...(recording.stoppedAt ? { stoppedAt: new Date(recording.stoppedAt).toISOString() } : {}),
      elapsedMs: Math.max(0, end - recording.startedAt),
      maxDurationMs: recording.maxDurationMs,
      ...(recording.state === "recording" ? { autoStopAt: new Date(recording.startedAt + recording.maxDurationMs).toISOString() } : {}),
      ...(recording.stoppedBy ? { stoppedBy: recording.stoppedBy } : {}),
      settings:
        recording.type === "cpu"
          ? { samplingIntervalUs: recording.samplingIntervalUs, throttling: "none" }
          : { categories: [...TRACE_CATEGORIES], bufferKb: PROFILE_LIMITS.traceBufferKb, recordMode: "recordUntilFull", throttling: "none" },
      ...(recording.trace && recording.state === "recording" ? { traceBufferPercentFull: Math.round(recording.trace.percentFull * 1000) / 10 } : {}),
      ...(recording.failure ? recording.failure : {}),
    };
  }

  /** The recording a stop or status call means: the named one on this tab, or
   * the latest one this session started on it. */
  private find(tabId: string, sessionId: string | undefined, recordingId?: string) {
    if (recordingId !== undefined) {
      const recording = this.recordings.get(recordingId);
      return recording?.tabId === tabId ? recording : undefined;
    }
    return [...this.recordings.values()]
      .filter((recording) => recording.tabId === tabId && !this.foreign(recording, sessionId))
      .sort((a, b) => b.startedAt - a.startedAt)[0];
  }

  private foreign(recording: Recording, sessionId: string | undefined) {
    return recording.sessionId !== undefined && sessionId !== undefined && recording.sessionId !== sessionId;
  }

  status(tabId: string, sessionId: string | undefined, recordingId?: string) {
    this.prune();
    const recording = this.find(tabId, sessionId, recordingId);
    if (recording && this.foreign(recording, sessionId))
      return { recording: null, code: "recording_owned_by_another_session", error: "Another session started this recording; only it can stop it or read its result." };
    const other = [...this.recordings.values()].find((entry) => entry.tabId === tabId && this.active(entry) && entry !== recording);
    return {
      recording: recording ? this.describe(recording) : null,
      ...(recording?.state === "completed" ? { resultAvailable: true } : {}),
      ...(other ? { otherActiveRecording: this.foreign(other, sessionId) ? { ownedByAnotherSession: true, type: other.type } : this.describe(other) } : {}),
    };
  }

  async start(
    input: { tabId: string; sessionId?: string; type: RecordingType; samplingIntervalUs?: number; maxDurationMs?: number },
    open: () => Promise<CDPSession>,
    owner: object,
  ): Promise<Record<string, unknown>> {
    this.prune();
    const active = [...this.recordings.values()].filter((recording) => this.active(recording));
    const sameTab = active.find((recording) => recording.tabId === input.tabId);
    if (sameTab)
      return {
        started: false,
        code: "recording_active",
        error: "This tab is already recording, and a tab records one profile at a time. Stop that recording first.",
        activeRecording: this.foreign(sameTab, input.sessionId) ? { ownedByAnotherSession: true, type: sameTab.type } : this.describe(sameTab),
      };
    if (active.length >= PROFILE_LIMITS.maxActiveRecordings)
      return { started: false, code: "too_many_recordings", error: `At most ${PROFILE_LIMITS.maxActiveRecordings} recordings run at once. Stop one first.` };
    if (input.type === "trace" && active.some((recording) => recording.type === "trace"))
      return {
        started: false,
        code: "trace_in_progress",
        error: "Chrome records one trace at a time, and another tab is being traced. Stop that trace first, or record a CPU profile.",
      };
    const recording: Recording = {
      recordingId: crypto.randomUUID(),
      tabId: input.tabId,
      sessionId: input.sessionId,
      type: input.type,
      state: "recording",
      startedAt: Date.now(),
      maxDurationMs: input.maxDurationMs ?? PROFILE_LIMITS.defaultDurationMs,
      samplingIntervalUs: input.type === "cpu" ? (input.samplingIntervalUs ?? PROFILE_LIMITS.defaultSamplingIntervalUs) : undefined,
      owner,
      files: [],
    };
    // Reserved before any await: a concurrent start sees it.
    this.recordings.set(recording.recordingId, recording);
    try {
      // A session of its own: recording never shares the tab's events session,
      // whose replies prove that the renderer answers.
      recording.cdp = await withTimeout(open(), CDP_CALL_TIMEOUT_MS, "profile_start_failed", "Chrome did not open a session for this tab in time.");
      if (recording.type === "cpu") await this.startCpu(recording);
      else await this.startTrace(recording);
      recording.startedAt = Date.now();
    } catch (error) {
      this.recordings.delete(recording.recordingId);
      this.removeFiles(recording);
      release(recording.cdp);
      const message = error instanceof Error ? error.message : String(error);
      if (/already been started|already started/i.test(message))
        return {
          started: false,
          code: "trace_in_progress",
          error: "Chrome is already recording a trace, possibly in DevTools' Performance panel. Stop it first, or record a CPU profile.",
        };
      return {
        started: false,
        code: error instanceof ProfileFailure ? error.code : "profile_start_failed",
        error: `${error instanceof ProfileFailure ? error.message : "Chrome refused to start recording."} No recording is running.`,
      };
    }
    // The automatic stop belongs to no action: an action's fence must not cut it short.
    recording.timer = outsideBrowserActions(() =>
      setTimeout(() => {
        void this.finish(recording, "max_duration");
      }, recording.maxDurationMs),
    );
    recording.timer.unref?.();
    return {
      started: true,
      recording: this.describe(recording),
      next: "Use the tab with the other browser tools, then call browser_profile with mode stop. The recording stops by itself at autoStopAt; mode stop then returns what it recorded.",
    };
  }

  private async startCpu(recording: Recording) {
    const cdp = recording.cdp!;
    await withTimeout(
      (async () => {
        await cdp.send("Profiler.enable");
        await cdp.send("Profiler.setSamplingInterval", { interval: recording.samplingIntervalUs! });
        await cdp.send("Profiler.start");
      })(),
      CDP_CALL_TIMEOUT_MS,
      "profile_start_failed",
      "The tab's renderer did not start the CPU profiler in time, for example because a script blocks it. A trace can record such a tab.",
    );
  }

  private async startTrace(recording: Recording) {
    const cdp = recording.cdp!;
    const temporary = `${FILE_PREFIX}${recording.recordingId}.collecting`;
    const fd = fs.openSync(path.join(this.directory, temporary), "wx", 0o600);
    recording.files.push(temporary);
    const complete = new Promise<{ dataLossOccurred?: boolean }>((resolve) => cdp.once("Tracing.tracingComplete", (event) => resolve(event)));
    const trace: TraceCapture = { fd, temporary, bytes: 0, dropped: 0, essentialBytes: new Map(), percentFull: 0, collector: new TraceCollector(), complete };
    recording.trace = trace;
    cdp.on("Tracing.dataCollected", ({ value }) => {
      if (recording.trace !== trace || trace.fd < 0) return;
      let chunk = "";
      for (const raw of value) {
        const name = (raw as { name?: unknown }).name;
        if (typeof name === "string" && NOISE_EVENTS.has(name)) continue;
        const event = sanitizeTraceEvent(raw as Record<string, unknown>);
        trace.collector.observe(event);
        const pid = typeof event.pid === "number" ? event.pid : undefined;
        const essential = event.ph === "M" || ESSENTIAL_EVENTS.has(String(event.name));
        // Prefixed with what the tab filter needs, so that it never parses again.
        const frame = event.name === "FrameCommittedInBrowser" ? String((event.args as any)?.data?.frame ?? "") : "";
        const json = JSON.stringify(event);
        const line = `${pid ?? ""}\t${String(event.name ?? "").replace(/[\t\n]/g, " ")}\t${frame}\t${essential ? "1" : ""}\t${json}\n`;
        if (trace.bytes + line.length > (essential ? PROFILE_LIMITS.maxCollectedTraceBytes : ORDINARY_COLLECTED_TRACE_BYTES)) {
          trace.dropped++;
          continue;
        }
        trace.bytes += line.length;
        // The event and its separator in the saved file.
        if (essential && pid !== undefined) trace.essentialBytes.set(pid, (trace.essentialBytes.get(pid) ?? 0) + json.length + 2);
        chunk += line;
      }
      try {
        if (chunk) fs.writeSync(trace.fd, chunk);
      } catch {
        trace.dropped += value.length;
      }
    });
    cdp.on("Tracing.bufferUsage", (usage) => {
      trace.percentFull = usage.percentFull ?? usage.value ?? trace.percentFull;
      // Chrome stops recording into a full buffer: stop now rather than at the time limit.
      if (trace.percentFull >= 0.98 && recording.state === "recording") void this.finish(recording, "buffer_full");
    });
    await withTimeout(
      cdp.send("Tracing.start", {
        transferMode: "ReportEvents",
        bufferUsageReportingInterval: 1000,
        traceConfig: {
          recordMode: "recordUntilFull",
          traceBufferSizeInKb: PROFILE_LIMITS.traceBufferKb,
          includedCategories: [...TRACE_CATEGORIES],
          excludedCategories: ["*"],
        },
      }),
      CDP_CALL_TIMEOUT_MS,
      "profile_start_failed",
      "Chrome did not start tracing in time.",
    );
  }

  async stop(tabId: string, sessionId: string | undefined, recordingId?: string): Promise<Record<string, unknown>> {
    this.prune();
    const recording = this.find(tabId, sessionId, recordingId);
    if (!recording)
      return {
        stopped: false,
        code: "recording_not_found",
        error: recordingId
          ? "This tab has no recording with this recordingId. A finished recording's result is kept for 30 minutes."
          : "This tab has no recording of this session. Start one with mode start.",
      };
    if (this.foreign(recording, sessionId))
      return { stopped: false, code: "recording_owned_by_another_session", error: "Another session started this recording; only it can stop it or read its result." };
    // Wait for collection well within the browser action deadline; a slow
    // collection continues and a later stop or status reports it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const collected = await Promise.race([
      this.finish(recording, "agent").then(() => true),
      new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), STOP_WAIT_MS))),
    ]).finally(() => clearTimeout(timer));
    if (!collected)
      return {
        stopped: false,
        code: "collection_in_progress",
        error: "Chrome is still delivering this recording. Call stop again in a few seconds; collection continues meanwhile.",
        recording: this.describe(recording),
      };
    if (recording.state === "completed" && recording.result) return { stopped: true, recording: this.describe(recording), ...recording.result };
    return {
      stopped: false,
      code: recording.failure?.code ?? "recording_failed",
      error: recording.failure?.error ?? "The recording did not complete.",
      recording: this.describe(recording),
    };
  }

  /** Stop and collect once, whoever asks first: an agent, the time limit, a
   * full trace buffer or the client stopping; a later stop returns the same
   * result. Collection belongs to no action's fence. Only replacing the browser
   * connection ends it, because Chrome stops the session's recording then. */
  private finish(recording: Recording, reason: StopReason): Promise<void> {
    if (recording.finishing) return recording.finishing;
    if (recording.state !== "recording") return Promise.resolve();
    recording.state = "stopping";
    recording.stoppedBy = reason;
    clearTimeout(recording.timer);
    recording.finishing = outsideBrowserActions(async () => {
      try {
        const result = recording.type === "cpu" ? await this.collectCpu(recording) : await this.collectTrace(recording);
        if (recording.state !== "stopping") return; // Interrupted meanwhile.
        recording.result = result;
        recording.state = "completed";
      } catch (error) {
        if (recording.state !== "stopping") return;
        recording.state = "failed";
        recording.failure =
          error instanceof ProfileFailure
            ? { code: error.code, error: error.message }
            : { code: "profile_collection_failed", error: "Chrome did not return the recorded data; nothing was saved." };
        this.removeFiles(recording);
      } finally {
        recording.stoppedAt ??= Date.now();
        recording.finishedAt = Date.now();
        release(recording.cdp);
        recording.cdp = undefined;
        recording.trace = undefined;
        if (!this.active(recording)) this.persist(recording);
      }
    });
    return recording.finishing;
  }

  /** A download handle the browser runtime resolves (get_download). */
  private fileHandle(recording: Recording, stored: string, size: number, extension: string) {
    const stamp = new Date(recording.startedAt).toISOString().replace(/[:.]/g, "-");
    return {
      downloadId: Buffer.from(stored, "utf8").toString("base64url"),
      filename: `${recording.type === "cpu" ? "cpu-profile" : "trace"}-${stamp}.${extension}`,
      size,
      mimeType: "application/json",
    };
  }

  private async collectCpu(recording: Recording) {
    const stoppedAt = Date.now();
    const { profile } = (await withTimeout(
      recording.cdp!.send("Profiler.stop"),
      CPU_COLLECT_TIMEOUT_MS,
      "profile_collection_failed",
      "The tab's renderer did not return the CPU profile in time, for example because a script blocks it; nothing was saved.",
    )) as { profile: CpuProfile };
    recording.stoppedAt = stoppedAt;
    for (const node of profile.nodes) if (node.callFrame?.url) node.callFrame.url = sourceUrl(node.callFrame.url);
    const summary = summarizeCpuProfile(profile);
    const json = JSON.stringify(profile);
    const bytes = Buffer.byteLength(json);
    let file: ReturnType<BrowserProfiler["fileHandle"]> | undefined;
    if (bytes <= PROFILE_LIMITS.maxCpuProfileBytes) {
      const stored = `${FILE_PREFIX}${recording.recordingId}.cpuprofile`;
      fs.writeFileSync(path.join(this.directory, stored), json, { mode: 0o600, flag: "wx" });
      recording.files.push(stored);
      file = this.fileHandle(recording, stored, bytes, "cpuprofile");
    }
    const recordedMs = (profile.endTime - profile.startTime) / 1000,
      requestedMs = stoppedAt - recording.startedAt;
    // V8 profiles one renderer process: moving to another (a navigation or
    // reload can do that) restarts the profile there.
    const restarted = requestedMs - recordedMs > Math.max(500, requestedMs * 0.1);
    return {
      ...(file
        ? { file }
        : { fileError: `The profile has ${bytes} bytes, more than ${PROFILE_LIMITS.maxCpuProfileBytes}, and was not saved. Record a shorter span or a larger samplingIntervalUs.` }),
      data: { bytes, samples: profile.samples?.length ?? 0, nodes: profile.nodes.length, truncated: !file },
      coverage: {
        recordedMs: Math.round(recordedMs),
        requestedMs,
        complete: !restarted,
        ...(restarted
          ? {
              note: "Chrome restarted CPU profiling when the tab moved to another renderer process, for example after a navigation or reload: the profile covers only the time after that. Record a trace to keep earlier documents.",
            }
          : {}),
      },
      summary,
      privacy: PROFILE_PRIVACY,
      untrusted: true,
    };
  }

  private async collectTrace(recording: Recording) {
    const trace = recording.trace!;
    const stoppedAt = Date.now();
    await withTimeout(recording.cdp!.send("Tracing.end"), CDP_CALL_TIMEOUT_MS, "profile_collection_failed", "Chrome did not end the trace in time; nothing was saved.");
    recording.stoppedAt = stoppedAt;
    const { dataLossOccurred } = await withTimeout(trace.complete, TRACE_COLLECT_TIMEOUT_MS, "profile_collection_failed", "Chrome did not deliver the trace in time; nothing was saved.");
    closeCapture(trace);
    const scope = trace.collector.scope();
    if (!scope.processes.size)
      throw new ProfileFailure("trace_tab_unidentified", "Chrome's trace did not identify this tab's renderer process, so it could not be limited to this tab; nothing was saved.");
    const summary = trace.collector.finish(scope);
    const stored = `${FILE_PREFIX}${recording.recordingId}.json`;
    recording.files.push(stored);
    const written = await this.writeTabTrace(path.join(this.directory, trace.temporary), path.join(this.directory, stored), scope, trace.essentialBytes, recording);
    fs.rmSync(path.join(this.directory, trace.temporary), { force: true });
    recording.files = recording.files.filter((name) => name !== trace.temporary);
    const bufferFull = !!dataLossOccurred || recording.stoppedBy === "buffer_full";
    const dropped = trace.dropped + written.dropped;
    return {
      file: this.fileHandle(recording, stored, written.bytes, "json"),
      data: {
        bytes: written.bytes,
        events: written.events,
        otherTabEventsRemoved: written.removed,
        truncated: bufferFull || dropped > 0,
        ...(bufferFull || dropped
          ? {
              truncation: {
                ...(bufferFull ? { chromeBufferFull: true } : {}),
                ...(dropped ? { eventsDropped: dropped } : {}),
                note: "The trace is incomplete: Chrome's trace buffer filled, or the file reached its size limit. Record a shorter span.",
              },
            }
          : {}),
      },
      summary,
      privacy: PROFILE_PRIVACY,
      untrusted: true,
    };
  }

  /** Keep the tab's renderer processes, the GPU process and the browser-process
   * events that describe this tab. Chrome records other tabs' renderers and
   * browser-wide activity too; those are removed. At the size limit other
   * events give way to the kept processes' essential events. */
  private async writeTabTrace(
    source: string,
    target: string,
    scope: ReturnType<TraceCollector["scope"]>,
    essentialBytes: Map<number, number>,
    recording: Recording,
  ) {
    let reserve = 0;
    for (const [pid, size] of essentialBytes) if (scope.processes.has(pid) || scope.gpuPids.has(pid) || pid === scope.browserPid) reserve += size;
    const trailer = `\n],"metadata":${JSON.stringify({
      source: "r5d-browser",
      recordingId: recording.recordingId,
      categories: TRACE_CATEGORIES,
      scope: "One tab: its renderer processes, the GPU process and this tab's browser-process events.",
      omitted: "V8.BytecodeBudgetInterrupt events, which a script in a hot loop records tens of thousands of times per second.",
      redaction: "URL query values, credentials and fragments are redacted; header and cookie fields are removed.",
    })}}\n`;
    const out = fs.openSync(target, "wx", 0o600);
    let bytes = 0,
      events = 0,
      removed = 0,
      dropped = 0,
      pending = "";
    const write = (text: string) => {
      bytes += Buffer.byteLength(text);
      pending += text;
      if (pending.length > 1 << 20) {
        fs.writeSync(out, pending);
        pending = "";
      }
    };
    try {
      write('{"traceEvents":[\n');
      const lines = readline.createInterface({ input: fs.createReadStream(source, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of lines) {
        const first = line.indexOf("\t"),
          second = line.indexOf("\t", first + 1),
          third = line.indexOf("\t", second + 1),
          fourth = line.indexOf("\t", third + 1);
        if (first < 0 || second < 0 || third < 0 || fourth < 0) continue;
        const pid = line.slice(0, first) === "" ? NaN : Number(line.slice(0, first)),
          name = line.slice(first + 1, second),
          frame = line.slice(second + 1, third),
          essential = line.slice(third + 1, fourth) === "1";
        const tabProcess = scope.processes.has(pid) || scope.gpuPids.has(pid),
          browserProcess = pid === scope.browserPid;
        // The event and its separator, as counted in essentialBytes.
        const size = line.length - fourth + 1;
        if (essential && (tabProcess || browserProcess)) reserve -= size;
        const keep =
          tabProcess || (browserProcess && BROWSER_PROCESS_EVENTS.has(name) && (name !== "FrameCommittedInBrowser" || scope.frames.has(frame)));
        if (!keep) {
          removed++;
          continue;
        }
        if (bytes + size + (essential ? 0 : Math.max(0, reserve)) + trailer.length > PROFILE_LIMITS.maxTraceBytes) {
          dropped++;
          continue;
        }
        write(`${events ? ",\n" : ""}${line.slice(fourth + 1)}`);
        events++;
      }
      write(trailer);
      if (pending) fs.writeSync(out, pending);
    } finally {
      fs.closeSync(out);
    }
    return { bytes, events, removed, dropped };
  }

  private interrupt(recording: Recording, code: string, error: string) {
    if (!this.active(recording)) return;
    clearTimeout(recording.timer);
    const cdp = recording.cdp;
    recording.state = "interrupted";
    recording.failure = { code, error };
    recording.stoppedAt ??= Date.now();
    recording.finishedAt = Date.now();
    this.removeFiles(recording);
    recording.cdp = undefined;
    recording.trace = undefined;
    this.persist(recording);
    return cdp;
  }

  /** The tab closed: Chrome ended its recording with it. */
  tabClosed(tabId: string) {
    for (const recording of this.recordings.values())
      if (recording.tabId === tabId) release(this.interrupt(recording, "tab_closed", "The tab closed while recording; Chrome discarded the recording and nothing was saved."));
  }

  /** The runtime's browser connection was replaced: Chrome stopped the
   * recordings of its sessions. */
  interruptOwner(owner: object) {
    for (const recording of this.recordings.values())
      if (recording.owner === owner)
        this.interrupt(
          recording,
          "browser_reconnected",
          "The browser connection was replaced while recording, for example after a browser action exceeded its deadline. Chrome stopped the recording and nothing was saved; start a new one.",
        );
  }

  /** The client is stopping: collect what every recording recorded, so that
   * its result is available after the client starts again. */
  async close() {
    await Promise.all([...this.recordings.values()].map((recording) => this.finish(recording, "client_stopped")));
  }

  /** The types of the recordings still running or being collected: what
   * `close` waits for, which the stopping client names. */
  unfinished(): RecordingType[] {
    return [...this.recordings.values()].filter((recording) => this.active(recording)).map((recording) => recording.type);
  }

  /** The stopping client waited `waitedMs` for `close` and goes on without the
   * recordings Chrome has not delivered: they end as interrupted, and a status
   * or stop after the next start says so instead of finding no recording. */
  abandon(waitedMs: number) {
    for (const recording of this.recordings.values())
      release(
        this.interrupt(
          recording,
          "client_stopped",
          `The client stopped, and Chrome did not deliver this recording within the ${Math.round(waitedMs / 1000)} seconds it waited; nothing was saved.`,
        ),
      );
  }
}
