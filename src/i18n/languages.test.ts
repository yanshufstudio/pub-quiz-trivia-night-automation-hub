import { afterEach, describe, expect, it, vi } from "vitest";
import { detectLanguage, getT, offeredLanguages } from "@/i18n";

/** H1: Hebrew is built but not released. The switch is the only way in. */
afterEach(() => vi.unstubAllEnvs());
const preview = () => vi.stubEnv("NEXT_PUBLIC_PREVIEW_LANGUAGES", "on");

describe("the languages on offer", () => {
  it("leaves out an unreleased language", () => {
    expect(offeredLanguages()).toEqual(["en"]);
  });

  it("includes it only when the preview switch is exactly on", () => {
    vi.stubEnv("NEXT_PUBLIC_PREVIEW_LANGUAGES", "true");
    expect(offeredLanguages()).toEqual(["en"]);
    preview();
    expect(offeredLanguages()).toEqual(["en", "he"]);
  });
});

describe("detecting a pack's language", () => {
  const hebrew = "מי שרה את Bohemian Rhapsody? להקת קווין";

  it("goes by script, and allows for English names in a Hebrew quiz", () => {
    preview();
    expect(detectLanguage(hebrew)).toBe("he");
    expect(detectLanguage("Which word means peace: שלום?")).toBe("en");
    expect(detectLanguage("1948?")).toBe("en");
  });

  it("never picks a language that is not on offer", () => {
    expect(detectLanguage(hebrew)).toBe("en");
  });
});

describe("Hebrew messages", () => {
  const t = getT("he");

  it("lays out a mixed line and an empty box right to left, and leaves English text to itself", () => {
    expect(["Queen היא להקה", "", "Queen", "1969"].map(t.dirOf)).toEqual(["rtl", "rtl", "auto", "auto"]);
    expect(getT("en").dirOf("Queen היא להקה")).toBe("auto");
  });

  it("uses the Hebrew plural forms", () => {
    expect([1, 2, 5].map((count) => t("common.points", { count }))).toEqual(["נקודה אחת", "שתי נקודות", "5 נקודות"]);
  });

  it("isolates a name written left to right, so the sentence keeps its order", () => {
    expect(t("team.youreIn", { team: "Quizzly Bears!" })).toBe("אתם בפנים, \u2068Quizzly Bears!\u2069.");
    expect(t("team.youreIn", { team: "הנמרים" })).toBe("אתם בפנים, הנמרים.");
    // Mixed: right to left, though it starts in English.
    expect(t("team.youreIn", { team: "Queen הנמרים" })).toBe("אתם בפנים, \u2067Queen הנמרים\u2069.");
    expect(t.list(["Queen", "ABBA"])).toBe("\u2068Queen\u2069 ו-\u2068ABBA\u2069");
  });

  it("leaves a link alone, so it can still be copied", () => {
    expect(t("desk.teamsJoinAt", { link: "https://x.test/play" })).toBe("הקבוצות מצטרפות בכתובת https://x.test/play");
  });
});
