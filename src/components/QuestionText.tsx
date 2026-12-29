"use client";

import type { ElementType } from "react";
import { useGameT } from "@/i18n/react";

/**
 * A question's text, the same way on the host desk, the phones and the TV.
 *
 * The direction comes from the text itself (`t.dirOf`), so a Hebrew or Arabic
 * question lays out right to left inside an English page. Every piece of text a
 * pack or a team supplies — questions, options, answers, team names — carries
 * it; the two components here are where most of it gets it.
 */
export function QuestionText({
  text,
  as: Tag = "p",
  className = "",
}: {
  text: string;
  as?: ElementType;
  className?: string;
}) {
  return (
    <Tag dir={useGameT().dirOf(text)} className={`whitespace-pre-line break-words ${className}`}>
      {text}
    </Tag>
  );
}

/** Any other short text a pack or a team wrote (an option, an answer, a name),
 * inline so that the line around it keeps its own alignment. */
export function WrittenText({ text, className }: { text: string | null | undefined; className?: string }) {
  return (
    <span dir={useGameT().dirOf(text ?? "")} className={className}>
      {text}
    </span>
  );
}
