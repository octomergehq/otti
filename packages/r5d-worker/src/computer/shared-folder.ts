/**
 * The folder that a macOS VM's window shares with the VM, and that holds the
 * program which reaches the window (program.ts). macOS in the VM mounts it by
 * itself.
 *
 * After the VM was paused and resumed, the folder is still mounted, but the
 * files that were in use at the pause are missing from it, or macOS refuses to
 * start them: it goes by what it knew of them, and the new window's side
 * doesn't know that any more. Nothing on the Mac's side changes it. Unmounted
 * and mounted again, the folder is whole; whoever is logged in may do that,
 * and macOS asks nothing.
 */
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { hostEnvironment } from "../runtime/host-environment";

const VM_SHARED_FOLDER = "/Volumes/My Shared Files";
/** The part of it that our window puts there. A folder that another app shares with its VM has none, and is left alone. */
const PROGRAM_FOLDER = "Octomerge Screen";
/** The program in it, where the window of a macOS VM puts it. */
export const VM_COMPUTER_PROGRAM = `${VM_SHARED_FOLDER}/${PROGRAM_FOLDER}/OttiMacOSVM.app/Contents/MacOS/OttiMacOSVM`;
/** How long the folder is left alone after a go that didn't help. Mounting it anew closes what a person has open there in
 * the Finder, so when that alone doesn't help, it is left alone twice as long each time. */
const AGAIN_MIN_MS = 60_000;
const AGAIN_MAX_MS = 60 * 60_000;

/**
 * Unmounts the folder $1 if it is mounted, and mounts its device $2, for which it tries half a minute. It is one shell
 * that goes on when the worker ends meanwhile, so that the folder doesn't stay away.
 *
 * It forces nothing: macOS refuses to unmount the folder while a program has something in it open, or runs from it. One
 * that ends soon is waited for. Even then macOS lets go of what it knew of the files that nobody uses, which may bring
 * back the program $3.
 */
const MOUNT_ANEW = `
mounted() { /sbin/mount | /usr/bin/grep -qF " on $folder ("; }
folder=$1
for pause in 0 1 2 4; do
  /bin/sleep "$pause"
  mounted || break
  /usr/sbin/diskutil unmount "$folder" && break
  [ -x "$3" ] && exit 2
done
mounted && exit 2
for pause in 0 1 2 4 8 15; do
  /bin/sleep "$pause"
  /usr/sbin/diskutil mount "$2" && exit 0
done
exit 3
`;

class SharedFolder {
  /** Where it says what it did: the worker's log, once that is known. */
  log: (line: string) => void = () => undefined;
  private going: Promise<boolean> | null = null;
  /** When it was last mounted anew, or tried to be: from when until when. */
  private went = { from: Number.NEGATIVE_INFINITY, until: Number.NEGATIVE_INFINITY };
  /** How often it was mounted anew since the program in it last worked. */
  private vain = 0;
  /** Whether it has held our program. */
  private ours = false;
  /** Its device while it isn't mounted, because mounting it again failed. */
  private away: string | null = null;
  /** macOS refused to unmount it. */
  private refused = false;
  /** What it said last, which it doesn't say again. */
  private said = "";

  /** Whether `program` is the one in it, rather than one that was named (`COMPUTER_PROGRAM_VARIABLE`). */
  holds(program: string): boolean {
    return program === VM_COMPUTER_PROGRAM;
  }
  /** The program in it was started and reached the window. */
  works(): void {
    this.ours = true;
    this.went.from = Number.NEGATIVE_INFINITY;
    this.vain = 0;
    this.said = "";
  }
  /** Resolves once nobody is mounting it anew. */
  async settled(): Promise<void> {
    await this.going;
  }
  /**
   * Mounts it anew, for someone who can't find or start the program in it, and resolves with whether that is worth
   * another try. All who ask meanwhile wait for the same go, and who began to look (`since`, by `performance.now()`)
   * before one was over only looks again.
   */
  mountAnew(since: number): Promise<boolean> {
    if (!this.going && this.went.until > since) return Promise.resolve(true);
    return (this.going ??= this.go()
      .catch(() => false)
      .finally(() => (this.going = null)));
  }

  private async go(): Promise<boolean> {
    const alone = this.refused ? AGAIN_MIN_MS : Math.min(AGAIN_MAX_MS, AGAIN_MIN_MS * 2 ** Math.max(0, this.vain - 1));
    if (!this.away && performance.now() - this.went.from < alone) {
      if (this.refused)
        this.say(`since a pause of this VM the program for it can't be used, and macOS doesn't unmount the folder it is in, ${VM_SHARED_FOLDER}: close what has something in that folder open, and the worker mounts it anew within a minute, or restart macOS in this VM`);
      return false;
    }
    const device = (await this.device()) ?? this.away;
    if (!device) {
      if (this.ours) this.say(`the program for it isn't there any more, and the worker can't mount the folder it was in, ${VM_SHARED_FOLDER}, anew; a restart of macOS in this VM brings it back`);
      return false;
    }
    const from = performance.now();
    const status = await new Promise<number | null>((resolve) => {
      const shell = spawn("/bin/sh", ["-c", MOUNT_ANEW, "sh", VM_SHARED_FOLDER, device, VM_COMPUTER_PROGRAM], { stdio: "ignore", detached: true, env: hostEnvironment() });
      shell.once("error", () => resolve(null));
      shell.once("exit", resolve);
    });
    this.went = { from, until: performance.now() };
    this.refused = status === 2;
    this.away = status === 3 ? device : null;
    if (this.away) this.say(`macOS doesn't mount ${VM_SHARED_FOLDER} again, which holds the program for it; the worker goes on trying, and a restart of macOS in this VM brings it back too`);
    if (status === 0) {
      this.vain += 1;
      this.say("the program for it couldn't be used any more, as after a pause of this VM; mounted the folder it is in anew");
    }
    return status === 0 || this.refused;
  }
  private say(what: string): void {
    if (what !== this.said) this.log(`computer: no screen for agents: ${what}`);
    this.said = what;
  }
  /** The device it is mounted from, when it is ours. */
  private async device(): Promise<string | null> {
    this.ours ||= await fs.readdir(VM_SHARED_FOLDER).then(
      (names) => names.includes(PROGRAM_FOLDER),
      () => false,
    );
    if (!this.ours) return null;
    const mounts = await new Promise<string>((resolve) => execFile("/sbin/mount", { timeout: 10_000, env: hostEnvironment() }, (_error, stdout) => resolve(stdout)));
    const line = mounts.split("\n").find((mount) => mount.includes(` on ${VM_SHARED_FOLDER} (AppleVirtIOFS`));
    return (line && /^\/dev\/(disk\d+) /.exec(line)?.[1]) ?? null;
  }
}

/** One for the whole worker, whose parts all start the program. */
export const sharedFolder = new SharedFolder();
