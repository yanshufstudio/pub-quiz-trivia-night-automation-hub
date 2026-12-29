import { db } from "@/lib/db";
import { detectLanguage, type Language } from "@/i18n";
import type { GeneratedPack } from "@/lib/quiz-schema";
import { isValidOptionSet, QUESTION_TYPE, serializeOptions } from "@/lib/question-types";

type PackInput = GeneratedPack & {
  /** Read from the pack's own words when not given (H1). */
  language?: Language;
};

/** What the accuracy review (ACC2) recorded about a generated pack. Import
 * and the demo pass none, which leaves every field NULL. */
export type PackReviewRecord = {
  status: "checked" | "not_checked";
  fixed: number;
  dropped: number;
  /** JSON, for support: which questions changed and why, or why no review. */
  notes: string;
};

function wordsOf(pack: PackInput): string {
  return pack.rounds
    .flatMap((round) => [round.title, ...round.questions.flatMap((q) => [q.text, q.answer])])
    .join(" ");
}

/** `creatorId` null makes an ownerless pack: listed for everyone, editable by
 * no one (see src/lib/pack-access.ts). The seeded demo pack is the one
 * intended case; generate and import always pass a real creator. */
export async function createPackFromGenerated(
  generated: PackInput,
  prompt: string,
  creatorId: string | null = null,
  review?: PackReviewRecord
) {
  return db.quizPack.create({
    data: {
      title: generated.title,
      prompt,
      creatorId,
      language: generated.language ?? detectLanguage(wordsOf(generated)),
      ...(review
        ? {
            reviewStatus: review.status,
            reviewFixed: review.fixed,
            reviewDropped: review.dropped,
            reviewNotes: review.notes,
          }
        : {}),
      rounds: {
        create: generated.rounds.map((round, roundIndex) => ({
          index: roundIndex,
          title: round.title,
          category: round.category,
          questions: {
            create: round.questions.map((question, questionIndex) => ({
              index: questionIndex,
              text: question.text,
              answer: question.answer,
              points: question.points,
              // GH3: a usable option set is a multiple-choice question whatever
              // it was typed; without one it is free text, as before.
              ...(isValidOptionSet(question.options ?? [], question.answer)
                ? { type: QUESTION_TYPE.MULTIPLE_CHOICE, options: serializeOptions(question.options ?? []) }
                : { type: QUESTION_TYPE.TEXT, options: null }),
              acceptableAnswers:
                question.acceptableAnswers && question.acceptableAnswers.length > 0
                  ? serializeOptions(question.acceptableAnswers)
                  : null,
            })),
          },
        })),
      },
    },
    include: { rounds: { include: { questions: true }, orderBy: { index: "asc" } } },
  });
}
