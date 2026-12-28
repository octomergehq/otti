/**
 * A finger on the screen of an iPhone or iPad in the iOS Simulator, made of what
 * scrolls everything else: the wheel. The Simulator takes no wheel there, and
 * the mouse button for a finger.
 *
 * The web page sends one finger's way as turns of the wheel, too, each with the
 * place where the finger is by then. So it can be told which it is, and since
 * when: a finger's place moves by just what was turned, from the place where
 * it came down, and the wheel's stays. Once a finger is lifted in motion, more
 * turns come from the place it left, for the way things go on by themselves.
 *
 * - **A finger** goes its own way, from the place where it came down, and is
 *   lifted where and as fast as the person lifted it. What it moves then flies
 *   on as on a real iPhone, so those further turns are dropped.
 * - **A wheel** moves a finger of its own from under the pointer, and brings to
 *   rest what it moved before the finger is lifted: that stops with the wheel.
 *   At the edge of the screen the finger comes back and goes on. Meanwhile a
 *   list flies on by itself and is caught again, twice; the third time it rests
 *   first, or iOS makes it faster and faster, as for a person who flicks.
 *
 * iOS takes a touch for a drag once it moved by 10 points (7 pixels in a small
 * window), and leaves out the whole move with which it got that far. So a drag
 * begins with a move of its own. It goes by the last two moves for the speed at
 * which things fly on, also when nothing moved for a while since: only moves
 * bring them to rest.
 */
import type { ComputerPoint } from "@ricsam/r5d-api/computer";
import type { ComputerArea } from "@ricsam/r5d-api/computer-takeover-protocol";

/** One thing the finger does: go to a point with or without touching the screen, and then wait. */
export type Touch = ComputerPoint & { down: boolean; wait: number };
/** A turn of the wheel, as the page sends it. */
export type Turn = ComputerPoint & { deltaX: number; deltaY: number };
export type Place = ComputerPoint & { at: number };

/** Between two moves, as a screen shows them, and the least between two of a person's finger, which come as the network
 * brings them. */
const MOVE_MS = 16;
const MOVES_MS = 6;
/** The longest move of a person's finger, in pixels. */
const JUMP = 24;
/** The pointer is there before the finger goes down. */
const THERE_MS = 20;
/** How long the finger is down before its first move, and that takes before the next. iOS looks at a finger once for each
 * picture, and would take two that are closer for one move. What still flies it catches at once. */
const TOUCHES = { down: 33, first: 24 };
const CATCHES = { down: 16, first: 16 };
/** How often a wheel's finger lets go of what it moves in motion before it brings it to rest once, and with moves of how
 * many pixels at most: what is faster would get far ahead of the wheel. */
const IN_MOTION = { times: 2, step: 60 };
/** The first move of a drag, in points of the device: a little more than iOS leaves out. */
const FIRST_MOVE = 12;
/** A wheel's way is cut into moves of this many pixels, or of a part of it when it is long. */
const STEP = 30;
const STEPS = 5;
/** Moves by a pixel aside and back that bring to rest what is dragged: for sure, and as fast as can be. */
const RESTS = { moves: 4, wait: MOVE_MS };
const RESTS_FAST = { moves: 2, wait: 8 };
/** Where a wheel's finger comes down and how far it goes, in parts of the screen from each of its edges. It doesn't come
 * down on an app's bars at the ends, nor where iOS has gestures of its own. */
const COMES_DOWN = { x: 0.1, y: 0.16 };
const GOES = { x: 0.03, y: 0.03 };
/** How many screens a wheel may be ahead of its finger. */
const AHEAD = 4;
/** The speed at which a finger is lifted is that of its way in this time, in milliseconds. One that stood still for as long
 * is at rest. */
const SPEED_MS = 90;

const close = (a: ComputerPoint, b: ComputerPoint, by: number) => Math.abs(a.x - b.x) <= by && Math.abs(a.y - b.y) <= by;

export class Finger {
  /** Where the finger is on the screen, and whose it is; null while it is lifted. */
  private down: (ComputerPoint & { of: "person" | "wheel" }) | null = null;
  /** The person's finger was lifted, and the turns that still come are the page's own. */
  private lifted = false;
  /** The way of the person's finger in the last moment. */
  private way: Place[] = [];
  /** What the wheel's finger has still to go, from under this pointer, and how often it let go in motion since it last came
   * to rest. */
  private ahead: (ComputerPoint & { pointer: ComputerPoint }) | null = null;
  private flew = 0;

  constructor(
    /** The device's screen, and how many pixels of it are a point of the device. */
    private readonly screen: ComputerArea,
    private readonly scale: number,
    /** Where the page's pointer was last, or the person's finger came down. */
    private last: Place | null,
  ) {}

  /** Whose finger touches the screen, if any does. */
  get touches(): "person" | "wheel" | null {
    return this.down?.of ?? null;
  }

  /** What the finger does for a turn of the wheel that came at this time. */
  turn(turn: Turn, now: number): Touch[] {
    const { last } = this, at = { x: turn.x, y: turn.y, at: now }, stays = !last || close(at, last, 0.01);
    this.last = at;
    if (!stays && (this.touches === "person" || close({ x: at.x + turn.deltaX, y: at.y + turn.deltaY }, last, 1))) return this.follow(last, at);
    if (this.touches === "person") return this.fly(now);
    if (!stays) this.lifted = false;
    if (this.lifted) return [];
    // What the wheel is ahead of the finger by more than a few screens is forgotten: it would go on long after it.
    const most = Math.max(this.screen.width, this.screen.height) * AHEAD, sum = (before: number | undefined, more: number) => Math.min(most, Math.max(-most, (before ?? 0) - more));
    this.ahead = { x: sum(this.ahead?.x, turn.deltaX), y: sum(this.ahead?.y, turn.deltaY), pointer: at };
    return this.goOn();
  }
  /** Goes on with what the wheel is ahead: at most once over the screen, so that whatever comes in between isn't kept
   * waiting. Nothing when it isn't. */
  goOn(): Touch[] {
    if (!this.ahead) return [];
    const { x, y, pointer } = this.ahead, way = Math.hypot(x, y), gone = this.roll(pointer, x, y, way), left = way > 0 ? 1 - gone.way / way : 0;
    this.ahead = left > 0.001 ? { x: x * left, y: y * left, pointer } : null;
    return gone.touches;
  }
  /** The page's pointer is here now. Whether that is still part of this: a mouse that is moved while its wheel turns, or
   * the end of the way of the person's finger, which is what the page says when it is lifted. */
  goesOn(at: ComputerPoint): boolean {
    return this.touches === "wheel" ? this.inside(at) : this.last !== null && close(at, this.last, 0.01);
  }
  /** Lifts a person's finger as fast as it moves, or at rest when it stood still, as what a wheel moved always is. */
  leave(now: number): Touch[] {
    return this.touches === "person" ? this.fly(now) : this.lift();
  }
  /** Brings what is dragged to rest and lifts the finger. */
  lift(): Touch[] {
    const { down } = this;
    this.ahead = null;
    if (!down) return [];
    this.lifted = down.of === "person";
    this.down = null;
    return this.rest(down, RESTS);
  }
  private rest({ x, y }: ComputerPoint, { moves, wait }: typeof RESTS): Touch[] {
    const aside = y > this.screen.y + this.screen.height / 2 ? -1 : 1;
    return [...Array.from({ length: moves }, (_, move) => ({ x, y: y + (move % 2 ? 0 : aside), down: true, wait })), { x, y, down: false, wait: 1 }];
  }

  /** A person's finger goes from one place to the next. */
  private follow(from: Place, to: Place): Touch[] {
    const touches: Touch[] = [];
    if (this.down?.of === "wheel") touches.push(...this.lift());
    if (!this.down) {
      // Beside the glass it touches nothing. Where it comes back it begins anew.
      if (!this.inside(from) && !this.inside(to)) return touches;
      const start = this.onGlass(from), first = this.towards(start, to, FIRST_MOVE * this.scale);
      // The page's pointer is there already.
      touches.push({ ...start, down: false, wait: 1 }, { ...start, down: true, wait: CATCHES.down });
      if (first) touches.push({ ...first, down: true, wait: CATCHES.first });
      this.way = [{ ...start, at: from.at }];
      this.down = { ...(first ?? start), of: "person" };
    }
    // What it is behind, while it came down or because the network held it up, it goes in more than one move: in iOS a
    // finger that jumps begins no gesture from an edge.
    const at = this.onGlass(to), { x, y } = this.down, moves = Math.ceil(Math.hypot(at.x - x, at.y - y) / JUMP);
    for (let move = 1; move < moves; move += 1) touches.push({ x: x + ((at.x - x) * move) / moves, y: y + ((at.y - y) * move) / moves, down: true, wait: MOVES_MS });
    this.lifted = false;
    this.down = { ...at, of: "person" };
    this.way = [...this.way.filter((place) => to.at - place.at < SPEED_MS), { ...at, at: to.at }];
    touches.push({ ...at, down: true, wait: MOVES_MS });
    // Over its edge it is lifted.
    if (!this.inside(to)) touches.push(...this.fly(to.at));
    return touches;
  }
  private fly(now: number): Touch[] {
    const down = this.down!, first = this.way[0]!, last = this.way.at(-1)!;
    if (first === last || now - last.at > SPEED_MS) return this.lift();
    this.lifted = true;
    this.down = null;
    const time = Math.max(MOVE_MS, last.at - first.at), x = ((last.x - first.x) / time) * MOVE_MS, y = ((last.y - first.y) / time) * MOVE_MS;
    // iOS measures the speed by the last two moves, however late the network brought those before. At the edge of the glass
    // there is no room for two more.
    const further = [0, 1, 2].map((move) => ({ x: down.x + x * move, y: down.y + y * move, down: true, wait: MOVE_MS })), end = this.inside(further[2]!) ? further[2]! : down;
    return [...(end === down ? [] : further), { x: end.x, y: end.y, down: false, wait: 1 }];
  }

  /** Moves the wheel's finger by a distance, or as far as there is room for it, from where it is or comes down anew. */
  private roll(pointer: ComputerPoint, x: number, y: number, way: number): { touches: Touch[]; way: number } {
    const touches: Touch[] = [];
    if (!(way > 0)) return { touches, way };
    const to = { x: x / way, y: y / way }, step = Math.max(STEP, way / STEPS);
    if (!this.down || this.room(this.down, to) < 1) {
      const start = this.start(pointer, to), first = FIRST_MOVE * this.scale, flies = this.down !== null && this.flew < IN_MOTION.times && step <= IN_MOTION.step, waits = flies ? CATCHES : TOUCHES;
      if (this.down) touches.push(...(flies ? [{ ...this.down, down: false, wait: 1 }] : this.rest(this.down, RESTS_FAST)));
      touches.push({ ...start, down: false, wait: this.down ? 1 : THERE_MS }, { ...start, down: true, wait: waits.down });
      this.flew = flies ? this.flew + 1 : 0;
      this.down = { x: start.x + to.x * first, y: start.y + to.y * first, of: "wheel" };
      touches.push({ ...this.down, down: true, wait: waits.first });
    }
    const goes = Math.min(way, this.room(this.down, to));
    for (let gone = 0; gone < goes; ) {
      const by = Math.min(goes - gone, step);
      this.down = { x: this.down.x + to.x * by, y: this.down.y + to.y * by, of: "wheel" };
      touches.push({ ...this.down, down: true, wait: MOVE_MS });
      gone += by;
    }
    return { touches, way: goes };
  }
  /** Where the wheel's finger comes down: under the pointer, which is over what should move, or in the middle of the screen
   * where it would come to an end too soon. */
  private start(pointer: ComputerPoint, to: ComputerPoint): ComputerPoint {
    const free = this.within(COMES_DOWN), middle = { x: free.x + free.width / 2, y: free.y + free.height / 2 };
    const along = (value: number, half: number, towards: number, from: number, length: number) => {
      const place = Math.min(from + length, Math.max(from, value));
      return towards < -0.5 ? Math.max(place, half) : towards > 0.5 ? Math.min(place, half) : place;
    };
    return { x: along(pointer.x, middle.x, to.x, free.x, free.width), y: along(pointer.y, middle.y, to.y, free.y, free.height) };
  }
  /** How far it can go from a place in a direction. */
  private room(from: ComputerPoint, to: ComputerPoint): number {
    const free = this.within(GOES);
    const until = (place: number, towards: number, low: number, length: number) => (Math.abs(towards) < 0.01 ? Number.POSITIVE_INFINITY : ((towards > 0 ? low + length : low) - place) / towards);
    return Math.min(until(from.x, to.x, free.x, free.width), until(from.y, to.y, free.y, free.height));
  }
  /** The screen without a part of it at each edge. */
  private within(edges: { x: number; y: number }): ComputerArea {
    const { x, y, width, height } = this.screen;
    return { x: x + width * edges.x, y: y + height * edges.y, width: width * (1 - 2 * edges.x), height: height * (1 - 2 * edges.y) };
  }
  private inside(at: ComputerPoint): boolean {
    const { x, y, width, height } = this.screen;
    return at.x >= x && at.y >= y && at.x < x + width && at.y < y + height;
  }
  /** The nearest place on the glass. */
  private onGlass(at: ComputerPoint): ComputerPoint {
    const { x, y, width, height } = this.screen, edge = 3;
    return { x: Math.min(x + width - 1 - edge, Math.max(x + edge, at.x)), y: Math.min(y + height - 1 - edge, Math.max(y + edge, at.y)) };
  }
  /** The place a distance away towards another, or null when that is no further. */
  private towards(from: ComputerPoint, to: ComputerPoint, distance: number): ComputerPoint | null {
    const way = Math.hypot(to.x - from.x, to.y - from.y);
    return way > distance ? { x: from.x + ((to.x - from.x) / way) * distance, y: from.y + ((to.y - from.y) / way) * distance } : null;
  }
}
