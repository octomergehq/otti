import { z } from "zod";
import { RuntimeId } from "./runtime-protocol";

/**
 * Computer use: the screen, keyboard and pointer of a computer that a worker
 * reaches, for the agents of its account.
 *
 * A worker that runs in a macOS VM asks the VM's own window for its screen,
 * and reports the computer in its poll metadata under
 * `COMPUTERS_METADATA_KEY` while that window answers. The server sends it
 * requests of the kind `COMPUTER_REQUEST_KIND`:
 *
 * - `act` runs a short list of steps (click, type, press keys, …) in order and
 *   stops at the first that fails. It is a mutation with a durable receipt: a
 *   worker never runs one a second time, and one that a stop of the worker
 *   interrupted answers which steps ran.
 * - `look` only reads: the text on the screen and a picture of it.
 * - `cancel` keeps an `act` from starting its next step.
 *
 * Every point and size is in the computer's own screen pixels, from the top
 * left. The pixels of the picture an agent is shown are the server's affair.
 */
export const COMPUTER_REQUEST_KIND = "computer";
/** The capability flag of a worker that answers these requests, whether or not it reaches a computer now. */
export const COMPUTER_USE_CAPABILITY = "computerUse";
/** Where a worker reports the computers it reaches (`WorkerComputer`), in its registration and poll metadata. */
export const COMPUTERS_METADATA_KEY = "computers";

export const COMPUTER_LIMITS = {
  /** Steps of one `act`. */
  steps: 20,
  /** Characters of one typed text. */
  text: 10_000,
  /** Characters of the words a step points at or waits for. */
  words: 200,
  /** Keys one step presses after each other. */
  presses: 50,
  /** How far one step scrolls, in the screen's pixels. */
  scrollDistance: 20_000,
  /** How long one step waits, in seconds. */
  waitSeconds: 60,
  /** How long one `act` may take, in milliseconds: it starts no step after that. */
  budgetMs: 100_000,
  /** Lines of text a `look` answers. */
  lines: 300,
} as const;

/** A computer's name: a VM's is its worker's label. */
export const ComputerName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/);
const pixels = z.number().int().min(1).max(32_768);
export const ComputerScreen = z.object({ width: pixels, height: pixels });
export type ComputerScreen = z.infer<typeof ComputerScreen>;
const coordinate = z.number().int().min(0).max(32_767);
export const ComputerPoint = z.object({ x: coordinate, y: coordinate });
export type ComputerPoint = z.infer<typeof ComputerPoint>;

/** One computer a worker reaches, as it reports it. */
export const WorkerComputer = z.object({
  /** Its worker's label: a server takes it under no other name, since a worker could claim any. */
  name: ComputerName,
  /** What it is: `macos-vm`, the VM the worker runs in. Others may follow, so a reader shows an unknown one as it is. */
  kind: z.string().min(1).max(40),
  screen: ComputerScreen,
  /** Whether it can type its account's password by itself. */
  password: z.boolean(),
  /** The version of the protocol its window speaks. */
  protocol: z.number().int().positive(),
});
export type WorkerComputer = z.infer<typeof WorkerComputer>;

/** The computers in a worker's metadata, read defensively: none from a worker whose release doesn't answer computer
 * requests (metadata an earlier release left may still name some), and none of the malformed ones. */
export function workerComputers(metadata: Record<string, unknown> | null | undefined): WorkerComputer[] {
  const capabilities = metadata?.capabilities;
  if (!capabilities || typeof capabilities !== "object" || (capabilities as Record<string, unknown>)[COMPUTER_USE_CAPABILITY] !== true) return [];
  const reported = metadata?.[COMPUTERS_METADATA_KEY];
  return (Array.isArray(reported) ? reported : []).slice(0, 16).flatMap((entry) => {
    const computer = WorkerComputer.safeParse(entry);
    return computer.success ? [computer.data] : [];
  });
}

/** A line of text on the screen, and its box. */
export const ComputerTextLine = z.object({
  text: z.string().max(2_000),
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
});
export type ComputerTextLine = z.infer<typeof ComputerTextLine>;

export const ComputerModifier = z.enum(["shift", "control", "option", "command"]);
const hold = z.array(ComputerModifier).max(4).optional();
const words = z.string().min(1).max(COMPUTER_LIMITS.words);
/** Where a step points: a point, or words shown on the screen. A step that may have neither uses the pointer's place. */
const target = { at: ComputerPoint.optional(), words: words.optional() };
const pointed = (step: { at?: unknown; words?: unknown }) => (step.at === undefined) !== (step.words === undefined);

export const COMPUTER_STEP_ACTIONS = ["click", "double_click", "right_click", "move", "drag", "scroll", "type", "key", "wait", "password"] as const;
export type ComputerStepAction = (typeof COMPUTER_STEP_ACTIONS)[number];

export const ComputerStep = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["click", "double_click", "right_click"]), ...target, hold }).strict().refine(pointed, "A click needs a point or words"),
  z.object({ action: z.literal("move"), ...target }).strict().refine(pointed, "A move needs a point or words"),
  z.object({ action: z.literal("drag"), from: ComputerPoint, to: ComputerPoint, hold }).strict(),
  z.object({ action: z.literal("scroll"), ...target, direction: z.enum(["up", "down", "left", "right"]), distance: z.number().int().min(1).max(COMPUTER_LIMITS.scrollDistance), hold }).strict(),
  z.object({ action: z.literal("type"), text: z.string().min(1).max(COMPUTER_LIMITS.text) }).strict(),
  /** Combinations as `parseCombinations` (computer-keys) reads them. */
  z.object({ action: z.literal("key"), keys: z.string().min(1).max(500) }).strict(),
  /** With words, until they show on the screen, at most that long. */
  z.object({ action: z.literal("wait"), seconds: z.number().min(0).max(COMPUTER_LIMITS.waitSeconds), words: words.optional() }).strict(),
  z.object({ action: z.literal("password") }).strict(),
]);
export type ComputerStep = z.infer<typeof ComputerStep>;

export const ComputerActCommand = z
  .object({
    method: z.literal("act"),
    id: RuntimeId,
    computer: ComputerName,
    /** The size of the screen the points are for: a step with a point is refused on a screen of another size. */
    screen: ComputerScreen.optional(),
    steps: z.array(ComputerStep).min(1).max(COMPUTER_LIMITS.steps),
    /** It starts no step once this long has passed. */
    budgetMs: z.number().int().min(1).max(COMPUTER_LIMITS.budgetMs),
  })
  .strict();
export type ComputerActCommand = z.infer<typeof ComputerActCommand>;
export const ComputerLookCommand = z
  .object({
    method: z.literal("look"),
    computer: ComputerName,
    /** Lets the screen come to rest first. */
    settle: z.boolean().optional(),
    text: z.boolean().optional(),
    image: z.boolean().optional(),
    /** Also saves the picture in the conversation's artifacts folder on this worker, under this name. */
    save: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\.png$/).optional(),
  })
  .strict();
export type ComputerLookCommand = z.infer<typeof ComputerLookCommand>;
export const ComputerCancelCommand = z.object({ method: z.literal("cancel"), id: RuntimeId, act: RuntimeId }).strict();
export type ComputerCancelCommand = z.infer<typeof ComputerCancelCommand>;

/** The relay request. `sessionId` is the conversation whose agent uses the computer. */
export const ComputerRequest = z
  .object({
    protocol: z.literal(1),
    userId: RuntimeId,
    sessionId: RuntimeId,
    kind: z.literal(COMPUTER_REQUEST_KIND),
    command: z.discriminatedUnion("method", [ComputerActCommand, ComputerLookCommand, ComputerCancelCommand]),
  })
  .strict();
export type ComputerRequest = z.infer<typeof ComputerRequest>;

/**
 * Why a step failed. Nothing was done for that step, except where `partial`
 * says that some of it may have been:
 *
 * - `words_not_found`: the words aren't on the screen (`lines`: what is);
 * - `words_ambiguous`: they are there several times (`lines`: where);
 * - `words_timeout`: they didn't show in time;
 * - `screen_changed`: the screen has another size than the points are for;
 * - `no_password_field`: no password field has the focus;
 * - `no_password`, `keychain_locked`: the computer can't type its password;
 * - `paste_refused`: a password field has the focus and took no pasted text;
 * - `cannot_type`: the text needs a paste, and the clipboard can't be used;
 * - `computer_failed`: its window refused or failed the input (`message`);
 * - `computer_lost`: its window stopped answering;
 * - `out_of_time`: the act's time was over before the step;
 * - `cancelled`: the act was cancelled before the step;
 * - `worker_stopped`: the worker stopped while the act ran, and answers this
 *   after its start;
 * - `user_took_over`: the user took the screen over before the step
 *   (`computer-takeover-protocol`).
 */
export const COMPUTER_STEP_FAILURES = [
  "words_not_found",
  "words_ambiguous",
  "words_timeout",
  "screen_changed",
  "no_password_field",
  "no_password",
  "keychain_locked",
  "paste_refused",
  "cannot_type",
  "computer_failed",
  "computer_lost",
  "out_of_time",
  "cancelled",
  "worker_stopped",
  "user_took_over",
] as const;
export type ComputerStepFailureCode = (typeof COMPUTER_STEP_FAILURES)[number];

/** The code of a request refused because the user has the screen: they took it over and use it themselves. */
export const COMPUTER_WITH_USER = "computer_with_user";

/** An `act`'s receipt: how many steps ran, from the first, and which one failed. The steps after it didn't run. */
export const ComputerActReceipt = z.object({
  computer: ComputerName,
  ran: z.number().int().min(0).max(COMPUTER_LIMITS.steps),
  failed: z
    .object({
      /** From 1. */
      step: z.number().int().min(1).max(COMPUTER_LIMITS.steps),
      /** One of `COMPUTER_STEP_FAILURES`; a later release may name others. */
      code: z.string().min(1).max(64),
      /** The window's own words. */
      message: z.string().max(1_000).optional(),
      /** Some of the step may have been done. */
      partial: z.literal(true).optional(),
      /** The places the words are at, or the lines on the screen, those most like the words first. */
      lines: z.array(ComputerTextLine).max(COMPUTER_LIMITS.lines).optional(),
      /** How many of `lines`, from the first, are like the words. */
      close: z.number().int().nonnegative().optional(),
      /** The screen's size now, for `screen_changed`. */
      screen: ComputerScreen.optional(),
    })
    .optional(),
  /** Where the steps that named words pointed, and what the clicks on a point hit: `label` is the text that was there. */
  pointed: z.array(z.object({ step: z.number().int().min(1), x: z.number().int(), y: z.number().int(), label: z.string().max(200).optional() })).optional(),
  /** Steps whose text was pasted: `kept` when that text stayed on the clipboard in place of what was there, `secure`
   * when a password field had the focus, some of which take no pasted text. */
  pasted: z.array(z.object({ step: z.number().int().min(1), kept: z.literal(true).optional(), secure: z.literal(true).optional() })).optional(),
});
export type ComputerActReceipt = z.infer<typeof ComputerActReceipt>;

/** A `look`'s answer. */
export const ComputerLookAnswer = z.object({
  computer: ComputerName,
  screen: ComputerScreen,
  /** False when the screen was still changing; absent when it wasn't asked to settle. */
  settled: z.boolean().optional(),
  lines: z.array(ComputerTextLine).max(COMPUTER_LIMITS.lines).optional(),
  image: z
    .object({
      mediaType: z.literal("image/png"),
      width: pixels,
      height: pixels,
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      base64: z.string(),
      /** Saved in the conversation's artifacts folder, as asked. */
      saved: z.boolean().optional(),
    })
    .optional(),
});
export type ComputerLookAnswer = z.infer<typeof ComputerLookAnswer>;

/** The largest picture of a screen an agent is shown: about what image models read without shrinking it themselves,
 * which would move every point they give. */
const IMAGE_BOX = { width: 1512, height: 982 };
/** A half-size picture is shown from this width on: below it the text of a screen at its own scale gets too small. */
const HALF_SIZE_MIN_WIDTH = 1000;

/** The size of the picture of `screen` an agent is shown: the screen itself when it fits the box; half of it for a
 * high-density (Retina) screen, whose text stays sharp that way; otherwise scaled down to fit. */
export function computerImageSize(screen: ComputerScreen): ComputerScreen {
  if (screen.width <= IMAGE_BOX.width && screen.height <= IMAGE_BOX.height) return { width: screen.width, height: screen.height };
  const half = { width: Math.round(screen.width / 2), height: Math.round(screen.height / 2) };
  if (half.width >= HALF_SIZE_MIN_WIDTH && half.width <= IMAGE_BOX.width && half.height <= IMAGE_BOX.height) return half;
  const scale = Math.min(IMAGE_BOX.width / screen.width, IMAGE_BOX.height / screen.height);
  return { width: Math.max(1, Math.round(screen.width * scale)), height: Math.max(1, Math.round(screen.height * scale)) };
}
