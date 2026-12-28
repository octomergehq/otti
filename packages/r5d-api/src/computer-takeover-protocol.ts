/**
 * Remote takeover of a computer's screen: the user watches the live screen of
 * a computer one of their workers reaches (`computer`), such as the macOS VM
 * the worker runs in, and takes it over to click and type, from any device.
 *
 *   viewer (web page) ──WebSocket──▶ web runtime hub ──WebSocket──▶ worker ──▶ the computer's window
 *     /api/user/computers/<name>/screen/stream    /api/personal/resources/worker/<id>/screen-stream
 *
 * Watching and using are two things here, unlike in a browser's tab. A
 * computer has one pointer and one keyboard, and the user's agents use them
 * too. So opening the page only watches, on any number of devices up to
 * COMPUTER_MAX_VIEWERS, and disturbs nobody. `take` gives one viewer the
 * pointer and the keyboard and holds the agents off, until it gives them back,
 * closes, or sends no input for COMPUTER_IDLE_MS.
 *
 * Pictures, their flow and the input of a hand are `takeover-protocol`'s.
 * Coordinates are the screen's own pixels, which the pictures' headers give.
 *
 * Shared by the worker, the web runtime and the web page: no Node or browser
 * imports.
 */
import { z } from "zod";
import { ComputerName } from "./computer";
import {
  TakeoverCapabilities,
  TakeoverCode,
  TakeoverKeyInput,
  TakeoverMouseInput,
  TakeoverPictureSettings,
  TakeoverStreamId,
  TakeoverTextInput,
  TakeoverWheelInput,
  type TakeoverEnd,
} from "./takeover-protocol";

/** The capability flag of a worker that streams the screens it reaches, whether or not it reaches one now. */
export const COMPUTER_TAKEOVER_CAPABILITY = "computerTakeover";
/** The field of a worker's poll answer that says the server relays such streams. */
export const COMPUTER_TAKEOVER_POLL_FIELD = "computerTakeover";

/** Pages that show one computer's screen at the same time. */
export const COMPUTER_MAX_VIEWERS = 4;
/** The user has the screen until this long passed without input of theirs: then agents get it back. */
export const COMPUTER_IDLE_MS = 5 * 60_000;
/** For this long before that, the page says when it will be. */
export const COMPUTER_IDLE_WARNING_MS = 60_000;
/** The worker sends its state at least this often while a stream runs, so that a silent computer shows. */
export const COMPUTER_ALIVE_MS = 3_000;
/** Characters of one pasted text. */
export const COMPUTER_MAX_PASTE = 50_000;

export const ComputerTakeoverConfiguration = z.object(TakeoverPictureSettings).strict();
export type ComputerTakeoverConfiguration = z.infer<typeof ComputerTakeoverConfiguration>;

/** One input event, in the screen's pixels. A `key` that goes down is one press of it, as often as it repeats. `paste`
 * is the text of the viewer's own clipboard. */
export const ComputerTakeoverInput = z.discriminatedUnion("kind", [
  TakeoverMouseInput,
  TakeoverWheelInput,
  TakeoverKeyInput,
  TakeoverTextInput,
  z.object({ kind: z.literal("paste"), text: z.string().min(1).max(COMPUTER_MAX_PASTE) }).strict(),
]);
export type ComputerTakeoverInput = z.infer<typeof ComputerTakeoverInput>;

/** A part of the screen, in its pixels. */
export const ComputerArea = z.object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().positive(), height: z.number().int().positive() });
export type ComputerArea = z.infer<typeof ComputerArea>;

/** The computer as the viewer shows it around the picture. */
export const ComputerTakeoverState = z.object({
  /** Whether its window answers. Pictures stop while it doesn't. */
  answers: z.boolean(),
  /** Whether it can type its account's password by itself. */
  password: z.boolean(),
  /** Whether a password field has the focus: looked at only while the user has the screen. */
  passwordField: z.boolean(),
  /** Where the window is that takes the typing, in the screen's pixels and cut to the screen; null when the computer
   * can't tell. Looked at only while the user has the screen; absent from an older worker. */
  front: ComputerArea.nullable().optional(),
});
export type ComputerTakeoverState = z.infer<typeof ComputerTakeoverState>;

/**
 * What became of something the user did, when the picture doesn't show it:
 *
 * - `no_password_field`: no password field has the focus, so the password wasn't typed;
 * - `no_password`, `keychain_locked`: the computer can't type its password;
 * - `paste_refused`: the password field took no pasted text, and some of the text has no key on the computer's keyboard;
 * - `cannot_type`: the computer's clipboard can't be used, and some of the text has no key;
 * - `input_failed`: its window refused or failed the input.
 */
export const COMPUTER_NOTICES = ["no_password_field", "no_password", "keychain_locked", "paste_refused", "cannot_type", "input_failed"] as const;
export type ComputerNotice = (typeof COMPUTER_NOTICES)[number];

const Pixel = z.number().int().min(0).max(32_767);

/** Web runtime → worker. */
export const ServerToWorkerScreenFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), capabilities: TakeoverCapabilities }).strict(),
  z.object({ type: z.literal("start"), streamId: TakeoverStreamId, computer: ComputerName, configuration: ComputerTakeoverConfiguration }).strict(),
  z.object({ type: z.literal("configure"), streamId: TakeoverStreamId, configuration: ComputerTakeoverConfiguration }).strict(),
  z.object({ type: z.literal("pause"), streamId: TakeoverStreamId }).strict(),
  z.object({ type: z.literal("resume"), streamId: TakeoverStreamId }).strict(),
  z.object({ type: z.literal("ack"), streamId: TakeoverStreamId, frame: z.number().int().nonnegative(), missed: z.literal(true).optional() }).strict(),
  // The user has the pointer and the keyboard, or gave them back. The first is answered with `control`: once no agent's
  // step runs any more, or that it can't be since the computer's window doesn't answer.
  z.object({ type: z.literal("control"), streamId: TakeoverStreamId, on: z.boolean() }).strict(),
  z.object({ type: z.literal("input"), streamId: TakeoverStreamId, event: ComputerTakeoverInput }).strict(),
  // Types the account's password, which only the computer's window knows, while a password field has the focus.
  z.object({ type: z.literal("password"), streamId: TakeoverStreamId }).strict(),
  z.object({ type: z.literal("stop"), streamId: TakeoverStreamId, reason: TakeoverCode }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
]);
export type ServerToWorkerScreenFrame = z.infer<typeof ServerToWorkerScreenFrame>;

/** Worker → web runtime (text frames; pictures are binary). */
export const WorkerToServerScreenFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), version: z.string().max(100), capabilities: TakeoverCapabilities }),
  z.object({ type: z.literal("started"), streamId: TakeoverStreamId, state: ComputerTakeoverState }),
  // Sent when it changed, and at least every COMPUTER_ALIVE_MS while the stream isn't paused.
  z.object({ type: z.literal("state"), streamId: TakeoverStreamId, state: ComputerTakeoverState }),
  // Where an agent, or the user on another device, put the pointer, which the pictures don't show; `pressed`: with a button down.
  z.object({ type: z.literal("pointer"), streamId: TakeoverStreamId, x: Pixel, y: Pixel, pressed: z.boolean() }),
  z.object({ type: z.literal("control"), streamId: TakeoverStreamId, on: z.boolean() }),
  // `code` is one of COMPUTER_NOTICES; a later release may name others.
  z.object({ type: z.literal("notice"), streamId: TakeoverStreamId, code: TakeoverCode, message: z.string().max(1_000).optional() }),
  z.object({ type: z.literal("stopped"), streamId: TakeoverStreamId, code: TakeoverCode, message: z.string().max(1_000) }),
  z.object({ type: z.literal("pong") }),
]);
export type WorkerToServerScreenFrame = z.infer<typeof WorkerToServerScreenFrame>;

/** Viewer → web runtime. The computer is fixed by the socket's address. The
 * first frame is `configure`; the stream starts with it. */
export const ViewerToServerScreenFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("configure"), configuration: ComputerTakeoverConfiguration }).strict(),
  z.object({ type: z.literal("pause") }).strict(),
  z.object({ type: z.literal("resume") }).strict(),
  // `missed`: the frame names a picture this viewer no longer has.
  z.object({ type: z.literal("ack"), frame: z.number().int().nonnegative(), missed: z.literal(true).optional() }).strict(),
  // Takes the screen over. `again`: this viewer had it when it lost its connection, and takes nothing if it no longer does.
  z.object({ type: z.literal("take"), again: z.literal(true).optional() }).strict(),
  // Gives the screen back, and goes on watching.
  z.object({ type: z.literal("release") }).strict(),
  // The user stays, without doing anything on the computer.
  z.object({ type: z.literal("stay") }).strict(),
  z.object({ type: z.literal("input"), event: ComputerTakeoverInput }).strict(),
  z.object({ type: z.literal("password") }).strict(),
  z.object({ type: z.literal("end") }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
  z.object({ type: z.literal("pong") }).strict(),
]);
export type ViewerToServerScreenFrame = z.infer<typeof ViewerToServerScreenFrame>;

/** Why a viewer that had the screen no longer has it. */
export type ComputerReleaseReason = "released" | "idle" | "other_device" | "expired";
/** Whether this viewer has the screen. `leftMs`: how long until agents get it back without input. `taking`: an agent's
 * step still ends. */
export type ComputerControl = { state: "watching"; reason?: ComputerReleaseReason } | { state: "taking" } | { state: "yours"; leftMs: number };

/** A chat in the web app: its name, null while it has none, and its address. */
export type ComputerChat = { sessionId: string; name: string | null; path: string | null };
/** Who else has the screen now, or wants it: the chat whose agent uses it, or the one that was refused it since the user
 * has it. `elsewhere`: the user has it on another page than this. */
export type ComputerUse = { usedBy: ComputerChat | null; askedBy: ComputerChat | null; elsewhere: boolean };

/** Web runtime → viewer (text frames; pictures are binary, as the worker sent them). */
export type ServerToViewerScreenFrame =
  // `restricted`: its worker is a restricted remote, a machine the user may not trust.
  | { type: "attached"; computer: { name: string; kind: string; restricted: boolean } }
  | { type: "started"; state: ComputerTakeoverState }
  | { type: "state"; state: ComputerTakeoverState }
  | { type: "pointer"; x: number; y: number; pressed: boolean }
  | ({ type: "control" } & ComputerControl)
  | ({ type: "use" } & ComputerUse)
  | { type: "notice"; code: string; message?: string }
  | ({ type: "ended" } & TakeoverEnd)
  | { type: "ping" }
  | { type: "pong" };
