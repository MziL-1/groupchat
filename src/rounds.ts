/**
 * RoundBudget — the anti-runaway turn limiter.
 *
 * A human broadcast opens a round (`openRound`); each delivered
 * agent-to-agent message charges it (`charge`). After `maxTurns`
 * charges the budget refuses until the next human message re-opens.
 */
export class RoundBudget {
  private readonly max: number;
  private opened = false;
  private usedCount = 0;

  constructor(maxTurns: number) {
    this.max = maxTurns;
  }

  /** Human broadcast: (re-)opens the round and resets the spend. */
  openRound(): void {
    this.opened = true;
    this.usedCount = 0;
  }

  /** Charge one delivered agent message. False ⇒ delivery must refuse. */
  charge(): boolean {
    if (!this.opened || this.usedCount >= this.max) return false;
    this.usedCount++;
    return true;
  }

  /**
   * `active` is true exactly when a round is open and the budget still
   * accepts charges — a dry-run of `charge()`.
   */
  state(): { active: boolean; used: number; max: number } {
    return {
      active: this.opened && this.usedCount < this.max,
      used: this.usedCount,
      max: this.max,
    };
  }
}
