/**
 * The program that reaches a computer's window from inside the computer.
 *
 * The window of a macOS VM offers the VM its own screen, keyboard and pointer
 * on a socket that exists only between the two, and puts the program that
 * connects to it into a folder it shares with the VM. Started as
 * `guest-screen`, it passes its standard input and output through to the
 * window (connection.ts). Two more uses don't reach the window:
 *
 * - `--secure-input` says whether a password field has the focus in this
 *   login session, and which key types each character on its keyboard layout;
 * - `--paste` puts a text on the clipboard, and what was there back
 *   afterwards.
 */
import { execFile, spawn } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";
import { namedKeyLayout, US_KEYBOARD, type Keyboard } from "@ricsam/r5d-api/computer-keys";
import { hostEnvironment } from "../runtime/host-environment";
import type { LayoutKeys } from "./input";
import { sharedFolder, VM_COMPUTER_PROGRAM } from "./shared-folder";

/** Names another program with the same behaviour, on any system: for development and tests. */
export const COMPUTER_PROGRAM_VARIABLE = "OTTI_COMPUTER_PROGRAM";
const HELPER_TIMEOUT_MS = 10_000;
/** How long the paste helper may take to put the clipboard back. */
const PASTE_END_TIMEOUT_MS = 5_000;

/** What a program prints; rejects with its last word when it fails. */
export const run = (file: string, args: readonly string[], timeout: number) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, [...args], { timeout, maxBuffer: 1024 * 1024, env: hostEnvironment(), windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(lastLine(stderr) || (error.killed ? `It didn't answer within ${timeout / 1000} s.` : error.message.split("\n")[0]!)));
      else resolve(stdout);
    });
  });
/** The last line of what a program said, short enough for a log line or a message. */
export const lastLine = (text: string) => (text.trim().split("\n").at(-1) ?? "").trim().slice(0, 300);

/** Whether this Mac is a virtual machine. */
const inVirtualMac = async () => (await run("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], HELPER_TIMEOUT_MS).catch(() => "")).trim() === "1";
let virtualMac: Promise<boolean> | undefined;

/** The program's file: undefined on a machine that never has one, and null while it has none, such as a VM whose window
 * is an earlier version. In a VM that was paused, the folder it is in may have to be mounted anew first. */
export async function findComputerProgram(environment: Record<string, string | undefined> = process.env): Promise<string | null | undefined> {
  const given = environment[COMPUTER_PROGRAM_VARIABLE];
  if (given) return given;
  if (process.platform !== "darwin" || !(await (virtualMac ??= inVirtualMac()))) return undefined;
  const isThere = () =>
    fs.access(VM_COMPUTER_PROGRAM, constants.X_OK).then(
      () => true,
      () => false,
    );
  for (;;) {
    const since = performance.now();
    if (await isThere()) return VM_COMPUTER_PROGRAM;
    if (!(await sharedFolder.mountAnew(since))) return null;
  }
}

const LayoutMap = z.record(z.string().min(1).max(16), z.object({ code: z.number().int().min(0).max(127), shift: z.boolean().optional(), option: z.boolean().optional() }));
const InputState = z.object({ secure: z.boolean(), layout: z.string().max(300).nullish(), characters: LayoutMap.optional(), command: LayoutMap.optional() });
/** Layouts whose keys type what a U.S. keyboard's do, for a program that doesn't name the keys itself. */
const US_LAYOUTS = new Set(["com.apple.keylayout.US", "com.apple.keylayout.ABC", "com.apple.keylayout.USExtended"]);

/** What the keyboard is typing into. */
export type LoginInput = {
  /** A password field has the focus. */
  secure: boolean;
  keyboard: Keyboard;
  /** Whether `keyboard` is known to type what it says: false on another layout than a U.S. one whose keys weren't named. */
  known: boolean;
  /** The ID of the layout, or of the input method that is on instead. */
  layout?: string;
  characters?: LayoutKeys;
};

/** Asks the program what has the focus and which keyboard layout is on. */
export async function loginInput(program: string): Promise<LoginInput> {
  await sharedFolder.settled();
  const { secure, layout, characters, command } = InputState.parse(JSON.parse(await run(program, ["guest-screen", "--secure-input"], HELPER_TIMEOUT_MS)));
  const on = { secure, ...(layout ? { layout } : {}) };
  if (characters && Object.keys(characters).length) return { ...on, known: true, characters, keyboard: { typing: namedKeyLayout(characters), ...(command ? { command: namedKeyLayout(command) } : {}) } };
  return { ...on, known: !layout || US_LAYOUTS.has(layout), keyboard: US_KEYBOARD };
}

const PasteReady = z.object({ ready: z.literal(true), restores: z.boolean().optional() });

/** Puts `text` on the clipboard, for a paste. `end` puts back what was there, which `restores` says it can. */
export async function beginPaste(program: string, text: string): Promise<{ restores: boolean; end(): Promise<void> }> {
  await sharedFolder.settled();
  return new Promise((resolve, reject) => {
    const child = spawn(program, ["guest-screen", "--paste"], { stdio: ["pipe", "pipe", "pipe"], env: hostEnvironment(), windowsHide: true });
    const exited = new Promise<void>((done) => {
      child.once("exit", () => done());
      child.once("error", () => done());
    });
    let said = "";
    child.stderr.on("data", (chunk: Buffer) => (said = `${said}${chunk.toString("utf8")}`.slice(-2_000)));
    // A helper that ended already takes no more input.
    child.stdin.on("error", () => undefined);
    const failed = (reason: string) => {
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(new Error(lastLine(said) || reason));
    };
    const timer = setTimeout(() => failed(`It didn't answer within ${HELPER_TIMEOUT_MS / 1000} s.`), HELPER_TIMEOUT_MS);
    child.once("error", (error) => failed(error.message));
    child.once("close", () => failed("It ended without an answer."));
    createInterface({ input: child.stdout }).once("line", (line) => {
      let ready: z.infer<typeof PasteReady>;
      try {
        ready = PasteReady.parse(JSON.parse(line));
      } catch {
        return failed("It answered something else.");
      }
      clearTimeout(timer);
      resolve({
        restores: ready.restores !== false,
        async end() {
          child.stdin.end();
          const late = setTimeout(() => child.kill("SIGKILL"), PASTE_END_TIMEOUT_MS);
          await exited;
          clearTimeout(late);
        },
      });
    });
    child.stdin.write(`${JSON.stringify({ text })}\n`);
  });
}
