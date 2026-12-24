// The words macOS uses when it shuts down, in every language it has: the VM's macOS may be set to any. They come from
// this Mac's own macOS, whose login window and Terminal show the same dialogs, with the English ones as the fallback.
import { execFile } from "node:child_process";

/** What macOS and Terminal say in one language. */
export type ShutdownWords = {
  /** "Are you sure you want to shut down your computer now?", with its buttons. */
  confirm: string;
  shutDown: string;
  restart: string;
  sleep: string;
  cancel: string;
  /** Why macOS hasn't shut down after all, with the app's name as `%@`, and the button that goes on. */
  interrupted: string[];
  tryAgain: string;
  /** Terminal's question about a window in which something runs, and the button that ends it. */
  terminalQuestion: string;
  terminate: string;
};

export const ENGLISH: ShutdownWords = {
  confirm: "Are you sure you want to shut down your computer now?",
  shutDown: "Shut Down",
  restart: "Restart",
  sleep: "Sleep",
  cancel: "Cancel",
  interrupted: [
    "“%@” interrupted shut down.",
    "An app has interrupted shut down.",
    "Your Mac hasn’t shut down because “%@” failed to quit. To continue shutting down, quit “%@”.",
    "Your Mac hasn’t shut down because an app failed to quit. To try to continue shutting down again, click Try Again.",
    "“%@” is not responding.",
  ],
  tryAgain: "Try Again",
  terminalQuestion: "Do you want to terminate running processes in this window?",
  terminate: "Terminate",
};

const LOGIN_WINDOW_STRINGS = "/System/Library/CoreServices/loginwindow.app/Contents/Resources/loginwindow.loctable";
const TERMINAL_STRINGS = "/System/Applications/Utilities/Terminal.app/Contents/Resources/Localizable.loctable";
const INTERRUPTED_KEYS = [
  "INTERRUPT_USER_CANCELED_TITLE_SHUTDOWN_STANDARD",
  "INTERRUPT_USER_CANCELED_TITLE_SHUTDOWN_STANDARD_UNKNOWN",
  "INTERRUPT_FAILED_TO_QUIT_TITLE_SHUTDOWN_STANDARD",
  "INTERRUPT_FAILED_TO_QUIT_TITLE_SHUTDOWN_STANDARD_UNKNOWN",
  "INTERRUPT_NOT_RESPONDING_TITLE_SHUTDOWN_STANDARD",
];

type Table = Record<string, Record<string, unknown>>;

/** A macOS table of localized strings (`language → key → text`), or none when this Mac hasn't got it. */
function readTable(file: string): Promise<Table> {
  return new Promise((resolve) => {
    execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve({});
      try {
        resolve(JSON.parse(stdout) as Table);
      } catch {
        resolve({});
      }
    });
  });
}

/** The words in every language, English first. */
export async function shutdownWords(): Promise<ShutdownWords[]> {
  const [loginWindow, terminal] = await Promise.all([readTable(LOGIN_WINDOW_STRINGS), readTable(TERMINAL_STRINGS)]);
  const words = [ENGLISH];
  for (const [language, strings] of Object.entries(loginWindow)) {
    const text = (key: string) => (typeof strings?.[key] === "string" ? (strings[key] as string) : "");
    const confirm = text("USER_POWER_BUTTON_MSG");
    const shutDown = text("SHUTDOWN_BUTTON");
    if (!confirm || !shutDown) continue;
    const terminalText = (key: string) => {
      const value = terminal[language]?.[key];
      return typeof value === "string" ? value : key;
    };
    words.push({
      confirm,
      shutDown,
      restart: text("RESTART_BUTTON"),
      sleep: text("SLEEP_BUTTON"),
      cancel: text("CANCEL_BUTTON"),
      interrupted: INTERRUPTED_KEYS.map(text).filter(Boolean),
      tryAgain: text("TRY_AGAIN_BUTTON"),
      terminalQuestion: terminalText(ENGLISH.terminalQuestion),
      terminate: terminalText(ENGLISH.terminate),
    });
  }
  return words;
}
