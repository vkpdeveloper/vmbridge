import { expect, test } from "bun:test";
import { choose, isSettled } from "./saved-choice.ts";

test("a choice stands until the live value has it, whatever was live or picked just before", () => {
  const second = choose("Daytona, 4 vCPU", choose("Daytona", null, "Default"), "Default");
  expect(isSettled(second, "Daytona, 4 vCPU")).toBe(false);
  const saved = { ...second, saved: true };
  expect(["Default", "Daytona", "Daytona, 4 vCPU"].map((live) => isSettled(saved, live))).toEqual([false, false, true]);
  // Picked and undone at once.
  expect(isSettled({ ...choose("Default", choose("boxd", null, "Default"), "Default"), saved: true }, "Default")).toBe(true);
});

test("a live value from elsewhere waits for the save, then wins", () => {
  const choice = choose("boxd", null, "Default");
  expect(isSettled(choice, "E2B")).toBe(false);
  expect(isSettled({ ...choice, saved: true }, "E2B")).toBe(true);
});
