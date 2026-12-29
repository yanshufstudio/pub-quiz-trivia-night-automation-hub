import { z } from "zod";
import { degradeInvalidMultipleChoice, generatedQuestionFields, generatedRoundSchema } from "@/lib/quiz-schema";
import type { Pack, Question, Round } from "@/lib/api-types";
import { MEDIA_MIME } from "@/lib/media";
import { ACCEPTABLE_ANSWER_MAX, ACCEPTABLE_ANSWERS_MAX, ANSWER_MAX, QUESTION_TEXT_MAX } from "@/lib/pack-file-limits";
import { QUESTION_TYPE } from "@/lib/question-types";

/**
 * The portable pack file: what `GET /api/packs/[id]/export` writes and
 * `POST /api/packs/import` reads. Same shape the generator produces
 * (`generatedPackSchema`), plus a format/version envelope and the host's
 * `acceptableAnswers`, and minus anything database-specific (ids, indexes,
 * timestamps) so a file can be re-imported anywhere, any number of times.
 *
 * Version 2 (2026-09-13) adds an optional per-question `image`: the same
 * base64 a browser's FileReader would produce, decoded and put through
 * `prepareImageForStorage` — the exact function an upload goes through — on
 * import (see `POST /api/packs/import`). `POST /api/packs/import` is
 * unauthenticated, so a pack file's `image` field is exactly as hostile as an
 * upload's body and gets exactly the same check, never a lighter one. A v1
 * file (no `image` anywhere) still reads: the field is optional, and a v1
 * file's literal `version: 1` still matches the schema below.
 *
 * `language` (H1) came later without a new version: it is optional, and a build
 * that doesn't know it still reads every question. A file without one has its
 * language read from its text.
 */
export const PACK_FILE_FORMAT = "pub-quiz-pack";
export const PACK_FILE_VERSION = 2;

/**
 * Size ceilings for an imported file. Import is unauthenticated and there
 * was no ceiling at all: the 2026-09-17 stress run imported a 3,000-question
 * pack in a second. These are generous for any real night (a long one is 8
 * rounds of 15) and small enough that the editor and the print sheets stay
 * usable. Text limits mirror what the editor can show and what fits on a
 * printed sheet.
 */
export const PACK_LIMITS = {
  rounds: 40,
  questionsPerRound: 60,
  questionsTotal: 500,
  title: 200,
  roundTitle: 200,
  category: 120,
  questionText: QUESTION_TEXT_MAX,
  answer: ANSWER_MAX,
  option: 300,
  acceptableAnswer: ACCEPTABLE_ANSWER_MAX,
  /**
   * How many alternates one question may carry.
   *
   * Named here, and used by both the pack-file schema and the editor's PATCH
   * route, because the two disagreed: import accepted 20 of up to 200 characters
   * and the editor accepted 10 of up to 100. A pack imported with a dozen
   * alternates, or one alternate longer than a tweet, could not then be saved from
   * the editor at all — the host got "Couldn't save" and no reason (M5).
   */
  acceptableAnswersPerQuestion: ACCEPTABLE_ANSWERS_MAX,
} as const;

const fileImageSchema = z.object({
  mime: z.enum([MEDIA_MIME.JPEG, MEDIA_MIME.PNG]),
  // Base64, no data: prefix — validated for real (magic bytes, dimensions,
  // decodability) only after decoding, in the import route. A string that
  // merely fails to base64-decode is treated the same as an image that fails
  // that later validation: dropped, not a reason to fail the whole import.
  data: z.string().min(1),
});

const fileQuestionSchema = generatedQuestionFields
  .extend({
    text: z.string().min(1).max(PACK_LIMITS.questionText),
    answer: z.string().min(1).max(PACK_LIMITS.answer),
    options: z.array(z.string().min(1).max(PACK_LIMITS.option)).max(6).optional(),
    acceptableAnswers: z
      .array(z.string().min(1).max(PACK_LIMITS.acceptableAnswer))
      .max(PACK_LIMITS.acceptableAnswersPerQuestion)
      .optional(),
    image: fileImageSchema.optional(),
  })
  .transform(degradeInvalidMultipleChoice);

export const packFileSchema = z.object({
  format: z.literal(PACK_FILE_FORMAT),
  // Only versions this build actually understands. A newer, unlisted version
  // may carry fields this build would silently drop, so refuse it rather
  // than import a lossy copy.
  version: z.union([z.literal(1), z.literal(2)]),
  title: z.string().min(1).max(PACK_LIMITS.title),
  prompt: z.string().max(2000).optional(),
  /** Checked against the languages on offer by the import route. Blank is none. */
  language: z.string().max(35).nullish().transform((lang) => lang || undefined),
  rounds: z
    .array(
      generatedRoundSchema.extend({
        title: z.string().min(1).max(PACK_LIMITS.roundTitle),
        category: z.string().min(1).max(PACK_LIMITS.category),
        questions: z.array(fileQuestionSchema).min(1).max(PACK_LIMITS.questionsPerRound),
      })
    )
    .min(1)
    .max(PACK_LIMITS.rounds)
    .refine((rounds) => rounds.reduce((n, r) => n + r.questions.length, 0) <= PACK_LIMITS.questionsTotal, {
      message: `A pack can hold at most ${PACK_LIMITS.questionsTotal} questions`,
    }),
});

export type PackFile = z.infer<typeof packFileSchema>;

type ExportableQuestion = Question & {
  /** Only present when the caller's query actually fetched the bytes (the
   * lightweight `hasMedia`-only shape most reads use never has this) — see
   * packWithRoundsAndMediaArgs in session-state.ts, which the export route
   * uses for exactly this reason. */
  media?: { mime: string; bytes: Uint8Array } | null;
};

export function toPackFile(pack: Omit<Pack, "rounds"> & { rounds: (Omit<Round, "questions"> & { questions: ExportableQuestion[] })[] }): PackFile {
  return {
    format: PACK_FILE_FORMAT,
    version: PACK_FILE_VERSION,
    title: pack.title,
    prompt: pack.prompt || undefined,
    language: pack.language,
    rounds: pack.rounds.map((round) => ({
      title: round.title,
      category: round.category,
      questions: round.questions.map((q) => ({
        text: q.text,
        answer: q.answer,
        points: q.points,
        type: q.type,
        ...(q.type === QUESTION_TYPE.MULTIPLE_CHOICE ? { options: q.options } : {}),
        ...(q.acceptableAnswers.length > 0 ? { acceptableAnswers: q.acceptableAnswers } : {}),
        // The cast is safe: every QuestionMedia row's mime was itself set
        // from MEDIA_MIME by prepareImageForStorage (upload or a prior
        // import) — there is no path that stores anything else.
        ...(q.media
          ? {
              image: {
                mime: q.media.mime as typeof MEDIA_MIME.JPEG | typeof MEDIA_MIME.PNG,
                data: Buffer.from(q.media.bytes).toString("base64"),
              },
            }
          : {}),
      })),
    })),
  };
}
