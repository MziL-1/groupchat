import { describe, expect, it } from "vitest";
import { RoundBudget } from "../src/rounds";

describe("RoundBudget (advisory cap — never blocks delivery)", () => {
  it("keeps charging past max and reports the soft-cap crossing once per round", () => {
    const budget = new RoundBudget(5);
    budget.openRound();

    for (let i = 0; i < 4; i++) {
      expect(budget.charge()).toBe(true);
      expect(budget.consumedSoftCap()).toBe(false);
    }
    expect(budget.consumedSoftCap()).toBe(false); // 4 < 5

    budget.charge(); // 5th reaches the cap
    expect(budget.consumedSoftCap()).toBe(true);
    expect(budget.consumedSoftCap()).toBe(false); // warned only once

    expect(budget.charge()).toBe(true); // 6th still delivered
    expect(budget.state().used).toBe(6);
    expect(budget.consumedSoftCap()).toBe(false);
  });

  it("opening a new round resets used and clears the warning flag", () => {
    const budget = new RoundBudget(5);
    budget.openRound();
    for (let i = 0; i < 5; i++) budget.charge();
    expect(budget.consumedSoftCap()).toBe(true);

    budget.openRound();

    expect(budget.state().used).toBe(0);
    expect(budget.charge()).toBe(true);
    expect(budget.consumedSoftCap()).toBe(false);
  });

  it("stays inactive until a round is opened, and count-before-open is allowed", () => {
    const budget = new RoundBudget(5);

    expect(budget.state()).toEqual({ active: false, used: 0, max: 5 });
    expect(budget.charge()).toBe(true); // advisory: nothing is refused
    expect(budget.state().used).toBe(1);
  });

  it("stays active past the cap — the round is open, delivery continues", () => {
    const budget = new RoundBudget(5);
    expect(budget.state().active).toBe(false);

    budget.openRound();
    expect(budget.state().active).toBe(true);

    for (let i = 0; i < 7; i++) budget.charge();
    expect(budget.state()).toEqual({ active: true, used: 7, max: 5 });

    budget.openRound();
    expect(budget.state().active).toBe(true);
  });
});
