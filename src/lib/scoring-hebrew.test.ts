import { describe, expect, it } from "vitest";
import { isLikelyCorrect } from "@/lib/scoring";
import pairs from "@/test/hebrew-marking.json";

/** H1: fair marking of Hebrew answers. The pairs are the table a native
 * reader checks, so a ruling on an edge case is one line in the JSON. */
describe("Hebrew marking", () => {
  it.each(pairs)("$submitted for $correct: $match ($why)", ({ submitted, correct, accepted, match }) => {
    expect(isLikelyCorrect(submitted, correct, accepted ?? [])).toBe(match);
  });

  it("takes a tapped option as it is, with no prefix to forgive", () => {
    expect(isLikelyCorrect("ירושלים", "בירושלים", [], "MULTIPLE_CHOICE")).toBe(false);
    expect(isLikelyCorrect("ירושלים", "ירושלים", [], "MULTIPLE_CHOICE")).toBe(true);
    expect(isLikelyCorrect("ירושלים", "בירושלים", [], "TEXT")).toBe(true);
  });

  it("leaves answers without Hebrew exactly as they were", () => {
    expect(isLikelyCorrect("Jean Paul", "Jean-Paul")).toBe(false);
    expect(isLikelyCorrect("Spice Girls", "Spicegirls")).toBe(false);
  });
});
