/**
 * The Windows API calls the clients need on Windows, through Bun's FFI
 * (`bun:ffi`), which loads Windows DLLs: what a process runs (its command
 * line and executable), when it started, whether it still runs, how it
 * exited and how much memory it holds; the processes of this machine and its
 * memory; which boot this is; who owns a file
 * and who may access it, and a directory or file only this account may open; which
 * process is in front, and letting another come to the front; whether anyone
 * sees this session's desktop; keeping the computer awake; the job objects
 * and consoles a native Windows worker runs its commands and its own Git in;
 * and replacing a file that another program has open.
 *
 * Elsewhere, and under Node, nothing here loads: `loadWindowsNative` answers
 * false and the other functions throw. The functions are synchronous, as the
 * checks before a client's start are, so the library is loaded once, with
 * `loadWindowsNative`, before them. Every value passes in buffers this module
 * allocates, and nothing it gets from Windows outlives the call that read it,
 * except the handles it returns, which their caller closes
 * (`windowsCloseHandle`).
 */
import type * as BunFfi from "bun:ffi";
import { spawn } from "node:child_process";
import path from "node:path";

type Ffi = typeof BunFfi;

const KERNEL32 = {
  OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
  CloseHandle: { args: ["ptr"], returns: "i32" },
  GetLastError: { args: [], returns: "u32" },
  GetExitCodeProcess: { args: ["ptr", "ptr"], returns: "i32" },
  GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  QueryFullProcessImageNameW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
  K32EnumProcesses: { args: ["ptr", "u32", "ptr"], returns: "i32" },
  K32GetProcessMemoryInfo: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  GlobalMemoryStatusEx: { args: ["ptr"], returns: "i32" },
  LocalFree: { args: ["ptr"], returns: "ptr" },
  CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
  CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
  OpenJobObjectW: { args: ["u32", "i32", "ptr"], returns: "ptr" },
  AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
  QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
  SetInformationJobObject: { args: ["ptr", "i32", "ptr", "u32"], returns: "i32" },
  TerminateJobObject: { args: ["ptr", "u32"], returns: "i32" },
  AttachConsole: { args: ["u32"], returns: "i32" },
  FreeConsole: { args: [], returns: "i32" },
  GenerateConsoleCtrlEvent: { args: ["u32", "u32"], returns: "i32" },
  SetConsoleCtrlHandler: { args: ["ptr", "i32"], returns: "i32" },
  GetConsoleMode: { args: ["i64", "ptr"], returns: "i32" },
  SetConsoleMode: { args: ["i64", "u32"], returns: "i32" },
  CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
  FindFirstFileW: { args: ["ptr", "ptr"], returns: "i64" },
  FindClose: { args: ["i64"], returns: "i32" },
  SetFileInformationByHandle: { args: ["i64", "i32", "ptr", "u32"], returns: "i32" },
  ExitProcess: { args: ["u32"], returns: "void" },
  PowerCreateRequest: { args: ["ptr"], returns: "ptr" },
  PowerSetRequest: { args: ["ptr", "i32"], returns: "i32" },
} as const;
const NTDLL = {
  NtQueryInformationProcess: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
  NtFlushBuffersFileEx: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
} as const;
const ADVAPI32 = {
  GetNamedSecurityInfoW: { args: ["ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
  OpenProcessToken: { args: ["ptr", "u32", "ptr"], returns: "i32" },
  GetTokenInformation: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
  RegGetValueW: { args: ["ptr", "ptr", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
  ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
} as const;
/** The desktop's windows, loaded the first time a client asks about them. */
const USER32 = {
  SendInput: { args: ["u32", "ptr", "i32"], returns: "u32" },
  AllowSetForegroundWindow: { args: ["u32"], returns: "i32" },
  GetForegroundWindow: { args: [], returns: "ptr" },
  GetWindowThreadProcessId: { args: ["ptr", "ptr"], returns: "u32" },
} as const;
/** The sessions' state, loaded the first time a client asks about it. */
const WTSAPI32 = {
  WTSQuerySessionInformationW: { args: ["ptr", "u32", "i32", "ptr", "ptr"], returns: "i32" },
  WTSFreeMemory: { args: ["ptr"], returns: "void" },
} as const;

type Api = {
  ffi: Ffi;
  kernel32: BunFfi.Library<typeof KERNEL32>["symbols"];
  ntdll: BunFfi.Library<typeof NTDLL>["symbols"];
  advapi32: BunFfi.Library<typeof ADVAPI32>["symbols"];
  user32?: BunFfi.Library<typeof USER32>["symbols"];
  wtsapi32?: BunFfi.Library<typeof WTSAPI32>["symbols"];
};

let api: Api | null | undefined;
let unavailable: string | undefined;

/** Loads the Windows API once; true when it is there. False off Windows, under
 * Node, or when Bun's FFI fails (`windowsNativeProblem` says why). */
export async function loadWindowsNative(): Promise<boolean> {
  if (api !== undefined) return api !== null;
  if (process.platform !== "win32" || !process.versions.bun) {
    unavailable = process.platform !== "win32" ? "this is not Windows" : "this runs on Node, not Bun";
    api = null;
    return false;
  }
  try {
    const ffi = (await import("bun:ffi")) as Ffi;
    api = {
      ffi,
      kernel32: ffi.dlopen("kernel32.dll", KERNEL32).symbols,
      ntdll: ffi.dlopen("ntdll.dll", NTDLL).symbols,
      advapi32: ffi.dlopen("advapi32.dll", ADVAPI32).symbols,
    };
  } catch (error) {
    unavailable = `Bun's FFI could not load the Windows API: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`;
    api = null;
  }
  return api !== null;
}

/** Whether `loadWindowsNative` loaded the API. */
export function windowsNativeLoaded(): boolean {
  return !!api;
}

/** Why the API is not loaded, for a message; undefined once it is. */
export function windowsNativeProblem(): string | undefined {
  if (api) return undefined;
  return unavailable ?? "the Windows API was not loaded";
}

function loaded(): Api {
  if (!api) throw new Error(`No Windows API: ${windowsNativeProblem()}`);
  return api;
}

function user32(): NonNullable<Api["user32"]> {
  const windows = loaded();
  return (windows.user32 ??= windows.ffi.dlopen("user32.dll", USER32).symbols);
}

function wtsapi32(): NonNullable<Api["wtsapi32"]> {
  const windows = loaded();
  return (windows.wtsapi32 ??= windows.ffi.dlopen("wtsapi32.dll", WTSAPI32).symbols);
}

/** The size of an INPUT on 64-bit Windows: its type, then a MOUSEINPUT
 * (32 bytes, 8-aligned). */
const INPUT_SIZE = 40;

/**
 * Lets process `pid` bring one of its windows to the front, as the user's
 * request to see it does (a tab link's Bring to front). Windows lets a
 * process come to the front only when the user gave it the last input, and
 * a process that may come to the front can pass that on
 * (`AllowSetForegroundWindow`). A client that runs in the background may not,
 * so it first sends an empty mouse input (no movement, no button, so nothing
 * happens on the screen), which counts as the user's input to it. Measured on
 * Windows 11: Chrome's own activation then brings its window to the front,
 * also from minimized; without this it only flashes in the taskbar. Returns
 * whether Windows allowed it; it does not while the session is locked, or when
 * the window in front belongs to an elevated program.
 */
export function windowsAllowForeground(pid: number): boolean {
  const { SendInput, AllowSetForegroundWindow } = user32();
  // INPUT_MOUSE (0) with every field zero: no movement and no button.
  SendInput(1, new Uint8Array(INPUT_SIZE), INPUT_SIZE);
  return AllowSetForegroundWindow(pid) !== 0;
}

/** The process whose window is in front, or null when no window is (as while
 * the session is locked). */
export function windowsForegroundProcessId(): number | null {
  const { GetForegroundWindow, GetWindowThreadProcessId } = user32();
  const window = GetForegroundWindow();
  if (!window) return null;
  const pid = new Uint32Array(1);
  GetWindowThreadProcessId(window, pid);
  return pid[0] || null;
}

/** WTS_CURRENT_SESSION: the session of the calling process. */
const CURRENT_SESSION = 0xffff_ffff;
/** WTS_INFO_CLASS WTSSessionInfoEx: a WTSINFOEXW. */
const WTS_SESSION_INFO_EX = 25;
/** WTS_CONNECTSTATE_CLASS WTSActive: a user is signed in and a display shows the session. */
const WTS_ACTIVE = 0;
/** SessionFlags WTS_SESSIONSTATE_LOCK (Windows 8 and newer; Windows 7 swapped it with UNLOCK). */
const WTS_SESSIONSTATE_LOCK = 0;

/**
 * Whether nobody sees this session's desktop: the session is locked (the
 * lock screen shows, as after Windows+L, or after a wake that asks for the
 * sign-in), or no display shows it (a disconnected session, as when another
 * user signed in on this PC). Chrome's windows on the screen may then draw
 * nothing. Asks Windows each time
 * (`WTSQuerySessionInformationW` for the calling process's session); throws
 * a WindowsApiError when it can't say.
 */
export function windowsSessionHidden(): boolean {
  const { WTSQuerySessionInformationW, WTSFreeMemory } = wtsapi32();
  const { kernel32, ffi } = loaded();
  const info = new BigUint64Array(1);
  const size = new Uint32Array(1);
  // A null server handle is WTS_CURRENT_SERVER_HANDLE, this computer.
  if (!WTSQuerySessionInformationW(null, CURRENT_SESSION, WTS_SESSION_INFO_EX, info, size)) throw new WindowsApiError("WTSQuerySessionInformation", kernel32.GetLastError());
  const pointer = info[0]!;
  if (!pointer) throw new WindowsApiError("WTSQuerySessionInformation: no answer", 0);
  try {
    // WTSINFOEXW: { DWORD Level; union { WTSINFOEX_LEVEL1_W } Data }, Data 8-aligned (it holds
    // LARGE_INTEGERs): Level1's SessionId at 8, SessionState at 12, SessionFlags at 16.
    if (size[0]! < 20) throw new WindowsApiError(`WTSQuerySessionInformation: ${size[0]} bytes`, 0);
    const view = new DataView(ffi.toArrayBuffer(address(pointer), 0, 20));
    if (view.getUint32(0, true) !== 1) throw new WindowsApiError(`WTSQuerySessionInformation: level ${view.getUint32(0, true)}`, 0);
    return view.getInt32(12, true) !== WTS_ACTIVE || view.getInt32(16, true) === WTS_SESSIONSTATE_LOCK;
  } finally {
    WTSFreeMemory(address(pointer));
  }
}

/** REASON_CONTEXT: { ULONG Version; DWORD Flags; union { a localized reason's 24 bytes; LPWSTR SimpleReasonString } }. */
const REASON_CONTEXT_SIZE = 32;
const POWER_REQUEST_CONTEXT_SIMPLE_STRING = 1;
/** POWER_REQUEST_TYPE PowerRequestSystemRequired: the computer doesn't go to sleep by itself; its screen may turn off. */
const POWER_REQUEST_SYSTEM_REQUIRED = 1;

/** Holds the computer awake for some seconds, for a process that ends meanwhile: Bun, with a request of its own. */
function windowsKeepAwakeApart(reason: string, seconds: number): void {
  const script = `
    const { dlopen, ptr } = require("bun:ffi");
    const { PowerCreateRequest, PowerSetRequest } = dlopen("kernel32.dll", ${JSON.stringify({ PowerCreateRequest: KERNEL32.PowerCreateRequest, PowerSetRequest: KERNEL32.PowerSetRequest })}).symbols;
    const text = Buffer.from(${JSON.stringify(`${reason}\0`)}, "utf16le"), context = new Uint8Array(${REASON_CONTEXT_SIZE}), view = new DataView(context.buffer);
    view.setUint32(4, ${POWER_REQUEST_CONTEXT_SIMPLE_STRING}, true);
    view.setBigUint64(8, BigInt(ptr(text)), true);
    PowerSetRequest(PowerCreateRequest(context), ${POWER_REQUEST_SYSTEM_REQUIRED});
    setTimeout(() => process.exit(), ${seconds * 1000});`;
  // Not in the folder the client was started in, whose bunfig.toml may keep a Bun from starting.
  const child = spawn(process.execPath, ["-e", script], { cwd: path.dirname(process.execPath), stdio: "ignore", detached: true, windowsHide: true });
  child.on("error", () => {
    // The computer goes to sleep once this process ended, as without it.
  });
  child.unref();
}

/**
 * Keeps the computer from going to sleep by itself until `release`, or until
 * this process ends: Windows then ends its power request. `powercfg
 * /requests` shows `reason` with it. Windows also ends it when the person puts
 * the computer to sleep, so ask again (`renew`) from time to time. Released,
 * a computer nobody used for longer than its sleep time goes to sleep within
 * seconds; `seconds` keeps it awake that much longer, for a process that ends
 * now and starts again. Throws a WindowsApiError when Windows refuses.
 */
export function windowsKeepAwake(reason: string): { held(): boolean; renew(): void; release(seconds?: number): void } {
  const request = (): WindowsHandle => {
    const { kernel32, ffi } = loaded();
    // Both stay referenced until the call returned: Windows copies the text.
    const text = wide(reason), context = new Uint8Array(REASON_CONTEXT_SIZE);
    const view = new DataView(context.buffer);
    view.setUint32(4, POWER_REQUEST_CONTEXT_SIMPLE_STRING, true);
    view.setBigUint64(8, BigInt(ffi.ptr(text)), true);
    const handle = kernel32.PowerCreateRequest(context);
    if (!handle) throw new WindowsApiError("PowerCreateRequest", kernel32.GetLastError());
    // It also refuses the invalid handle that a request that couldn't be made is.
    if (kernel32.PowerSetRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED)) return handle;
    const code = kernel32.GetLastError();
    kernel32.CloseHandle(handle);
    throw new WindowsApiError("PowerSetRequest", code);
  };
  let current: WindowsHandle | null = request();
  return {
    held: () => current !== null,
    renew() {
      if (!current) return;
      const next = request();
      windowsCloseHandle(current);
      current = next;
    },
    release(seconds) {
      if (!current) return;
      const last = current;
      current = null;
      if (!seconds) return windowsCloseHandle(last);
      windowsKeepAwakeApart(reason, seconds);
      // The other process needs a moment for its own request.
      setTimeout(() => windowsCloseHandle(last), 5_000).unref();
    },
  };
}

/** A Windows API call that failed, with Windows' error code. */
export class WindowsApiError extends Error {
  constructor(
    readonly call: string,
    readonly code: number,
  ) {
    super(`${call} failed (Windows error ${code})`);
  }
}

const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
/** Enough for any process to be asked about its own identity, also a
 * protected one's (Windows 8.1 and newer give it for the command line). */
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;
/** NtQueryInformationProcess's class for a process's command line (Windows 8.1+). */
const PROCESS_BASIC_INFORMATION = 0;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const STATUS_BUFFER_OVERFLOW = 0x80000005;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;

/** `text` as a NUL-terminated UTF-16 string, as the W functions take it. */
const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

/** A pointer as the functions here take it: a bigint holds any address. */
const address = (value: bigint) => value as unknown as BunFfi.Pointer;

export type WindowsProcess = {
  pid: number;
  /** False once it exited, while something still holds a handle to it. */
  running: boolean;
  /** When it started: its creation time in 100 ns since 1601 (a FILETIME),
   * as a decimal string. With its PID, it names one process for good. */
  creationTime: string;
  /** Its executable's full path, when asked for. */
  image?: string;
  /** Its command line as it was started, when asked for. */
  commandLine?: string;
  /** The PID of the process that started it, when asked for. That process may be gone and its PID another's by now. */
  parentPid?: number;
};

/**
 * The process with `pid`, or null when no process has that PID. Throws a
 * WindowsApiError when one has it that this user may not ask (another
 * user's, or a protected system process: `code` 5), and when the API is
 * not loaded. `details` asks for its executable, command line and parent too.
 */
export function windowsProcess(pid: number, details: { image?: boolean; commandLine?: boolean; parent?: boolean } = {}): WindowsProcess | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffff_ffff) return null;
  const { kernel32, ntdll } = loaded();
  const handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) {
    const code = kernel32.GetLastError();
    // Windows answers an unused PID with ERROR_INVALID_PARAMETER.
    if (code === ERROR_INVALID_PARAMETER) return null;
    throw new WindowsApiError(`OpenProcess(${pid})`, code);
  }
  try {
    const exitCode = new Uint32Array(1);
    if (!kernel32.GetExitCodeProcess(handle, exitCode)) throw new WindowsApiError(`GetExitCodeProcess(${pid})`, kernel32.GetLastError());
    const creation = new BigUint64Array(1), exit = new BigUint64Array(1), kernel = new BigUint64Array(1), user = new BigUint64Array(1);
    if (!kernel32.GetProcessTimes(handle, creation, exit, kernel, user)) throw new WindowsApiError(`GetProcessTimes(${pid})`, kernel32.GetLastError());
    const process: WindowsProcess = { pid, running: exitCode[0] === STILL_ACTIVE, creationTime: creation[0]!.toString() };
    if (details.image) {
      const size = new Uint32Array([32_768]);
      const name = new Uint16Array(size[0]!);
      if (kernel32.QueryFullProcessImageNameW(handle, 0, name, size)) process.image = Buffer.from(name.buffer, 0, size[0]! * 2).toString("utf16le");
    }
    if (details.commandLine) process.commandLine = commandLineOf(handle, pid);
    if (details.parent) {
      // PROCESS_BASIC_INFORMATION, 48 bytes on 64-bit Windows: InheritedFromUniqueProcessId at 40.
      const basic = new BigUint64Array(6);
      const status = ntdll.NtQueryInformationProcess(handle, PROCESS_BASIC_INFORMATION, basic, basic.byteLength, new Uint32Array(1)) >>> 0;
      if (status === 0) process.parentPid = Number(basic[5]!);
    }
    return process;
  } finally {
    kernel32.CloseHandle(handle);
  }
}

/** The command line of the process `handle` opens: a UNICODE_STRING at the
 * start of the buffer, its characters after it, in the same buffer. The
 * buffer's address is taken before the call (`ptr` pins it), since Windows
 * answers with a pointer into it. */
function commandLineOf(handle: BunFfi.Pointer | bigint, pid: number): string {
  const { ntdll, ffi } = loaded();
  let size = 2048;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const buffer = new Uint8Array(size);
    const base = ffi.ptr(buffer);
    const returned = new Uint32Array(1);
    const status = ntdll.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, base, size, returned) >>> 0;
    if (status === 0) {
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const length = view.getUint16(0, true);
      const characters = view.getBigUint64(8, true);
      if (!length || !characters) return "";
      const offset = Number(characters - BigInt(base));
      if (offset >= 16 && offset + length <= size) return Buffer.from(buffer.buffer, buffer.byteOffset + offset, length).toString("utf16le");
      throw new WindowsApiError(`NtQueryInformationProcess(${pid}): the command line is not in its buffer`, status);
    }
    if (status !== STATUS_INFO_LENGTH_MISMATCH && status !== STATUS_BUFFER_OVERFLOW && status !== STATUS_BUFFER_TOO_SMALL)
      throw new WindowsApiError(`NtQueryInformationProcess(${pid})`, status);
    size = Math.max(returned[0]! + 16, size * 2);
  }
  throw new WindowsApiError(`NtQueryInformationProcess(${pid})`, STATUS_INFO_LENGTH_MISMATCH);
}

/** The PIDs of every process on this machine, other users' too. */
export function windowsProcessIds(): number[] {
  const { kernel32 } = loaded();
  for (let count = 4096; count <= 1 << 20; count *= 4) {
    const pids = new Uint32Array(count);
    const returned = new Uint32Array(1);
    if (!kernel32.K32EnumProcesses(pids, pids.byteLength, returned)) throw new WindowsApiError("EnumProcesses", kernel32.GetLastError());
    // A full buffer may have left some out: ask again with a larger one.
    if (returned[0]! < pids.byteLength) return Array.from(pids.subarray(0, returned[0]! / 4)).filter((pid) => pid > 0);
  }
  throw new Error("EnumProcesses listed more than a million processes");
}

const HKEY_LOCAL_MACHINE = 0xffff_ffff_8000_0002n;
const RRF_RT_REG_DWORD = 0x10;

/**
 * This boot of Windows, as the boot counter Windows keeps in the registry
 * (`BootId` of the prefetcher's parameters, which every start of Windows
 * raises); null where it cannot be read. With a process's creation time it
 * tells a process from one of an earlier boot with its PID.
 */
export function windowsBootId(): string | null {
  const { advapi32 } = loaded();
  const value = new Uint32Array(1);
  const size = new Uint32Array([4]);
  const status = advapi32.RegGetValueW(
    address(HKEY_LOCAL_MACHINE),
    wide("SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters"),
    wide("BootId"),
    RRF_RT_REG_DWORD,
    null,
    value,
    size,
  );
  return status === 0 ? String(value[0]) : null;
}

/** A SID (security identifier) as text, `S-1-5-…`, from its bytes. */
function sidText(bytes: Uint8Array): string {
  const revision = bytes[0]!, count = bytes[1]!;
  let authority = 0;
  for (let index = 2; index < 8; index += 1) authority = authority * 256 + bytes[index]!;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts = [`S-${revision}-${authority}`];
  for (let index = 0; index < count; index += 1) parts.push(String(view.getUint32(8 + index * 4, true)));
  return parts.join("-");
}

/** The SID at `pointer`, in memory Windows owns. */
function sidAt(pointer: bigint): string {
  const { ffi } = loaded();
  const head = new Uint8Array(ffi.toArrayBuffer(address(pointer), 0, 8));
  return sidText(new Uint8Array(ffi.toArrayBuffer(address(pointer), 0, 8 + head[1]! * 4)).slice());
}

const TOKEN_QUERY = 0x0008;
const TOKEN_USER = 1;
/** GetCurrentProcess()'s pseudo-handle, (HANDLE)-1. */
const CURRENT_PROCESS = 0xffff_ffff_ffff_ffffn;

let userSid: string | undefined;
/** The SID of the account this process runs as. */
export function windowsUserSid(): string {
  if (userSid) return userSid;
  const { advapi32, kernel32, ffi } = loaded();
  const token = new BigUint64Array(1);
  if (!advapi32.OpenProcessToken(address(CURRENT_PROCESS), TOKEN_QUERY, token)) throw new WindowsApiError("OpenProcessToken", kernel32.GetLastError());
  try {
    let size = 256;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const buffer = new Uint8Array(size);
      // Pinned before the call: Windows answers with a pointer into it.
      const base = ffi.ptr(buffer);
      const returned = new Uint32Array(1);
      if (advapi32.GetTokenInformation(address(token[0]!), TOKEN_USER, base, size, returned)) {
        // TOKEN_USER: { SID_AND_ATTRIBUTES User { PSID Sid; DWORD Attributes } }, the SID in the same buffer.
        const pointer = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getBigUint64(0, true);
        const offset = Number(pointer - BigInt(base));
        if (offset < 16 || offset + 8 > size) throw new WindowsApiError("GetTokenInformation: the SID is not in its buffer", 0);
        userSid = sidText(buffer.subarray(offset, offset + 8 + buffer[offset + 1]! * 4));
        return userSid;
      }
      const code = kernel32.GetLastError();
      if (code !== ERROR_INSUFFICIENT_BUFFER) throw new WindowsApiError("GetTokenInformation", code);
      size = Math.max(returned[0]!, size * 2);
    }
    throw new WindowsApiError("GetTokenInformation", ERROR_INSUFFICIENT_BUFFER);
  } finally {
    kernel32.CloseHandle(address(token[0]!));
  }
}

/** An access-allowed entry of a file's access list (DACL) that applies to the
 * file itself: who (a SID) and what (its access mask). */
export type WindowsGrant = { sid: string; mask: number };

export type WindowsFileAccess = {
  /** Who owns it, as a SID. */
  owner: string;
  /** Who may access it, and how; null when it has no access list at all,
   * which lets everyone do everything. */
  grants: WindowsGrant[] | null;
};

const SE_FILE_OBJECT = 1;
const OWNER_SECURITY_INFORMATION = 0x1;
const DACL_SECURITY_INFORMATION = 0x4;
const INHERIT_ONLY_ACE = 0x08;
/** The entry types that grant access: plain, object, callback and callback object. */
const ACCESS_ALLOWED_TYPES = new Set([0x0, 0x5, 0x9, 0xb]);
const OBJECT_TYPES = new Set([0x5, 0xb]);
const ACE_OBJECT_TYPE_PRESENT = 0x1;
const ACE_INHERITED_OBJECT_TYPE_PRESENT = 0x2;

/**
 * Who owns `filename` and who its access list lets in, read from the file
 * itself (`GetNamedSecurityInfoW`, which follows a link: check for links
 * first). Entries that only pass to what is created inside a directory
 * (inherit-only) are left out; entries that deny are too, since they only
 * take away. Throws a WindowsApiError when Windows can't say.
 */
export function windowsFileAccess(filename: string): WindowsFileAccess {
  const { advapi32, kernel32, ffi } = loaded();
  const owner = new BigUint64Array(1), dacl = new BigUint64Array(1), descriptor = new BigUint64Array(1);
  const status = advapi32.GetNamedSecurityInfoW(wide(filename), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, owner, null, dacl, null, descriptor);
  if (status !== 0) throw new WindowsApiError(`GetNamedSecurityInfo(${filename})`, status);
  try {
    if (!owner[0]) throw new WindowsApiError(`GetNamedSecurityInfo(${filename}): no owner`, 0);
    const result: WindowsFileAccess = { owner: sidAt(owner[0]), grants: null };
    if (!dacl[0]) return result;
    // ACL: { BYTE AclRevision; BYTE Sbz1; WORD AclSize; WORD AceCount; WORD Sbz2 }, its entries after it.
    const head = new DataView(ffi.toArrayBuffer(address(dacl[0]), 0, 8));
    const list = new Uint8Array(ffi.toArrayBuffer(address(dacl[0]), 0, head.getUint16(2, true))).slice();
    const view = new DataView(list.buffer);
    const grants: WindowsGrant[] = [];
    let offset = 8;
    for (let index = 0; index < head.getUint16(4, true) && offset + 8 <= list.length; index += 1) {
      // ACE_HEADER: { BYTE AceType; BYTE AceFlags; WORD AceSize }, then the access mask.
      const type = list[offset]!, flags = list[offset + 1]!, size = view.getUint16(offset + 2, true);
      if (size < 8 || offset + size > list.length) break;
      if (ACCESS_ALLOWED_TYPES.has(type) && !(flags & INHERIT_ONLY_ACE)) {
        let sid = offset + 8;
        if (OBJECT_TYPES.has(type)) {
          // An object entry's flags, then the GUIDs they say it holds, then the SID.
          const objectFlags = view.getUint32(offset + 8, true);
          sid += 4 + (objectFlags & ACE_OBJECT_TYPE_PRESENT ? 16 : 0) + (objectFlags & ACE_INHERITED_OBJECT_TYPE_PRESENT ? 16 : 0);
        }
        if (sid + 8 <= offset + size) grants.push({ sid: sidText(list.subarray(sid, sid + 8 + list[sid + 1]! * 4)), mask: view.getUint32(offset + 4, true) });
      }
      offset += size;
    }
    result.grants = grants;
    return result;
  } finally {
    kernel32.LocalFree(address(descriptor[0]!));
  }
}

/** Whether `error` says this user may not ask, as for another user's process. */
export function accessDenied(error: unknown): boolean {
  return error instanceof WindowsApiError && error.code === ERROR_ACCESS_DENIED;
}

/** A kernel object handle this module opened (a job or a process), which
 * its caller closes with `windowsCloseHandle`. */
export type WindowsHandle = BunFfi.Pointer | bigint;

export function windowsCloseHandle(handle: WindowsHandle): void {
  loaded().kernel32.CloseHandle(handle);
}

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ALREADY_EXISTS = 183;
const ERROR_MORE_DATA = 234;
const SYNCHRONIZE = 0x0010_0000;
/** A job's rights: add a process, read its processes, end them. */
export const JOB_OBJECT_ASSIGN_PROCESS = 0x1;
export const JOB_OBJECT_QUERY = 0x4;
export const JOB_OBJECT_TERMINATE = 0x8;
const JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE = 0x1;
const PROCESS_SET_QUOTA = 0x100;
const CTRL_C_EVENT = 0;
const CTRL_BREAK_EVENT = 1;
const SDDL_REVISION_1 = 1;

/**
 * Creates the named job object `name` (`Local\\…`, this session's namespace)
 * whose access list lets only this account and SYSTEM in, without
 * kill-on-close: its processes outlive every handle to it. A job of that name
 * that exists already is refused (a WindowsApiError with code 183), never
 * joined: whoever made it controls it.
 */
export function windowsCreateJob(name: string): WindowsHandle {
  const { kernel32 } = loaded();
  // P: no entries inherited from above; GA: every right; SY: SYSTEM.
  const descriptor = securityDescriptor(`D:P(A;;GA;;;${windowsUserSid()})(A;;GA;;;SY)`);
  try {
    const job = kernel32.CreateJobObjectW(securityAttributes(descriptor), wide(name));
    const code = kernel32.GetLastError();
    if (!job) throw new WindowsApiError(`CreateJobObject(${name})`, code);
    if (code === ERROR_ALREADY_EXISTS) {
      kernel32.CloseHandle(job);
      throw new WindowsApiError(`CreateJobObject(${name}): it exists already`, code);
    }
    return job;
  } finally {
    kernel32.LocalFree(address(descriptor));
  }
}

/**
 * Creates the directory `directory` with an access list of its own that lets only this account, SYSTEM and
 * Administrators in, which everything made inside it takes too: private wherever it is, also in a directory every
 * account may add to, such as `%ProgramData%`, where a directory made otherwise lets every account read it. Answers
 * false, changing nothing, when something exists at that path already: its caller checks whose it is and what it
 * lets in. Throws a WindowsApiError otherwise (3: the directory above it is missing; 5: this account may not add one
 * there).
 */
export function windowsCreatePrivateDirectory(directory: string): boolean {
  const { kernel32 } = loaded();
  // P: no entries inherited from above; OICI: passed on to the files and directories inside it; FA: every right on a
  // file or directory; SY: SYSTEM; BA: Administrators.
  const descriptor = securityDescriptor(`D:P(A;OICI;FA;;;${windowsUserSid()})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`);
  try {
    if (kernel32.CreateDirectoryW(wide(directory), securityAttributes(descriptor))) return true;
    const code = kernel32.GetLastError();
    if (code === ERROR_ALREADY_EXISTS) return false;
    throw new WindowsApiError(`CreateDirectory(${directory})`, code);
  } finally {
    kernel32.LocalFree(address(descriptor));
  }
}

const CREATE_NEW = 1;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const ERROR_FILE_EXISTS = 80;

/**
 * As `windowsCreatePrivateDirectory`, for the empty file `file`: nobody else can open it, not even before something
 * is written into it. Answers false, changing nothing, when something exists at that path already. Throws a
 * WindowsApiError otherwise. A drive without access lists (FAT, exFAT) takes no notice of the list.
 */
export function windowsCreatePrivateFile(file: string): boolean {
  const { kernel32 } = loaded();
  const descriptor = securityDescriptor(`D:P(A;;FA;;;${windowsUserSid()})(A;;FA;;;SY)(A;;FA;;;BA)`);
  try {
    const handle = kernel32.CreateFileW(wide(path.win32.toNamespacedPath(file)), GENERIC_WRITE, 0, securityAttributes(descriptor), CREATE_NEW, FILE_ATTRIBUTE_NORMAL, null);
    if (handle !== -1n) {
      kernel32.CloseHandle(handle);
      return true;
    }
    const code = kernel32.GetLastError();
    if (code === ERROR_FILE_EXISTS || code === ERROR_ALREADY_EXISTS) return false;
    throw new WindowsApiError(`CreateFile(${file})`, code);
  } finally {
    kernel32.LocalFree(address(descriptor));
  }
}

/** The security descriptor `sddl` describes, in memory its caller frees with LocalFree. */
function securityDescriptor(sddl: string): bigint {
  const { kernel32, advapi32 } = loaded();
  const descriptor = new BigUint64Array(1);
  if (!advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), SDDL_REVISION_1, descriptor, null))
    throw new WindowsApiError("ConvertStringSecurityDescriptorToSecurityDescriptor", kernel32.GetLastError());
  return descriptor[0]!;
}

/** A SECURITY_ATTRIBUTES with `descriptor` and handles not inherited: { DWORD nLength; LPVOID lpSecurityDescriptor;
 * BOOL bInheritHandle }, 24 bytes on 64-bit Windows. */
function securityAttributes(descriptor: bigint): Uint8Array {
  const attributes = new Uint8Array(24);
  const view = new DataView(attributes.buffer);
  view.setUint32(0, 24, true);
  view.setBigUint64(8, descriptor, true);
  return attributes;
}

/** The named job `name` with `access`, or null when no job has that name: it
 * never existed, or its last process ended and its last handle closed. */
export function windowsOpenJob(name: string, access: number): WindowsHandle | null {
  const { kernel32 } = loaded();
  const job = kernel32.OpenJobObjectW(access, 0, wide(name));
  if (job) return job;
  const code = kernel32.GetLastError();
  if (code === ERROR_FILE_NOT_FOUND) return null;
  throw new WindowsApiError(`OpenJobObject(${name})`, code);
}

/** Puts this process into `job` (it needs JOB_OBJECT_ASSIGN_PROCESS): every
 * process it starts from then on is in the job too. */
export function windowsJoinJob(job: WindowsHandle): void {
  const { kernel32 } = loaded();
  if (!kernel32.AssignProcessToJobObject(job, address(CURRENT_PROCESS))) throw new WindowsApiError("AssignProcessToJobObject", kernel32.GetLastError());
}

/** The processes `job` holds now (it needs JOB_OBJECT_QUERY). */
export function windowsJobProcessIds(job: WindowsHandle): number[] {
  const { kernel32 } = loaded();
  for (let capacity = 64; capacity <= 1 << 16; capacity *= 4) {
    // JOBOBJECT_BASIC_PROCESS_ID_LIST: { DWORD assigned; DWORD listed; ULONG_PTR ids[] }.
    const buffer = new Uint8Array(8 + 8 * capacity);
    if (kernel32.QueryInformationJobObject(job, JOB_OBJECT_BASIC_PROCESS_ID_LIST, buffer, buffer.byteLength, null)) {
      const view = new DataView(buffer.buffer);
      const listed = Math.min(view.getUint32(4, true), capacity);
      return Array.from({ length: listed }, (_, index) => Number(view.getBigUint64(8 + index * 8, true))).filter((pid) => pid > 0);
    }
    const code = kernel32.GetLastError();
    if (code !== ERROR_MORE_DATA) throw new WindowsApiError("QueryInformationJobObject", code);
  }
  throw new Error("A job held more than 65536 processes");
}

/** This machine's memory: what is installed, and what programs can get without
 * anything being paged out (Task Manager's Available). */
export function windowsMemoryStatus(): { totalBytes: number; availableBytes: number } {
  const { kernel32 } = loaded();
  // MEMORYSTATUSEX: { DWORD length; DWORD load; DWORDLONG totalPhys, availPhys, … }. How much more it could promise
  // (availPageFile) says nothing here: Windows lets that run low before it makes its page file larger.
  const buffer = new Uint8Array(64), view = new DataView(buffer.buffer);
  view.setUint32(0, buffer.byteLength, true);
  if (!kernel32.GlobalMemoryStatusEx(buffer)) throw new WindowsApiError("GlobalMemoryStatusEx", kernel32.GetLastError());
  return { totalBytes: Number(view.getBigUint64(8, true)), availableBytes: Number(view.getBigUint64(16, true)) };
}

/** The memory process `pid` holds that no other process shares, in memory or
 * paged out (its private commit); null when it is gone or not ours to ask. */
export function windowsProcessMemory(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffff_ffff) return null;
  const { kernel32 } = loaded();
  const handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return null;
  try {
    // PROCESS_MEMORY_COUNTERS_EX: two DWORDs, then SIZE_Ts; PrivateUsage is the last, at 72.
    const buffer = new Uint8Array(80), view = new DataView(buffer.buffer);
    view.setUint32(0, buffer.byteLength, true);
    return kernel32.K32GetProcessMemoryInfo(handle, buffer, buffer.byteLength) ? Number(view.getBigUint64(72, true)) : null;
  } finally {
    kernel32.CloseHandle(handle);
  }
}

/** Ends every process of `job` at once, with `exitCode` (it needs
 * JOB_OBJECT_TERMINATE): Windows' kill, which nothing can refuse. */
export function windowsTerminateJob(job: WindowsHandle, exitCode: number): void {
  const { kernel32 } = loaded();
  if (!kernel32.TerminateJobObject(job, exitCode >>> 0)) throw new WindowsApiError("TerminateJobObject", kernel32.GetLastError());
}

/**
 * Puts process `pid`, which this process just started, into a job of its own that ends with its last handle: every
 * process it starts from then on is in the job too, and all of them end when the caller closes the handle it gets, or
 * when this process ends. Null when the process is gone already. What it started before this call is not in the job,
 * so call it right after the start.
 */
export function windowsHoldProcess(pid: number): WindowsHandle | null {
  const { kernel32 } = loaded();
  const target = kernel32.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, 0, pid);
  if (!target) {
    const code = kernel32.GetLastError();
    if (code === ERROR_INVALID_PARAMETER) return null;
    throw new WindowsApiError(`OpenProcess(${pid})`, code);
  }
  try {
    const job = kernel32.CreateJobObjectW(null, null);
    if (!job) throw new WindowsApiError("CreateJobObject", kernel32.GetLastError());
    try {
      // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, 144 bytes on 64-bit Windows, LimitFlags at 16.
      const limits = new Uint8Array(144);
      new DataView(limits.buffer).setUint32(16, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);
      if (!kernel32.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, limits, limits.byteLength))
        throw new WindowsApiError("SetInformationJobObject", kernel32.GetLastError());
      if (kernel32.AssignProcessToJobObject(job, target)) return job;
      const code = kernel32.GetLastError();
      // Access denied: the process ended meanwhile.
      if (code !== ERROR_ACCESS_DENIED) throw new WindowsApiError("AssignProcessToJobObject", code);
      kernel32.CloseHandle(job);
      return null;
    } catch (error) {
      kernel32.CloseHandle(job);
      throw error;
    }
  } finally {
    kernel32.CloseHandle(target);
  }
}

/** Lets the processes this one starts from now on take Ctrl+C. One that was
 * started in a process group of its own, or by a process that ignores Ctrl+C,
 * ignores it itself and hands that on to everything it starts. */
export function windowsHearInterrupts(): void {
  loaded().kernel32.SetConsoleCtrlHandler(null, 0);
}

/**
 * Sends Ctrl+C to every process of the console that process `pid` uses, as a person who presses it there: the polite
 * stop of a console program, on which Git removes its lock files. This process gives up its own console for it, so it is
 * for a process that does nothing else and then ends. False when `pid` is gone or has no console.
 */
export function windowsInterruptConsole(pid: number): boolean {
  const { kernel32 } = loaded();
  kernel32.FreeConsole();
  if (!kernel32.AttachConsole(pid)) return false;
  // This process is on that console now too, and ignores its own Ctrl+C.
  kernel32.SetConsoleCtrlHandler(null, 1);
  return !!kernel32.GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
}

const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const IO_REPARSE_TAG_SYMLINK = 0xa000_000c;
const IO_REPARSE_TAG_MOUNT_POINT = 0xa000_0003;

/**
 * Whether `file` is something Windows keeps beside files and links, such as an AF_UNIX socket or a Store app's
 * launcher: `lstat` fails for it (EACCES) as for a file this account may not look at. False when nothing is there.
 */
export function windowsSpecialFile(file: string): boolean {
  const { kernel32 } = loaded();
  // WIN32_FIND_DATAW, 592 bytes: dwFileAttributes at 0, and for a reparse point its tag at 36.
  const found = new Uint8Array(592);
  const search = kernel32.FindFirstFileW(wide(path.win32.toNamespacedPath(file)), found);
  if (search === -1n) return false;
  kernel32.FindClose(search);
  const view = new DataView(found.buffer);
  const tag = view.getUint32(36, true);
  return (view.getUint32(0, true) & FILE_ATTRIBUTE_REPARSE_POINT) !== 0 && tag !== IO_REPARSE_TAG_SYMLINK && tag !== IO_REPARSE_TAG_MOUNT_POINT;
}

const DELETE_ACCESS = 0x0001_0000;
const FILE_SHARE_ALL = 0x7;
const OPEN_EXISTING = 3;
const FILE_FLAG_BACKUP_SEMANTICS = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x0020_0000;
/** SetFileInformationByHandle's class for a rename with flags (Windows 10 1709+). */
const FILE_RENAME_INFO_EX = 22;
const FILE_RENAME_REPLACE_IF_EXISTS = 0x1;
const FILE_RENAME_POSIX_SEMANTICS = 0x2;
const FILE_RENAME_IGNORE_READONLY_ATTRIBUTE = 0x40;

/**
 * Renames the file `from` over `to` as macOS and Linux do: also while another program has `to` open, as long as it opened
 * it for others to delete (as Node.js and most editors do), and also where `to` is read-only. A plain rename is refused
 * then. Both are absolute paths on one volume. Throws a WindowsApiError otherwise: 32 when a program keeps `to` for
 * itself, 5 when it may not be replaced.
 */
export function windowsReplaceFile(from: string, to: string): void {
  const { kernel32 } = loaded();
  const file = kernel32.CreateFileW(wide(path.win32.toNamespacedPath(from)), DELETE_ACCESS | SYNCHRONIZE, FILE_SHARE_ALL, null, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null);
  if (file === -1n) throw new WindowsApiError(`CreateFile(${from})`, kernel32.GetLastError());
  try {
    // FILE_RENAME_INFO: { DWORD Flags; HANDLE RootDirectory; DWORD FileNameLength; WCHAR FileName[]; }, the name at 20.
    const name = Buffer.from(path.win32.toNamespacedPath(to), "utf16le");
    const rename = new Uint8Array(20 + name.length + 2);
    const view = new DataView(rename.buffer);
    view.setUint32(0, FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS | FILE_RENAME_IGNORE_READONLY_ATTRIBUTE, true);
    view.setUint32(16, name.length, true);
    rename.set(name, 20);
    if (!kernel32.SetFileInformationByHandle(file, FILE_RENAME_INFO_EX, rename, rename.byteLength)) throw new WindowsApiError(`Rename(${from}, ${to})`, kernel32.GetLastError());
  } finally {
    kernel32.CloseHandle(file);
  }
}

/** NtFlushBuffersFileEx's flag to hand a file's data and metadata to the drive without waiting until it has them for good. */
const FLUSH_FLAGS_NO_SYNC = 0x2;
const GENERIC_READ = 0x8000_0000;
const GENERIC_WRITE = 0x4000_0000;

/**
 * Hands what Windows still holds of a file to its drive, whose own cache may keep it: for thousands of files, where an
 * fsync would wait for the drive each time. An fsync of any file on that drive afterwards makes all of them durable.
 * False where the file can't be opened to be written (gone, read-only, or a program keeps it to itself) or flushed.
 */
export function windowsWriteOut(file: string): boolean {
  const { kernel32, ntdll } = loaded();
  const handle = kernel32.CreateFileW(wide(path.win32.toNamespacedPath(file)), GENERIC_WRITE, FILE_SHARE_ALL, null, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, null);
  if (handle === -1n) return false;
  try {
    return ntdll.NtFlushBuffersFileEx(handle, FLUSH_FLAGS_NO_SYNC, null, 0, new Uint8Array(16)) === 0;
  } finally {
    kernel32.CloseHandle(handle);
  }
}

const ENABLE_MOUSE_INPUT = 0x10;
const ENABLE_INSERT_MODE = 0x20;
const ENABLE_QUICK_EDIT_MODE = 0x40;
const ENABLE_EXTENDED_FLAGS = 0x80;
const ENABLE_AUTO_POSITION = 0x100;
/** The flags of a console's window, which only count together with the third of them. */
const WINDOW_FLAGS = ENABLE_INSERT_MODE | ENABLE_QUICK_EDIT_MODE | ENABLE_EXTENDED_FLAGS | ENABLE_AUTO_POSITION;

/**
 * Switches off that a click into this process's console window selects something there, and returns what gives the window
 * its flags back; null where there is nothing to switch off. While something is selected, Windows' own console lets no
 * program write, so a client that writes a line stands still, with all it does, until somebody presses Esc there. (Windows
 * Terminal selects by itself and doesn't hold a program up.) The flags are the window's: they count for each program in it.
 *
 * The mouse goes with it. Without QuickEdit a console hands it to its program, which reads none of it: the wheel would no
 * longer scroll the window, and Windows Terminal would neither select nor scroll by it.
 */
export function windowsClicksSelectNothing(): (() => void) | null {
  const { kernel32 } = loaded();
  /** Runs `change` on the window's present flags and sets what it returns: the flags before, or null without a console. */
  const change = (next: (flags: number) => number): number | null => {
    // The console itself, also where this process's input is a file or nothing.
    const input = kernel32.CreateFileW(wide("CONIN$"), GENERIC_READ + GENERIC_WRITE, FILE_SHARE_ALL, null, OPEN_EXISTING, 0, null);
    if (input === -1n) return null;
    try {
      const mode = new Uint32Array(1);
      if (!kernel32.GetConsoleMode(input, mode)) return null;
      // A window whose flags no program has set doesn't name them: these are Windows' own.
      const flags = (mode[0]! & ENABLE_EXTENDED_FLAGS ? mode[0]! & WINDOW_FLAGS : WINDOW_FLAGS) | (mode[0]! & ENABLE_MOUSE_INPUT);
      kernel32.SetConsoleMode(input, (mode[0]! & ~(WINDOW_FLAGS | ENABLE_MOUSE_INPUT)) | next(flags));
      return flags;
    } finally {
      kernel32.CloseHandle(input);
    }
  };
  const off = ENABLE_QUICK_EDIT_MODE | ENABLE_MOUSE_INPUT, before = change((flags) => flags & ~off);
  return before === null || !(before & off) ? null : () => void change(() => before);
}

/**
 * Sends Ctrl+Break to process group `group`: a console program's polite stop,
 * the one a process group can get (Ctrl+C can't be sent to one). Windows sends
 * console events only within a console, so this process attaches to the
 * console of the first of `candidates` that has one, sends it, and detaches
 * again. Only for a process without a console of its own (AttachConsole
 * refuses one that has one), which must not be in `group`: a member of the
 * group that is attached to the console gets the event too. Returns the PID
 * whose console it used; null when none of them had one.
 */
export function windowsBreakProcessGroup(candidates: readonly number[], group: number): number | null {
  const { kernel32 } = loaded();
  for (const pid of candidates) {
    if (!kernel32.AttachConsole(pid)) continue;
    try {
      if (kernel32.GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, group)) return pid;
    } finally {
      kernel32.FreeConsole();
    }
  }
  return null;
}

/** A handle to process `pid` for its exit code, which keeps the process (and
 * its PID) from going away while it is open; null when no process has the PID. */
export function windowsOpenProcess(pid: number): WindowsHandle | null {
  const { kernel32 } = loaded();
  const handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
  if (handle) return handle;
  const code = kernel32.GetLastError();
  if (code === ERROR_INVALID_PARAMETER) return null;
  throw new WindowsApiError(`OpenProcess(${pid})`, code);
}

/** The exit code of the process `handle` opens, all 32 bits of it, as Windows'
 * own tools show it (cmd's %ERRORLEVEL%, PowerShell's $LASTEXITCODE): a
 * signed number, so Ctrl+C's STATUS_CONTROL_C_EXIT (0xC000013A) is
 * -1073741510. Bun's child processes report only its low 8 bits (58 for
 * that one). Null while the process runs (an exit code of 259, STILL_ACTIVE,
 * reads as running too). */
export function windowsExitCode(handle: WindowsHandle): number | null {
  const { kernel32 } = loaded();
  const code = new Uint32Array(1);
  if (!kernel32.GetExitCodeProcess(handle, code)) throw new WindowsApiError("GetExitCodeProcess", kernel32.GetLastError());
  return code[0] === STILL_ACTIVE ? null : code[0]! | 0;
}

/** Ends this process at once with `code`, all 32 bits of it: Bun's
 * `process.exit` keeps only the low 8. Nothing else runs afterwards. */
export function windowsExitProcess(code: number): never {
  loaded().kernel32.ExitProcess(code >>> 0);
  throw new Error("ExitProcess returned");
}
