// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LanguageProvider } from "@/i18n/react";
import type { Pack, RoundDisplayState, RoundHostState } from "@/lib/api-types";
import { memoryStorage } from "@/test/readable";

/**
 * H1: what a Hebrew game changes on the screens, and what stays shut until
 * Hebrew is released.
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

const { PackEditor } = await import("@/app/packs/[id]/PackEditor");
const { PrintPreview } = await import("@/app/packs/[id]/print/PrintPreview");
const { TeamPortal } = await import("@/app/play/TeamPortal");
const { RoundHostDesk } = await import("@/app/host/[code]/RoundHostDesk");
const { TvDisplay } = await import("@/app/tv/[code]/TvDisplay");

beforeEach(() => vi.stubGlobal("localStorage", memoryStorage()));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const preview = () => vi.stubEnv("NEXT_PUBLIC_PREVIEW_LANGUAGES", "on");
const settle = () => act(async () => {});

/** Starts with an English name, which `dir="auto"` would lay out left to right. */
const MIXED = "Queen היא להקה מאיזו מדינה?";

const pack: Pack = {
  id: "pack-1",
  title: "חידון של יום שישי",
  prompt: "",
  createdAt: "2026-12-24T00:00:00.000Z",
  language: "he",
  rounds: [
    {
      id: "r1",
      index: 0,
      title: "מוזיקה",
      category: "מוזיקה",
      questions: [
        {
          id: "q1",
          index: 0,
          text: MIXED,
          answer: "אנגליה",
          points: 1,
          type: "MULTIPLE_CHOICE",
          options: ["אנגליה", "U2"],
          acceptableAnswers: [],
          hasMedia: false,
        },
      ],
    },
  ],
};

describe("the editor's game language", () => {
  it("is not offered before release", () => {
    render(<PackEditor pack={pack} canEdit />);
    expect(screen.queryByLabelText("Game language")).toBeNull();
  });

  it("is not offered on a pack that cannot be edited", () => {
    preview();
    render(<PackEditor pack={pack} canEdit={false} />);
    expect(screen.queryByLabelText("Game language")).toBeNull();
  });

  it("saves the pick, and puts the old one back when the save is refused", async () => {
    preview();
    const fetched = vi.fn(async () => Response.json({ language: "en" }));
    vi.stubGlobal("fetch", fetched);
    render(<PackEditor pack={pack} canEdit />);
    const select = screen.getByLabelText("Game language") as HTMLSelectElement;
    expect(select.value).toBe("he");
    fireEvent.change(select, { target: { value: "en" } });
    await settle();
    expect(fetched).toHaveBeenCalledWith("/api/packs/pack-1", expect.objectContaining({ method: "PATCH", body: '{"language":"en"}' }));
    expect(select.value).toBe("en");

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 500 })));
    fireEvent.change(select, { target: { value: "he" } });
    await settle();
    expect(select.value).toBe("en");
    expect(screen.getByText("Could not change the language")).toBeTruthy();
  });
});

describe("a language change still being saved", () => {
  it("holds back Start live and a second change until it lands", async () => {
    preview();
    let land: (res: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (land = resolve))));
    render(<PackEditor pack={pack} canEdit />);
    const select = screen.getByLabelText("Game language") as HTMLSelectElement;
    const start = screen.getByRole("button", { name: "Start live session" }) as HTMLButtonElement;
    fireEvent.change(select, { target: { value: "en" } });
    expect([select.disabled, start.disabled]).toEqual([true, true]);
    await act(async () => land(Response.json({ language: "en" })));
    expect([select.disabled, start.disabled]).toEqual([false, false]);
  });
});

describe("a Hebrew pack on paper", () => {
  it("letters the options in Hebrew and keeps a line that starts in English right to left", () => {
    render(<PrintPreview pack={pack} />);
    expect(screen.getByText(MIXED).getAttribute("dir")).toBe("rtl");
    expect(screen.getByText("U2").getAttribute("dir")).toBe("auto");
    expect(screen.getByText("U2").closest("p")!.textContent).toBe("א) אנגליה   ב) U2");
  });
});

describe("the join form", () => {
  const type = (code: string) =>
    fireEvent.change(screen.getByPlaceholderText("AB3K7"), { target: { value: code } });

  it("turns to the game's language once the code is in", async () => {
    preview();
    const fetched = vi.fn(async () => Response.json({ language: "he" }));
    vi.stubGlobal("fetch", fetched);
    render(<TeamPortal />);
    await settle();
    type("ABCD");
    await settle();
    expect(fetched).not.toHaveBeenCalled();
    type("ABCDE");
    await settle();
    expect(fetched).toHaveBeenCalledWith("/api/sessions/ABCDE/display");
    expect(screen.queryByText("Join session")).toBeNull();
    expect(document.documentElement.dir).toBe("rtl");
  });

  it("stays as it is for a code no game has, and asks nothing before release", async () => {
    const fetched = vi.fn(async () => Response.json({}, { status: 404 }));
    vi.stubGlobal("fetch", fetched);
    render(<TeamPortal />);
    await settle();
    type("ABCDE");
    await settle();
    expect(fetched).not.toHaveBeenCalled();
    cleanup();
    preview();
    render(<TeamPortal />);
    await settle();
    type("ABCDE");
    await settle();
    expect(fetched).toHaveBeenCalled();
    expect(screen.getByText("Join session")).toBeTruthy();
  });
});

describe("an English desk on a Hebrew game", () => {
  it("reads out the letters and the question as the room sees them", () => {
    const state = {
      mode: "ROUND", code: "ABCDE", language: "he", status: "ROUND_OPEN", packTitle: pack.title,
      roundNumber: 1, totalRounds: 1, totalQuestionsInRound: 1, askedCount: 1, revealedCount: 0,
      round: { title: "מוזיקה", category: "מוזיקה" }, scoreboardShown: false, countedRounds: 0,
      tvShowsAll: false, countdown: null, serverNow: new Date().toISOString(),
      questions: pack.rounds[0].questions, scoreboard: [], teams: [], marks: null,
    } as unknown as RoundHostState;
    render(
      <LanguageProvider lang="en" written="he">
        <RoundHostDesk
          code="ABCDE" hostToken="host" state={state} error={null} onError={() => {}}
          refresh={async () => {}} languages={["en", "he"]} onLanguage={() => {}}
        />
      </LanguageProvider>
    );
    expect(screen.getAllByText(MIXED)[0].getAttribute("dir")).toBe("rtl");
    expect(screen.getByText("U2").closest("li")!.textContent).toBe("ב) U2");
    expect(screen.getByRole("button", { name: "Menu" })).toBeTruthy();
  });
});

describe("a Hebrew game on the TV", () => {
  it("asks the question right to left", async () => {
    const state: RoundDisplayState = {
      mode: "ROUND",
      code: "ABCDE",
      language: "he",
      status: "ROUND_OPEN",
      packTitle: pack.title,
      roundNumber: 1,
      totalRounds: 1,
      totalQuestionsInRound: 1,
      askedCount: 1,
      revealedCount: 0,
      round: { title: "מוזיקה", category: "מוזיקה" },
      scoreboardShown: false,
      countedRounds: 0,
      tvShowsAll: false,
      countdown: null,
      serverNow: new Date().toISOString(),
      questions: [{ ...pack.rounds[0].questions[0], answer: null }],
      scoreboard: null,
      teams: [],
      paperOnly: false,
    } as unknown as RoundDisplayState;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(state)));
    render(<TvDisplay code="ABCDE" />);
    await settle();
    await settle();
    expect(document.documentElement.dir).toBe("rtl");
    expect(screen.getByText(MIXED).getAttribute("dir")).toBe("rtl");
    expect(screen.getByText("ב")).toBeTruthy();
  });
});
