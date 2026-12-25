"use client";

import type { ElementType } from "react";
import { useT } from "@/i18n/react";

/**
 * A question's text, the same way on the host desk, the phones and the TV.
 *
 * The direction comes from the text itself (`t.dirOf`), so a Hebrew or Arabic
 * question lays out right to left inside an English page. Every piece of text a
 * pack or a team supplies — questions, options, answers, team names — carries
 * it; this component is where questions get it.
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
    <Tag dir={useT().dirOf(text)} className={`whitespace-pre-line break-words ${className}`}>
      {text}
    </Tag>
  );
}
