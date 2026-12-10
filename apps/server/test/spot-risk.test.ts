import { describe, expect, test } from "bun:test";
import { spotRisk } from "../src/spot-risk.ts";

const hour = 3_600_000;
const now = 30 * 24 * hour;
const even = { zone: "ap-south-1a", score: 3, best: { zone: "ap-south-1a", score: 3 } };
const crowded = { zone: "ap-south-1c", score: 1, best: { zone: "ap-south-1a", score: 3 } };

describe("the chance AWS takes a spot VM back", () => {
  test("is unknown with nothing to go on, and low in a zone as good as any with nothing seen", () => {
    expect(spotRisk({ reclaims: [], noCapacity: [], awakeMs: 50 * hour }, null, now)).toBeNull();
    expect(spotRisk({ reclaims: [], noCapacity: [], awakeMs: 50 * hour }, even, now)).toEqual({ level: "low", reasons: [] });
  });

  test("is medium in a zone AWS rates lower than another, or after a reclaim now and then", () => {
    expect(spotRisk({ reclaims: [], noCapacity: [], awakeMs: 0 }, crowded, now)).toEqual({
      level: "medium",
      reasons: ["AWS rates its spot capacity for this instance type lower in ap-south-1c (1 of 10) than in ap-south-1a (3 of 10)."],
    });
    expect(spotRisk({ reclaims: [now - 3 * 24 * hour], noCapacity: [], awakeMs: 40 * hour }, null, now)).toEqual({
      level: "medium",
      reasons: ["AWS took it back once in the last 7 days, about once every 40 h awake."],
    });
  });

  test("is high when taken back often for the time it is awake, twice in a day, or refused a start three times", () => {
    expect(spotRisk({ reclaims: [now - 5 * 24 * hour, now - 4 * 24 * hour], noCapacity: [], awakeMs: 6 * hour }, even, now)?.level).toBe("high");
    expect(spotRisk({ reclaims: [now - 20 * hour, now - 2 * hour], noCapacity: [], awakeMs: 100 * hour }, even, now)?.level).toBe("high");
    expect(spotRisk({ reclaims: [], noCapacity: [1, 2, 3].map((day) => now - day * hour), awakeMs: 100 * hour }, null, now)).toEqual({
      level: "high",
      reasons: ["AWS had no capacity to start it 3 times in the last 7 days."],
    });
  });

  test("reclaims minutes after a start count as once an hour awake, not once a minute", () => {
    const risk = spotRisk({ reclaims: [now - 4 * 24 * hour, now - 3 * 24 * hour], noCapacity: [], awakeMs: 60_000 }, null, now);
    expect(risk?.reasons).toEqual(["AWS took it back twice in the last 7 days, about once every 60 min awake."]);
    expect(risk?.level).toBe("high");
  });
});
