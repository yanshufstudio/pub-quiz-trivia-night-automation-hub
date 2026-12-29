import { beforeEach, describe, expect, it, vi } from "vitest";
import Anthropic from "@anthropic-ai/sdk";

// Only the transport is stubbed; the prompts, the parsing and the verdict
// rules are the real ones.
const create = vi.fn();
let clientAvailable = true;
vi.mock("@/lib/anthropic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anthropic")>();
  return {
    ...actual,
    getAnthropicClient: () => {
      if (!clientAvailable) throw new actual.MissingApiKeyError();
      return { messages: { create } };
    },
  };
});

import { applyVerdicts, reviewPack, ReviewFailedError, type ReviewerConfig } from "@/lib/review-pack";
import type { GeneratedPack } from "@/lib/quiz-schema";

type Request = Anthropic.MessageCreateParamsNonStreaming;

const BLIND: ReviewerConfig = { model: "claude-sonnet-5-6", effort: "high", mode: "blind" };
const SINGLE: ReviewerConfig = { ...BLIND, mode: "single" };

function nineties(): GeneratedPack {
  return {
    title: "Totally 90s",
    rounds: [
      {
        title: "Pop",
        category: "1990s pop music",
        questions: [
          { text: "Which British-Irish girl group had a hit with 'Wannabe' in 1996?", answer: "Spice Girls", points: 1, type: "TEXT" },
          { text: "Which US singer released the album 'Jagged Little Pill' in 1995?", answer: "Alanis Morissette", points: 1, type: "TEXT" },
          { text: "Who sang 'Believe' in 1998?", answer: "Cher", points: 1, type: "TEXT" },
        ],
      },
      {
        title: "Charts",
        category: "Charts",
        questions: [
          {
            text: "Which band released 'Wonderwall'?",
            answer: "Oasis",
            points: 1,
            type: "MULTIPLE_CHOICE",
            options: ["Blur", "Oasis", "Pulp"],
          },
        ],
      },
    ],
  };
}

function reply(name: string, input: unknown, extra: Record<string, unknown> = {}) {
  return {
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "tu", name, input }],
    usage: { input_tokens: 100, output_tokens: 50, output_tokens_details: { thinking_tokens: 20 } },
    ...extra,
  };
}

function blindChecks(checks: Record<string, Partial<{ answer: string; wording_issue: string; more_than_one_answer: boolean; not_a_question: boolean }>>) {
  return reply("emit_blind_check", {
    checks: Object.entries(checks).map(([id, c]) => ({
      id,
      answer: c.answer ?? "",
      more_than_one_answer: c.more_than_one_answer ?? false,
      wording_issue: c.wording_issue ?? "",
      not_a_question: c.not_a_question ?? false,
    })),
  });
}

const agreeing = () =>
  blindChecks({ R1Q1: { answer: "Spice Girls" }, R1Q2: { answer: "Alanis Morissette" }, R1Q3: { answer: "Cher" }, R2Q1: { answer: "Oasis" } });

beforeEach(() => {
  create.mockReset();
  clientAvailable = true;
});

describe("applyVerdicts", () => {
  it("keeps other accepted spellings through a wording fix, and drops them with a corrected answer (H1)", () => {
    const pack = nineties();
    for (const q of pack.rounds[0].questions) q.acceptableAnswers = ["another spelling"];
    const [reworded, corrected, untouched] = applyVerdicts(pack, [
      { id: "R1Q1", verdict: "fix", text: "Which group had a hit with 'Wannabe'?", reason: "wordy" },
      { id: "R1Q2", verdict: "fix", answer: "Someone else", reason: "wrong" },
      { id: "R1Q3", verdict: "ok", reason: "" },
    ]).pack.rounds[0].questions;
    expect(reworded.acceptableAnswers).toEqual(["another spelling"]);
    expect(corrected.answer).toBe("Someone else");
    expect(corrected.acceptableAnswers).toBeUndefined();
    expect(untouched.acceptableAnswers).toEqual(["another spelling"]);
  });

  it("keeps ok, applies a fix, removes a drop", () => {
    const out = applyVerdicts(nineties(), [
      { id: "R1Q1", verdict: "fix", reason: "English, not British-Irish", text: "Which English girl group had a hit with 'Wannabe' in 1996?" },
      { id: "R1Q2", verdict: "drop", reason: "Morissette is Canadian" },
      { id: "R1Q3", verdict: "ok", reason: "" },
      { id: "R2Q1", verdict: "ok", reason: "" },
    ]);

    expect(out.pack.rounds[0].questions.map((q) => q.text)).toEqual([
      "Which English girl group had a hit with 'Wannabe' in 1996?",
      "Who sang 'Believe' in 1998?",
    ]);
    expect(out.fixed).toEqual([
      expect.objectContaining({ id: "R1Q1", after: { text: "Which English girl group had a hit with 'Wannabe' in 1996?", answer: "Spice Girls" } }),
    ]);
    expect(out.dropped.map((d) => d.id)).toEqual(["R1Q2"]);
    expect(out.complete).toBe(true);
  });

  it("keeps a multiple-choice fix valid: the answer is one of the options", () => {
    const out = applyVerdicts(nineties(), [
      { id: "R2Q1", verdict: "fix", reason: "new options", answer: "Oasis", options: ["Oasis", "Suede", "Elastica"] },
    ]);
    const q = out.pack.rounds[1].questions[0];

    expect(q).toMatchObject({ type: "MULTIPLE_CHOICE", answer: "Oasis", options: ["Oasis", "Suede", "Elastica"] });
  });

  it("falls back to free text when a fix leaves the answer out of the options", () => {
    const out = applyVerdicts(nineties(), [
      { id: "R2Q1", verdict: "fix", reason: "answer changed", answer: "Oasis (band)", options: ["Blur", "Pulp"] },
    ]);
    const q = out.pack.rounds[1].questions[0];

    expect(q.type).toBe("TEXT");
    expect(q.options).toBeUndefined();
    expect(q.answer).toBe("Oasis (band)");
  });

  it("treats a fix that corrects nothing as a drop, since the checker said it was wrong", () => {
    const out = applyVerdicts(nineties(), [{ id: "R1Q3", verdict: "fix", reason: "wrong year" }]);

    expect(out.dropped).toEqual([expect.objectContaining({ id: "R1Q3" })]);
    expect(out.fixed).toEqual([]);
  });

  it("treats a multiple-choice fix that returns the same options as a drop too", () => {
    const out = applyVerdicts(nineties(), [
      { id: "R2Q1", verdict: "fix", reason: "wrong band", options: ["Blur", "Oasis", "Pulp"] },
    ]);

    expect(out.dropped).toEqual([expect.objectContaining({ id: "R2Q1" })]);
    expect(out.fixed).toEqual([]);
  });

  it("removes a round left empty", () => {
    const out = applyVerdicts(nineties(), [{ id: "R2Q1", verdict: "drop", reason: "ambiguous" }]);

    expect(out.pack.rounds.map((r) => r.title)).toEqual(["Pop"]);
  });

  it("keeps a question with no verdict, and says the review was incomplete", () => {
    const out = applyVerdicts(nineties(), [{ id: "R1Q1", verdict: "ok", reason: "" }]);

    expect(out.pack.rounds[0].questions).toHaveLength(3);
    expect(out.unreviewed).toEqual(["R1Q2", "R1Q3", "R2Q1"]);
    expect(out.complete).toBe(false);
  });
});

describe("reviewPack — production's checker", () => {
  // ACC5, Paul's pick: C2 caught 73-94% of the errors G1/G1b/G2 left in,
  // against 27-60% for Sonnet 5. Opus 5.6 took over from 5.5 on 21 Dec.
  it("is Opus 5.6 at low effort, blind, asked with auto tool choice and a strict tool", async () => {
    create.mockResolvedValueOnce(agreeing());

    await reviewPack(nineties());
    const req = create.mock.calls[0][0] as Request;

    expect(req.model).toBe("claude-opus-5-6");
    expect(req.output_config).toEqual({ effort: "low" });
    expect(req).not.toHaveProperty("thinking");
    expect(req.tool_choice).toEqual({ type: "auto" });
    expect(req.tools?.[0]).toMatchObject({ name: "emit_blind_check", strict: true });
  });

  // ACC10: every checker run in ACC5 missed Klose, out of date since July 2026.
  it("tells every checker call today's date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-28T12:00:00Z"));
    try {
      create
        .mockResolvedValueOnce(blindChecks({ R1Q1: { answer: "Spice Girls" }, R1Q2: { answer: "Alanis Morissette" }, R1Q3: { answer: "Cher" }, R2Q1: { answer: "Blur" } }))
        .mockResolvedValueOnce(reply("emit_review", { reviews: [{ id: "R2Q1", verdict: "ok", reason: "" }] }));
      await reviewPack(nineties(), BLIND);
      create.mockResolvedValueOnce(reply("emit_review", { reviews: [] }));
      await reviewPack(nineties(), SINGLE);

      const systems = create.mock.calls.map((call) => (call[0] as Request).system as string);
      expect(systems).toHaveLength(3);
      for (const system of systems) {
        expect(system).toContain("Today's date is 2026-09-28.");
        expect(system).toMatch(/as of today/i);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reviewPack — blind", () => {
  it("never shows the checker our answers in the blind pass", async () => {
    create.mockResolvedValueOnce(agreeing());

    await reviewPack(nineties(), BLIND);
    const sent = (create.mock.calls[0][0] as Request).messages[0].content as string;

    expect(sent).toContain("Wannabe");
    expect(sent).not.toContain("Spice Girls");
    expect(sent).not.toContain("setter_answer");
    // The options are the question; they go, unmarked.
    expect(sent).toContain('"options":["Blur","Oasis","Pulp"]');
  });

  it("stops after one call when every independent answer agrees and nothing is flagged", async () => {
    create.mockResolvedValueOnce(
      blindChecks({ R1Q1: { answer: "The Spice Girls" }, R1Q2: { answer: "alanis morissette" }, R1Q3: { answer: "Cher" }, R2Q1: { answer: "Oasis" } })
    );

    const out = await reviewPack(nineties(), BLIND);

    expect(create).toHaveBeenCalledTimes(1);
    expect(out.complete).toBe(true);
    expect(out.fixed).toEqual([]);
    expect(out.usage).toHaveLength(1);
  });

  it("sends only flagged questions to the verdict call, with both answers", async () => {
    create
      .mockResolvedValueOnce(
        blindChecks({
          R1Q1: { answer: "Spice Girls", wording_issue: "'British-Irish': they were English" },
          R1Q2: { answer: "Alanis Morissette", wording_issue: "'US singer': she is Canadian" },
          R1Q3: { answer: "Cher" },
          R2Q1: { answer: "Oasis" },
        })
      )
      .mockResolvedValueOnce(
        reply("emit_review", {
          reviews: [
            { id: "R1Q1", verdict: "fix", reason: "English", text: "Which English girl group had a hit with 'Wannabe' in 1996?" },
            { id: "R1Q2", verdict: "fix", reason: "Canadian", text: "Which Canadian singer released the album 'Jagged Little Pill' in 1995?" },
          ],
        })
      );

    const out = await reviewPack(nineties(), BLIND);
    const second = JSON.parse((create.mock.calls[1][0] as Request).messages[0].content as string) as { id: string; setter_answer: string; checker_answer: string }[];

    expect(second.map((q) => q.id)).toEqual(["R1Q1", "R1Q2"]);
    expect(second[0]).toMatchObject({ setter_answer: "Spice Girls", checker_answer: "Spice Girls" });
    expect(out.fixed.map((f) => f.id)).toEqual(["R1Q1", "R1Q2"]);
    expect(out.pack.rounds[0].questions[1].text).toMatch(/Canadian singer/);
    expect(out.complete).toBe(true);
    expect(out.usage).toHaveLength(2);
  });

  it("drops a refusal that was written as a question", async () => {
    const pack = nineties();
    pack.rounds[0].questions[2] = { text: "I'm sorry, I can't write questions about that topic.", answer: "N/A", points: 1, type: "TEXT" };
    create
      .mockResolvedValueOnce(
        blindChecks({ R1Q1: { answer: "Spice Girls" }, R1Q2: { answer: "Alanis Morissette" }, R1Q3: { answer: "", not_a_question: true }, R2Q1: { answer: "Oasis" } })
      )
      .mockResolvedValueOnce(reply("emit_review", { reviews: [{ id: "R1Q3", verdict: "drop", reason: "an apology, not a question" }] }));

    const out = await reviewPack(pack, BLIND);

    expect(out.dropped.map((d) => d.id)).toEqual(["R1Q3"]);
    expect(out.pack.rounds[0].questions.map((q) => q.text).join()).not.toMatch(/sorry/i);
  });

  it("carries a Hebrew pack through intact, and applies a Hebrew fix", async () => {
    const pack: GeneratedPack = {
      title: "חידון",
      rounds: [
        {
          title: "היסטוריה",
          category: "היסטוריה של ישראל",
          questions: [
            { text: "באיזו שנה הוכרזה מדינת ישראל?", answer: "1948", points: 1, type: "TEXT" },
            { text: "מי היה ראש הממשלה הראשון של ישראל?", answer: "דוד בן-גוריון", points: 1, type: "TEXT" },
          ],
        },
      ],
    };
    create
      .mockResolvedValueOnce(blindChecks({ R1Q1: { answer: "1948" }, R1Q2: { answer: "דוד בן-גוריון", wording_issue: "בדיקה" } }))
      .mockResolvedValueOnce(
        reply("emit_review", { reviews: [{ id: "R1Q2", verdict: "fix", reason: "ניסוח", text: "מי היה ראש הממשלה הראשון של מדינת ישראל?" }] })
      );

    const out = await reviewPack(pack, BLIND);

    // Hebrew survives the comparison (the old ASCII-only normaliser matched
    // every Hebrew answer to every other), and a flagged wording still goes on
    // to a verdict even when the answers agree.
    expect(out.blindAnswers.R1Q1.agreed).toBe(true);
    expect(out.blindAnswers.R1Q2).toMatchObject({ agreed: true, flags: ["wording: בדיקה"] });
    expect(out.pack.title).toBe("חידון");
    expect(out.pack.rounds[0].questions[0].text).toBe("באיזו שנה הוכרזה מדינת ישראל?");
    expect(out.pack.rounds[0].questions[1]).toMatchObject({ text: "מי היה ראש הממשלה הראשון של מדינת ישראל?", answer: "דוד בן-גוריון" });
  });
});

describe("reviewPack — request options", () => {
  // The SDK rejects `timeout: undefined` and a fractional timeout before
  // sending anything, which made every harness review fail. The stubbed
  // transport used to ignore this argument, so nothing noticed.
  it("sends no timeout when none is given, and a whole number when one is", async () => {
    create.mockResolvedValue(agreeing());

    await reviewPack(nineties(), BLIND);
    await reviewPack(nineties(), BLIND, { timeoutMs: 12_345.6 });

    expect(create.mock.calls[0][1]).toEqual({ maxRetries: 1 });
    expect(create.mock.calls[1][1]).toEqual({ maxRetries: 1, timeout: 12_345, signal: expect.any(AbortSignal) });
  });
});

/**
 * GH5. The timeout was per attempt and the SDK retries once, so a slow
 * review could take twice what the route had left and get the function
 * killed after the pack was paid for. One signal now bounds every attempt.
 */
describe("reviewPack — one deadline for the whole review (GH5)", () => {
  it("bounds the blind call, its retry included, with a signal", async () => {
    create.mockResolvedValue(agreeing());

    await reviewPack(nineties(), BLIND, { timeoutMs: 60_000 });
    const opts = create.mock.calls[0][1] as { signal: AbortSignal; timeout: number };

    expect(opts.signal).toBeInstanceOf(AbortSignal);
    expect(opts.timeout).toBeLessThanOrEqual(60_000);
  });

  it("reads the deadline's abort as a timeout", async () => {
    create.mockRejectedValue(new Anthropic.APIUserAbortError());

    const err = await reviewPack(nineties(), BLIND, { timeoutMs: 60_000 }).catch((e) => e);

    expect(err).toBeInstanceOf(ReviewFailedError);
    expect(err.kind).toBe("timeout");
  });
});

/**
 * GH6. When the blind pass flagged questions and the second call then
 * failed, the whole review was thrown away and the pack saved as generated,
 * flagged questions included (an apology written as a question, a wrong
 * answer). Now the questions the first pass confirmed are kept, and the
 * flagged ones are dropped, because nothing cleared them.
 */
describe("reviewPack — the second call fails (GH6)", () => {
  function flagTwo() {
    return blindChecks({
      R1Q1: { answer: "Spice Girls", wording_issue: "'British-Irish': they were English" },
      R1Q2: { answer: "", not_a_question: true },
      R1Q3: { answer: "Cher" },
      R2Q1: { answer: "Oasis" },
    });
  }

  it.each([
    ["is blocked by the content filter", () => new Anthropic.APIError(400, { error: { type: "invalid_request_error", message: "Output blocked by content filtering policy" } }, "400", undefined)],
    ["times out", () => new Anthropic.APIConnectionTimeoutError()],
  ])("keeps what the first pass confirmed and drops what it flagged when the second call %s", async (_case, error) => {
    create.mockResolvedValueOnce(flagTwo()).mockRejectedValueOnce(error());

    const out = await reviewPack(nineties(), BLIND, { timeoutMs: 120_000 });

    expect(out.pack.rounds.flatMap((r) => r.questions.map((q) => q.answer))).toEqual(["Cher", "Oasis"]);
    expect(out.dropped.map((d) => d.id)).toEqual(["R1Q1", "R1Q2"]);
    expect(out.dropped[0].reason).toMatch(/second check could not run/i);
    expect(out.complete).toBe(true);
    expect(out.adjudicationFailed).toBeDefined();
  });

  it("does the same without calling when there is too little time left for the second call", async () => {
    create.mockResolvedValueOnce(flagTwo());

    const out = await reviewPack(nineties(), BLIND, { timeoutMs: 5_000 });

    expect(create).toHaveBeenCalledTimes(1);
    expect(out.dropped.map((d) => d.id)).toEqual(["R1Q1", "R1Q2"]);
    expect(out.adjudicationFailed).toBe("no_time");
  });
});

describe("reviewPack — single", () => {
  it("is one call that sees the answers", async () => {
    create.mockResolvedValueOnce(
      reply("emit_review", {
        reviews: ["R1Q1", "R1Q2", "R1Q3", "R2Q1"].map((id) => ({ id, verdict: "ok", reason: "" })),
      })
    );

    const out = await reviewPack(nineties(), SINGLE);
    const sent = (create.mock.calls[0][0] as Request).messages[0].content as string;

    expect(create).toHaveBeenCalledTimes(1);
    expect(sent).toContain('"setter_answer":"Spice Girls"');
    expect(out.complete).toBe(true);
  });
});

describe("reviewPack — failures are ReviewFailedError, never a thrown pack", () => {
  async function failureKind(): Promise<string> {
    const err = await reviewPack(nineties(), BLIND).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReviewFailedError);
    return (err as ReviewFailedError).kind;
  }

  it("a timeout", async () => {
    create.mockRejectedValue(new Anthropic.APIConnectionTimeoutError());
    expect(await failureKind()).toBe("timeout");
  });

  it("a 429 or 5xx", async () => {
    create.mockRejectedValue(new Anthropic.APIError(529, { type: "error" }, "overloaded", undefined));
    expect(await failureKind()).toBe("api_error");
  });

  it("an exhausted account", async () => {
    create.mockRejectedValue(
      new Anthropic.APIError(400, { error: { type: "invalid_request_error", message: "Your credit balance is too low" } }, "400", undefined)
    );
    expect(await failureKind()).toBe("credit_exhausted");
  });

  it("no API key", async () => {
    clientAvailable = false;
    expect(await failureKind()).toBe("not_configured");
  });

  it("a refusal", async () => {
    create.mockResolvedValue({ stop_reason: "refusal", content: [], usage: { input_tokens: 1, output_tokens: 0 } });
    expect(await failureKind()).toBe("declined");
  });

  it("no tool call", async () => {
    create.mockResolvedValue({ stop_reason: "end_turn", content: [{ type: "text", text: "Looks fine." }], usage: { input_tokens: 1, output_tokens: 1 } });
    expect(await failureKind()).toBe("unusable_output");
  });

  it("a cut-off review", async () => {
    create.mockResolvedValue({ ...blindChecks({}), stop_reason: "max_tokens" });
    expect(await failureKind()).toBe("unusable_output");
  });

  it("a schema failure twice in a row, using neither response", async () => {
    create.mockResolvedValue({ ...blindChecks({}), stop_reason: "schema_enforcement_failed" });
    expect(await failureKind()).toBe("unusable_output");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("a review that drops everything", async () => {
    create
      .mockResolvedValueOnce(blindChecks({ R1Q1: { answer: "x" }, R1Q2: { answer: "x" }, R1Q3: { answer: "x" }, R2Q1: { answer: "Blur" } }))
      .mockResolvedValueOnce(
        reply("emit_review", { reviews: ["R1Q1", "R1Q2", "R1Q3", "R2Q1"].map((id) => ({ id, verdict: "drop", reason: "" })) })
      );
    expect(await failureKind()).toBe("nothing_left");
  });
});

// Opus 5.6: a billed 200 whose tool call may be cut short.
describe("reviewPack — a response that failed schema enforcement", () => {
  it("is discarded and asked for once more", async () => {
    create.mockResolvedValueOnce({ ...blindChecks({}), stop_reason: "schema_enforcement_failed" }).mockResolvedValueOnce(agreeing());

    const out = await reviewPack(nineties());

    expect(create).toHaveBeenCalledTimes(2);
    expect(out.complete).toBe(true);
    expect(out.usage).toHaveLength(2);
  });

  it("is not asked for again without the time for a whole review", async () => {
    create.mockResolvedValue({ ...agreeing(), stop_reason: "schema_enforcement_failed" });

    await expect(reviewPack(nineties(), undefined, { timeoutMs: 20_000 })).rejects.toMatchObject({ kind: "unusable_output" });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
