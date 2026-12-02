import { describe, expect, test } from "bun:test";
import { checkSizeField, machines, parseMachine, sizeLabels } from "../src/providers/sizes.ts";

const defaults = { small: "2 vCPU, 2 GB", medium: "4 vCPU, 4 GB", large: "8 vCPU, 8 GB" };

describe("custom sizes", () => {
  test("reads machines the way people type them", () => {
    expect(parseMachine("16 vCPU, 32 GB")).toEqual({ cpu: 16, memoryMb: 32768 });
    expect(parseMachine(" 64 vcpu,128gb, 500 GB disk ")).toEqual({ cpu: 64, memoryMb: 131072, diskGb: 500 });
    expect(parseMachine("0.5 vCPU, 1.5 GB")).toEqual({ cpu: 0.5, memoryMb: 1536 });
    expect(parseMachine("16 cores")).toBeNull();
    expect(parseMachine("0 vCPU, 4 GB")).toBeNull();
  });

  test("a saved size replaces only its own default", () => {
    const saved = { largeSize: "32 vCPU, 64 GB" };
    expect(machines(defaults, saved)).toEqual({
      small: { cpu: 2, memoryMb: 2048 },
      medium: { cpu: 4, memoryMb: 4096 },
      large: { cpu: 32, memoryMb: 65536 },
    });
    expect(sizeLabels(defaults, saved)).toEqual({ ...defaults, large: "32 vCPU, 64 GB" });
  });

  test("an unreadable saved size falls back to the default", () => {
    expect(machines(defaults, { largeSize: "huge" }).large).toEqual({ cpu: 8, memoryMb: 8192 });
  });

  test("refuses unreadable sizes and disk where the provider cannot set it", () => {
    expect(checkSizeField("largeSize", "huge", false)).toContain("Large size");
    expect(checkSizeField("largeSize", "16 vCPU, 32 GB, 100 GB disk", false)).toContain("disk");
    expect(checkSizeField("largeSize", "16 vCPU, 32 GB, 100 GB disk", true)).toBeNull();
    expect(checkSizeField("apiKey", "anything", false)).toBeNull();
  });
});
