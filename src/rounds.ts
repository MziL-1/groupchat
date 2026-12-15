/**
 * RoundBudget — an advisory turn counter (no longer a hard gate).
 *
 * It used to refuse delivery once `maxTurns` was reached and make the whole
 * group wait for the human to speak again ("⏸ 轮次用完，等你发言"). That
 * directly contradicts autonomous collaboration: agents stop mid-task and
 * nothing moves until a person types. The cap is now **advisory** —
 * `charge()` always accepts, `consumedSoftCap()` reports the crossing once
 * per round so the hub can warn, and a new human message (`openRound`)
 * resets the count.
 */
export class RoundBudget {
  private readonly max: number;
  private opened = false;
  private usedCount = 0;
  private capWarned = false;

  constructor(maxTurns: number) {
    this.max = maxTurns;
  }

  /** Human broadcast: (re-)opens the round and resets the spend. */
  openRound(): void {
    this.opened = true;
    this.usedCount = 0;
    this.capWarned = false;
  }

  /** Count one delivered agent message. Never refuses. */
  charge(): true {
    this.usedCount++;
    return true;
  }

  /** True exactly once per round, when the count first reaches the advisory cap. */
  consumedSoftCap(): boolean {
    if (this.capWarned || this.usedCount < this.max) return false;
    this.capWarned = true;
    return true;
  }

  /**
   * `active` is true while a round is open (human has spoken at least once
   * since start; human replies reset `used` to 0).
   */
  state(): { active: boolean; used: number; max: number } {
    return {
      active: this.opened,
      used: this.usedCount,
      max: this.max,
    };
  }
}
