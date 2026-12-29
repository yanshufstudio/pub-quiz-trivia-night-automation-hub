import { QUESTION_TYPE } from "@/lib/question-types";

/**
 * Fold an answer down to the form two answers are compared in.
 *
 * The old implementation ended with `.replace(/[^a-z0-9\s]/g, "")`, an
 * ASCII-only class that deleted every other character outright rather than
 * just punctuation. A Hebrew quiz was the worst case: "ירושלים", "!!!" and ""
 * all came out as "", so every team matched every other team *and* a blank
 * answer box scored correct; "תל אביב" and "באר שבע" both came out as a
 * single space. Latin script was quietly damaged too — "café" lost its é and
 * became "caf", so a team typing "cafe" was marked wrong.
 *
 * So: decompose (NFKD), drop the combining marks that decomposition leaves
 * behind, and keep letters and digits in *any* script rather than in one.
 */
export function normalizeAnswer(raw: string): string {
  return (
    raw
      .normalize("NFKD")
      .toLowerCase()
      // The marks NFKD just split off: the acute in "café", and Hebrew
      // niqqud, which a host may type and a team almost never does.
      .replace(/\p{M}/gu, "")
      .replace(/[^\p{L}\p{N}\s]/gu, "")
      .replace(/\s+/g, " ")
      .trim()
      // After the punctuation strip, not before it. Running first, this saw
      // the opening quote of a quoted `"The Beatles"` rather than the "the",
      // left the article in place, and stopped it matching a bare "Beatles".
      .replace(/^(a|an|the)\s+/, "")
  );
}

const UNITS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** English number words from zero to a hundred, each with its digits. */
const NUMBER_WORDS = new Map<string, string>();
UNITS.forEach((word, n) => NUMBER_WORDS.set(word, String(n)));
TENS.forEach((tens, t) => {
  if (!tens) return;
  NUMBER_WORDS.set(tens, String(t * 10));
  // "twenty-one" reaches here as "twentyone": the hyphen went with the punctuation.
  for (let u = 1; u <= 9; u++) NUMBER_WORDS.set(tens + UNITS[u], String(t * 10 + u));
});
NUMBER_WORDS.set("hundred", "100");

/**
 * A normalized answer with its English number words, zero to a hundred, as
 * digits, so "Seven Wonders" and "7 Wonders" compare equal. "twenty one" is
 * read as one number, and so are "one hundred" and "a hundred". Ordinals
 * ("seventh") and larger numbers are left as they are.
 */
function withDigits(normalized: string): string {
  const words = normalized.split(" ");
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const next = words[i + 1];
    const unit = next === undefined ? -1 : UNITS.indexOf(next);
    if ((word === "one" || word === "a") && next === "hundred") {
      out.push("100");
      i++;
    } else if (word !== "" && TENS.includes(word) && unit >= 1 && unit <= 9) {
      out.push(NUMBER_WORDS.get(word + next)!);
      i++;
    } else {
      out.push(NUMBER_WORDS.get(word) ?? word);
    }
  }
  return out.join(" ");
}

const HEBREW = /\p{Script=Hebrew}/u;
const FINAL_LETTERS: Record<string, string> = { ך: "כ", ם: "מ", ן: "נ", ף: "פ", ץ: "צ" };
/** One prefix letter (the, and, in, to, from, that, as), or two that go together. */
const HEBREW_PREFIXES = [/^[הובלמשכ]/, /^(?:[וש][הבלמכ]|מה|כש)/];

/** Final letters as their ordinary form, and no spaces: a hyphen or maqaf goes
 * with the punctuation, so "בן-גוריון" and "בן גוריון" differ only by a space. */
const foldHebrew = (normalized: string) =>
  normalized.replace(/[ךםןףץ]/g, (letter) => FINAL_LETTERS[letter]).replace(/ /g, "");

/** The answer without its prefix. At least four characters must be left, or
 * "שמים" (sky) would be "מים" (water); two are enough after "ה" (the). */
function withoutHebrewPrefix(normalized: string): string[] {
  return HEBREW_PREFIXES.flatMap((prefix) => {
    const letters = prefix.exec(normalized)?.[0];
    if (!letters || normalized.split(" ")[0].length - letters.length < 2) return [];
    const rest = foldHebrew(normalized.slice(letters.length));
    return rest.length >= (letters === "ה" ? 2 : 4) ? [rest] : [];
  });
}

/** H1: a prefix comes off one side only, so "שלום" and "בלום" stay apart. */
function sameInHebrew(a: string, b: string): boolean {
  if (b === "" || !(HEBREW.test(a) || HEBREW.test(b))) return false;
  const [foldedA, foldedB] = [foldHebrew(a), foldHebrew(b)];
  return (
    foldedA === foldedB || withoutHebrewPrefix(a).includes(foldedB) || withoutHebrewPrefix(b).includes(foldedA)
  );
}

/** True when `submitted` normalizes to match `correct`, or any of the
 * question's host-approved `acceptableAnswers` — alternate spellings,
 * nicknames, or partial names ("7" for "Seven", "Leo" for "Leonardo
 * DiCaprio") that would otherwise score wrong until manually overridden.
 * A tapped option was not typed, so the Hebrew leeway is not for it. */
export function isLikelyCorrect(
  submitted: string,
  correct: string,
  acceptableAnswers: string[] = [],
  type: string = QUESTION_TYPE.TEXT
): boolean {
  const normalizedSubmitted = normalizeAnswer(submitted);
  // Nothing matches nothing. An answer that normalizes away to nothing —
  // all punctuation, or (before the fix above) anything not written in the
  // Latin alphabet — used to match every other such answer, which is how a
  // Hebrew quiz scored an empty answer box correct.
  if (normalizedSubmitted === "") return false;
  const submittedDigits = withDigits(normalizedSubmitted);
  return [correct, ...acceptableAnswers].some((answer) => {
    const digits = withDigits(normalizeAnswer(answer));
    return digits === submittedDigits || (type !== QUESTION_TYPE.MULTIPLE_CHOICE && sameInHebrew(submittedDigits, digits));
  });
}
