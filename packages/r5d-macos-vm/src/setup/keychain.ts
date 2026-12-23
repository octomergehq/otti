import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";

/** The keychain service of the passwords setup generates for VMs' accounts, in this Mac's login keychain. */
export const KEYCHAIN_SERVICE = "dev.octomerge.macos-vm";
const SECURITY = "/usr/bin/security";

/** Letters and digits without look-alikes: a password the KVM can type on a U.S. keyboard and a person can read. */
const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

export function generatePassword(length = 24): string {
  let password = "";
  for (let index = 0; index < length; index += 1) password += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return password;
}

/** A VM account's password item: its account field is a random ID the VM's setup state keeps, so VMs of the same
 * name in other storage folders don't share one; its label names the VM for Keychain Access. */
export type KeychainItem = { account: string; label: string };

const SAFE_FIELD = /^[A-Za-z0-9][A-Za-z0-9 ._:()@-]{0,127}$/;

function checkItem(item: KeychainItem): void {
  if (!SAFE_FIELD.test(item.account) || !SAFE_FIELD.test(item.label)) throw new Error("Invalid keychain item name.");
}

type RunResult = { code: number; stdout: string; stderr: string };

function runSecurity(args: readonly string[], input?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

/** Stores `password` in the login keychain, replacing an earlier one. The password goes to `security` on standard
 * input (its interactive mode), never as an argument other processes could read; /usr/bin/security, which created the
 * item, reads it back without asking. */
export async function storePassword(item: KeychainItem, password: string): Promise<void> {
  checkItem(item);
  if (!/^[A-Za-z0-9]{8,128}$/.test(password)) throw new Error("Generated passwords hold 8 to 128 letters and digits.");
  const command = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a "${item.account}" -l "${item.label}" -T ${SECURITY} -w ${password}\n`;
  const result = await runSecurity(["-i"], command);
  // Interactive mode reports a failed command on standard error, not in its exit status.
  if (result.code !== 0 || /error|fail/i.test(result.stderr)) {
    throw new Error(`Could not store the VM account's password in the login keychain: ${result.stderr.trim() || `security exited ${result.code}`}`);
  }
  if ((await readPassword(item)) !== password) {
    throw new Error("The login keychain didn't keep the VM account's password: is it locked?");
  }
}

/** The stored password, or null when there is none. */
export async function readPassword(item: KeychainItem): Promise<string | null> {
  checkItem(item);
  const result = await runSecurity(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", item.account, "-w"]);
  if (result.code === 44) return null;
  if (result.code !== 0) {
    throw new Error(`Could not read the VM account's password from the login keychain: ${result.stderr.trim() || `security exited ${result.code}`}`);
  }
  return result.stdout.replace(/\n$/, "");
}

export async function deletePassword(item: KeychainItem): Promise<boolean> {
  checkItem(item);
  const result = await runSecurity(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", item.account]);
  if (result.code === 44) return false;
  if (result.code !== 0) throw new Error(`Could not delete the VM account's password: ${result.stderr.trim()}`);
  return true;
}

/** The shell script SSH runs for the password (SSH_ASKPASS): it prints the item's password. */
export function askpassScript(item: KeychainItem): string {
  checkItem(item);
  return `#!/bin/sh\nexec ${SECURITY} find-generic-password -s ${KEYCHAIN_SERVICE} -a '${item.account}' -w\n`;
}
