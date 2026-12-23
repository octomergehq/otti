import { setTimeout as sleep } from "node:timers/promises";
import type { TextLine } from "../kvm/control";
import { centerOf, VmScreen } from "../kvm/screen";

/** A screen of the first login's assistant and what setup answers there: when every `when` pattern matches a line of
 * the screen's text, it clicks the line `click` matches (of several, the topmost or the bottommost). */
type Answer = { name: string; when: RegExp[]; click: RegExp; pick?: "topmost" | "bottommost" };

/** What macOS's first login assistant (MiniBuddy) asks an account created outside Setup Assistant, and setup's
 * answers: no Apple Account, no FileVault (it would stop the automatic login), updates downloaded but not installed
 * by themselves, and otherwise its defaults. More specific screens come first. */
export const ASSISTANT_ANSWERS: Answer[] = [
  { name: "skip the Apple Account", when: [/are you sure you want to skip/i], click: /^skip$/i },
  { name: "continue without FileVault", when: [/without filevault|will not be securely encrypted/i], click: /^continue$/i, pick: "topmost" },
  { name: "sign in to an Apple Account later", when: [/sign in later in settings/i], click: /sign in later in settings/i },
  { name: "open the other sign-in options", when: [/sign in to your apple account/i, /other sign-in options/i], click: /other sign-in options/i },
  { name: "not now for FileVault", when: [/ready for filevault/i], click: /^not now$/i },
  { name: "download updates without installing them", when: [/update mac automatically/i], click: /only download automatically/i },
  { name: "get started", when: [/^get started$/i], click: /^get started$/i },
  { name: "continue", when: [/^continue$/i], click: /^continue$/i, pick: "bottommost" },
];

/** The answer for a screen, and the line to click, or null when none fits. */
export function chooseAnswer(lines: readonly TextLine[]): { answer: Answer; line: TextLine } | null {
  const texts = lines.map((line) => line.text.trim());
  for (const answer of ASSISTANT_ANSWERS) {
    if (!answer.when.every((pattern) => texts.some((text) => pattern.test(text)))) continue;
    const targets = lines.filter((line) => answer.click.test(line.text.trim()));
    if (targets.length === 0) continue;
    const sorted = [...targets].sort((left, right) => left.y - right.y);
    return { answer, line: answer.pick === "bottommost" ? sorted[sorted.length - 1]! : sorted[0]! };
  }
  return null;
}

/** Answers the first login's assistant through the VM's KVM, reading its screens with text recognition, until
 * `running` says it has quit. */
export async function answerFirstLoginAssistant(
  vm: { name: string; stateRoot?: string },
  running: () => Promise<boolean>,
  onAnswer: (name: string) => void,
): Promise<void> {
  const screen = new VmScreen(vm);
  let idle = 0;
  for (let round = 0; round < 40; round += 1) {
    if (!(await running())) return;
    const lines = await screen.text();
    const choice = chooseAnswer(lines);
    if (!choice) {
      // Between screens, or one that is still loading.
      idle += 1;
      if (idle > 10) break;
      await sleep(3_000);
      continue;
    }
    idle = 0;
    onAnswer(choice.answer.name);
    await screen.click(centerOf(choice.line));
    await sleep(2_500);
  }
  if (await running()) throw new Error("The first login's assistant in the VM didn't finish: it shows a screen setup doesn't know.");
}
