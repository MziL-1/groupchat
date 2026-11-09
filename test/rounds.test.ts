import { describe, expect, it } from "vitest";
import { RoundBudget } from "../src/rounds";

describe("RoundBudget", () => {
  it("max=5: five charges succeed, the sixth is refused with used capped at 5", () => {
    const budget = new RoundBudget(5);
    budget.openRound();

    for (let i = 0; i < 5; i++) {
      expect(budget.charge()).toBe(true);
    }
    expect(budget.charge()).toBe(false);
    expect(budget.state().used).toBe(5);
  });

  it("re-opening after exhaustion resets used to 0 and grants a fresh budget", () => {
    const budget = new RoundBudget(5);
    budget.openRound();
    for (let i = 0; i < 5; i++) budget.charge();
    expect(budget.charge()).toBe(false);

    budget.openRound();

    expect(budget.state().used).toBe(0);
    expect(budget.charge()).toBe(true);
  });

  it("refuses charges before any round is opened (no human broadcast, no round)", () => {
    const budget = new RoundBudget(5);

    expect(budget.charge()).toBe(false);
    expect(budget.state()).toEqual({ active: false, used: 0, max: 5 });
  });

  it("reports active only while the budget accepts charges", () => {
    const budget = new RoundBudget(5);
    expect(budget.state().active).toBe(false); // nothing opened yet

    budget.openRound();
    expect(budget.state().active).toBe(true);

    for (let i = 0; i < 5; i++) budget.charge();
    expect(budget.state().active).toBe(false); // exhausted: charge() would refuse
    expect(budget.state()).toEqual({ active: false, used: 5, max: 5 });

    budget.openRound();
    expect(budget.state().active).toBe(true);
  });
});
