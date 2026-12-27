/**
 * Lets a few tasks run at the same time, and fewer of them for the same person or company; the others wait.
 * Turns go round between them: who asks for a lot makes nobody else wait longer than for one task.
 */
export class Lane {
  private readonly waiting = new Map<number, Array<() => void>>();
  private readonly running = new Map<number, number>();
  private total = 0;

  constructor(
    private readonly size: number,
    private readonly each: number,
  ) {}

  /** Waits for a turn. What it gives ends that turn; calling it again changes nothing. */
  async enter(who: number): Promise<() => void> {
    if (this.hasRoom(who)) this.start(who);
    else
      await new Promise<void>((go) => {
        const before = this.waiting.get(who);
        if (before) before.push(go);
        else this.waiting.set(who, [go]);
      });
    let over = false;
    return () => {
      if (over) return;
      over = true;
      this.leave(who);
    };
  }

  async run<T>(who: number, task: () => Promise<T>): Promise<T> {
    const leave = await this.enter(who);
    try {
      return await task();
    } finally {
      leave();
    }
  }

  private hasRoom(who: number): boolean {
    return this.total < this.size && (this.running.get(who) ?? 0) < this.each;
  }

  private start(who: number): void {
    this.total++;
    this.running.set(who, (this.running.get(who) ?? 0) + 1);
  }

  private leave(who: number): void {
    this.total--;
    const left = this.running.get(who)! - 1;
    if (left > 0) this.running.set(who, left);
    else this.running.delete(who);
    // A Map keeps its order: the first one that can start is the one served longest ago.
    for (const [next, queue] of this.waiting) {
      if (!this.hasRoom(next)) continue;
      const go = queue.shift()!;
      this.waiting.delete(next);
      if (queue.length > 0) this.waiting.set(next, queue);
      this.start(next);
      go();
      return;
    }
  }
}
