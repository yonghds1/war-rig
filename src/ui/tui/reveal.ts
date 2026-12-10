const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const CATCH_UP_MS = 180;
const IMMEDIATE = 12;

/** One burst shares a deadline with any subsequent chunks received before it drains. */
export class ReplyReveal {
  private target = '';
  private shown = '';
  private deadline = 0;
  private nextFrame = 0;

  constructor(private clock: () => number = () => performance.now()) {}

  get pending() { return this.target !== this.shown; }

  receive(text: string, terminal: boolean) {
    const now = this.clock();
    const previous = this.target;
    const wasPending = this.pending;
    this.target = text;
    if (terminal || !text.startsWith(previous)) return this.shown = text;
    if (!wasPending) {
      this.deadline = now + CATCH_UP_MS;
      this.nextFrame = now;
    }
    return this.frame();
  }

  frame() {
    if (!this.pending) return this.shown;
    const now = this.clock();
    if (now >= this.deadline || this.target.length - this.shown.length <= IMMEDIATE) return this.shown = this.target;
    if (now < this.nextFrame) return this.shown;
    const frames = Math.max(1, Math.ceil((this.deadline - now) / 33));
    const end = this.shown.length + Math.ceil((this.target.length - this.shown.length) / frames);
    const cluster = graphemes.segment(this.target).containing(end - 1);
    this.nextFrame = now + 30;
    return this.shown = this.target.slice(0, cluster ? cluster.index + cluster.segment.length : end);
  }
}
