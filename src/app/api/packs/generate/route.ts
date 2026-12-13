import { NextRequest, NextResponse } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { createPackFromGenerated } from "@/lib/create-pack";
import {
  generateQuizPack,
  IncompletePackError,
  ModelDeclinedError,
  UnusableModelOutputError,
  type GenerationResult,
} from "@/lib/generate-pack";
import { reviewForSaving, type ReviewedForSaving } from "@/lib/review-pack";
import { wizardRequestSchema } from "@/lib/quiz-schema";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import {
  MissingApiKeyError,
  isAnthropicCreditExhausted,
  CREDIT_EXHAUSTED_LOG,
} from "@/lib/anthropic";
import { sendAlertEmail } from "@/lib/alert-email";
import {
  canGenerate,
  effectivePlan,
  reserveFreeGeneration,
  withRolledPeriod,
  FREE_LIMIT,
} from "@/lib/creator";
import { hostSessionForRequest, unauthorized } from "@/lib/auth-guard";
import { reserveDailyGeneration } from "@/lib/daily-ceiling";
import {
  reserveFreeIpDaily,
  reserveFreeFailedGeneration,
  reserveMailboxGeneration,
} from "@/lib/free-allowance";
import {
  reserveProDailyGeneration,
  proDailyLimitError,
  countProGenerationInPeriod,
  reserveProFairUse,
} from "@/lib/pro-limits";
import { apiError } from "@/lib/api-error";

// Default wizard brief (four rounds) exceeds the platform's default function
// timeout; see docs/portfolio-readiness.md "Reopened 2026-09-08" for the
// measured cause. 60 was never the ceiling we had to live with: this team is
// on Vercel's Pro plan, where functions default to 300s and can be raised to
// 800s. A large brief killed at 60s has already spent the model tokens it
// burned getting there, so the low ceiling cost money and returned nothing.
export const maxDuration = 300;

/**
 * What the review may spend of maxDuration: the rest after generation, less
 * enough to save the pack and answer. The review's own timeout is set from
 * this, so a slow review ends as "not checked" rather than as a killed
 * function that loses the pack the host already paid for in time.
 */
const SAVE_MARGIN_MS = 15_000;

/**
 * One line per generated pack, for cost and accuracy tracking: tokens for
 * both calls, time, and what the review did. No brief text and nothing about
 * the host.
 */
function logGeneration(generated: GenerationResult, reviewed: ReviewedForSaving) {
  // A log line must never be what fails a generation that has been paid for.
  try {
    const g = generated.usage as GenerationResult["usage"] | undefined;
    const sum = (key: "inputTokens" | "outputTokens" | "durationMs") =>
      reviewed.usage.reduce((total, u) => total + u[key], 0);
    const reviewThinking = reviewed.usage.reduce((total, u) => total + (u.thinkingTokens ?? 0), 0);
    console.info(
      `pack-generated: review=${reviewed.record.status}` +
        (reviewed.failure ? ` review_failure=${reviewed.failure}` : "") +
        ` fixed=${reviewed.record.fixed} dropped=${reviewed.record.dropped}` +
        ` gen_model=${g?.model ?? "?"} gen_in=${g?.inputTokens ?? "?"} gen_out=${g?.outputTokens ?? "?"}` +
        ` gen_thinking=${g?.thinkingTokens ?? "?"} gen_ms=${g?.durationMs ?? "?"}` +
        ` gen_attempts=${generated.attempts ?? "?"} gen_surplus=${generated.surplusQuestions ?? "?"}` +
        ` review_calls=${reviewed.usage.length} review_model=${reviewed.usage[0]?.model ?? "-"}` +
        ` review_in=${sum("inputTokens")} review_out=${sum("outputTokens")}` +
        ` review_thinking=${reviewThinking} review_ms=${sum("durationMs")}`
    );
  } catch (err) {
    console.error("Could not log a pack generation:", err);
  }
}

/** ACC13: a failed generation was still paid for, so its tokens are logged too. */
function logFailedGeneration(err: unknown) {
  try {
    const failed = err as { name?: string; usage?: GenerationResult["usage"]; attempts?: number };
    const g = failed.usage;
    if (!g) return;
    console.info(
      `pack-generation-failed: error=${failed.name ?? "?"} gen_model=${g.model} gen_in=${g.inputTokens}` +
        ` gen_out=${g.outputTokens} gen_thinking=${g.thinkingTokens ?? "?"} gen_ms=${g.durationMs}` +
        ` gen_attempts=${failed.attempts ?? "?"}`
    );
  } catch (logErr) {
    console.error("Could not log a failed pack generation:", logErr);
  }
}

/**
 * Every generation failure used to come back as one 502 saying "Please try
 * again", including the failures where trying again provably cannot help.
 * These two split it by what the caller can actually do about it:
 *
 * - 422: the brief itself is the problem — it asked for more than one
 *   generation holds, or the model declined to write it. Either way the user
 *   has to change it, and retrying unchanged cannot help.
 * - 503: the upstream model API is rate-limiting or down. Retrying works,
 *   and the SDK has already retried twice by the time we get here. An exhausted
 *   Anthropic account is also 503, because generation really is unavailable —
 *   but with its own message, since retrying is the one thing that cannot fix
 *   it (H3).
 * - 502: everything else — an unusable response we can't attribute. Still
 *   worth retrying, so the message keeps saying so.
 */
function failureStatus(err: unknown): number {
  if (isAnthropicCreditExhausted(err)) return 503;
  if (err instanceof ModelDeclinedError) return 422;
  if (err instanceof UnusableModelOutputError && err.truncated) return 422;
  if (err instanceof Anthropic.APIError && (err.status === 429 || (err.status ?? 0) >= 500)) return 503;
  return 502;
}

function failureBody(err: unknown): {
  error: string;
  declined?: true;
  notConfigured?: true;
  generationPaused?: true;
} {
  // Ahead of everything else: an exhausted account is a 400 from the SDK, so the
  // rate-limit branch below would not catch it and the generic 502 message would.
  if (isAnthropicCreditExhausted(err)) {
    return { ...apiError("generationPaused"), generationPaused: true };
  }
  // The model's own explanation, verbatim — it is the only thing that tells
  // the user what to change. `declined` is what stops /create offering a
  // retry that cannot succeed.
  if (err instanceof ModelDeclinedError) {
    return {
      // The model's own reason is in its words, so it carries no code.
      ...(err.reason ? { error: err.reason } : apiError("declined")),
      declined: true,
    };
  }
  // ACC8: short or malformed twice. The generator words it, since only it
  // knows what came back ("asked for 24 questions, got 9").
  if (err instanceof IncompletePackError) {
    return { error: err.hostMessage };
  }
  if (err instanceof UnusableModelOutputError && err.truncated) {
    return apiError("packTooBigToGenerate");
  }
  if (err instanceof Anthropic.APIError && (err.status === 429 || (err.status ?? 0) >= 500)) {
    return apiError("aiServiceDown");
  }
  return apiError("generationFailed");
}

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  // Each call spends real Anthropic API credit, so this is throttled
  // per-IP to bound the cost of a scripted abuse loop hitting a public URL.
  const limited = await rateLimit(req, "packs:generate", { limit: 5, windowMs: 10 * 60 * 1000 });
  if (!limited.allowed) {
    return NextResponse.json(
      apiError("tooManyGenerations"),
      { status: 429, headers: { "Retry-After": String(limited.retryAfterSeconds) } }
    );
  }

  // Generation is a host action and costs real money, so it needs a real
  // account. Behind the per-IP limiter, so an unauthenticated flood is
  // bounded before it can cost a session lookup.
  const host = await hostSessionForRequest(req);
  if (!host) return unauthorized();

  // Validated before anything is reserved. A malformed body used to mint a
  // Creator row and hand out a cookie on its way to a 400 — free storage for
  // anyone pointing a script at the endpoint.
  const body = await req.json().catch(() => null);
  const parsed = wizardRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ...apiError("invalidRequest"), details: parsed.error.flatten() }, { status: 400 });
  }

  // Identity, and the row that carries the allowance. A signed-out caller
  // never gets here at all now, which closes the hole this comment used to
  // describe from the other end: a cookie-less curl loop was an unlimited
  // generator because every request arrived as a brand-new creator with a
  // full allowance. There is no "brand-new creator per request" any more —
  // an account has exactly one, and clearing cookies does not make another.
  const existing = host.creator;
  // effectivePlan, not existing.plan: a sandbox grant must not buy production
  // generation, and a preview must not read production's (C1). It matters beyond
  // the free allowance — which canGenerate and reserveFreeGeneration already gate
  // — because this is also what decides which daily ceiling bucket the request
  // spends from, whether the per-address free cap applies, and whether a Pro
  // per-subscriber unit is reserved.
  const plan = effectivePlan(existing, host.user.email);

  // Settle this creator's own cap first, against the row we already have.
  // reserveFreeGeneration below is still the authority — this read cannot be
  // trusted to decide anything — but a creator who is plainly out of packs
  // should not INCR and then DECR the shared daily counter on the way to a
  // 403. At the ceiling boundary that churn can make a genuine visitor whose
  // request interleaves read one over the limit and be refused capacity that
  // is not actually in use.
  if (!canGenerate(existing, host.user.email)) {
    return NextResponse.json(
      {
        ...apiError("freePacksUsed"),
        packsGeneratedInPeriod: withRolledPeriod(existing).packsGeneratedInPeriod,
        limit: FREE_LIMIT,
      },
      { status: 403 }
    );
  }

  /**
   * H1(a) — how many free packs one address may take in a day.
   *
   * Signing up is free, so a caller with a supply of addresses had an unbounded
   * supply of free allowances; the per-IP limiter above is 5 per 10 minutes,
   * about 720 a day, which is a throttle and not a cap. FREE only: a Pro
   * subscriber has paid, and a pub's shared address must not throttle the person
   * running the quiz on it.
   *
   * Ahead of the shared ceiling so a refused caller never touches it.
   */
  // GH7: this account's paid-for failures today. First, so an account that has
  // used them up is refused before any other counter is touched.
  const failed = plan === "PRO" ? null : await reserveFreeFailedGeneration(existing.id);
  if (failed && !failed.allowed) {
    return NextResponse.json(
      { ...apiError("freeFailedLimit"), failedGenerationLimitReached: true, limit: failed.limit },
      { status: 429, headers: { "Retry-After": String(failed.retryAfterSeconds) } }
    );
  }

  const freeIp =
    plan === "PRO" ? null : await reserveFreeIpDaily(clientIp(req));
  if (freeIp && !freeIp.allowed) {
    await failed?.release();
    return NextResponse.json(
      { ...apiError("freeIpLimit"), freeIpLimitReached: true, limit: freeIp.limit },
      { status: 429, headers: { "Retry-After": String(freeIp.retryAfterSeconds) } }
    );
  }

  // The ceiling that actually bounds the bill, taken before anything is spent
  // and before any row is written. There is no identity in its key, so
  // rotating or dropping cookies does not move it.
  const daily = await reserveDailyGeneration(plan);
  if (!daily.allowed) {
    await freeIp?.release();
    await failed?.release();
  }
  if (!daily.allowed && daily.unavailable) {
    // The counter could not be reached, so the ceiling could not be checked
    // and nothing is spent (N1). This is not "you are out of packs" and must
    // not read like it: no limit, no allowance, no mention of the plan, and a
    // Retry-After measured in seconds rather than until midnight.
    return NextResponse.json(
      { ...apiError("ceilingUnavailable"), generationPaused: true },
      { status: 503, headers: { "Retry-After": String(daily.retryAfterSeconds) } }
    );
  }
  if (!daily.allowed) {
    return NextResponse.json(
      {
        error:
          plan === "PRO"
            ? "TriviaFoundry has hit today's generation ceiling across all accounts. " +
              "This is a safety limit, not your subscription — please try again tomorrow, " +
              "and email us if you need it raised."
            : "TriviaFoundry has hit today's free generation ceiling across all visitors. " +
              "Pro subscribers generate from a separate allowance — see /pricing — " +
              "or try again tomorrow.",
        dailyCeilingReached: true,
        limit: daily.limit,
      },
      { status: 503, headers: { "Retry-After": String(daily.retryAfterSeconds) } }
    );
  }

  /**
   * And this subscriber's own share of it (H2).
   *
   * Taken after the shared ceiling on purpose: a deployment-wide pause should
   * be reported as one, not as "you have made too many". The shared ceiling has
   * no identity in its key, which is what makes it proof against rotating
   * cookies — and also what means one Pro subscriber running a loop could eat
   * the whole day's Pro capacity and lock out every other paying customer. This
   * is their share of it.
   *
   * FREE callers skip it entirely: their bound is the per-creator free
   * allowance below, and paying for a cap they are not subject to would be a
   * wasted round trip on the commonest path.
   */
  const proDaily = plan === "PRO" ? await reserveProDailyGeneration(existing.id) : null;
  if (proDaily && !proDaily.allowed) {
    // Hand the shared unit back: this request is not going to spend it, and
    // leaving it reserved would take capacity from somebody who would.
    await daily.release();
    if (proDaily.unavailable) {
      return NextResponse.json(
        { ...apiError("ceilingUnavailable"), generationPaused: true },
        { status: 503, headers: { "Retry-After": String(proDaily.retryAfterSeconds) } }
      );
    }
    if (proDaily.generationOff) {
      // The owner has set PRO_USER_DAILY_PACK_LIMIT to 0. That is the service
      // being off, not this subscriber being over a limit, so it gets 503 rather
      // than 429 and the short Retry-After — a 429 with eleven hours on it would
      // contradict a message that says "try again later" and blames us.
      return NextResponse.json(
        { ...proDailyLimitError(proDaily.limit), generationPaused: true },
        { status: 503, headers: { "Retry-After": String(proDaily.retryAfterSeconds) } }
      );
    }
    // 429, not 403: this is a rate, and it resets. A 403 would read as "your
    // subscription does not allow this", which is the opposite of true.
    return NextResponse.json(
      {
        ...proDailyLimitError(proDaily.limit),
        proDailyLimitReached: true,
        limit: proDaily.limit,
      },
      { status: 429, headers: { "Retry-After": String(proDaily.retryAfterSeconds) } }
    );
  }

  // PRC5: Pro fair use, a rolling 30-day window. The body carries the reset
  // date and never the number, which stays unpublished (M12).
  const fairUse = plan === "PRO" ? await reserveProFairUse(existing) : null;
  if (fairUse && !fairUse.allowed) {
    await proDaily?.release();
    await daily.release();
    return NextResponse.json(
      { ...fairUse.refusal, proFairUseLimitReached: true },
      { status: 429, headers: { "Retry-After": String(fairUse.retryAfterSeconds) } }
    );
  }

  // Claimed before the model call, not counted after it: the check and the
  // increment are one atomic statement, so two concurrent requests from one
  // account can no longer both pass on the same stale read (M12).
  const reservation = await reserveFreeGeneration(existing, host.user.email);
  if (!reservation.reserved) {
    await daily.release();
    await freeIp?.release();
    await failed?.release();
    const res = NextResponse.json(
      {
        ...apiError("freePacksUsed"),
        packsGeneratedInPeriod: reservation.used,
        limit: FREE_LIMIT,
      },
      { status: 403 }
    );
    return res;
  }

  /**
   * H1(b) — and one of the *mailbox's*, which is the allowance a supply of
   * aliases cannot rotate around.
   *
   * After the per-account claim rather than before it, so an account that is
   * simply out of its own two packs is told that by the check that knows it,
   * and the shared row is not touched on the way to a refusal it had no part
   * in. FREE only: `reserveFreeGeneration` reserves nothing for PRO, and a
   * subscriber has no free allowance to share.
   *
   * The message is deliberately the same one above — see MAILBOX_LIMIT_MESSAGE.
   *
   * `periodStartedAt` is passed so the shared allowance is anchored to the oldest
   * account behind the mailbox rather than to its first generation. Without it an
   * honest host who signs up and generates three weeks later is refused for the
   * rest of the month after their own period has rolled.
   */
  const mailbox =
    plan === "PRO"
      ? null
      : await reserveMailboxGeneration(host.user.email, existing.periodStartedAt);
  if (mailbox && !mailbox.reserved) {
    await reservation.release();
    await daily.release();
    await freeIp?.release();
    await failed?.release();
    return NextResponse.json(
      {
        ...apiError("freePacksUsed"),
        packsGeneratedInPeriod: mailbox.used,
        limit: mailbox.limit,
      },
      { status: 403 }
    );
  }

  /**
   * Give back what this request reserved but did not spend.
   *
   * The two reservations are not refunded on the same terms, because they
   * guard different things. The creator's free pack is a fairness allowance:
   * a user should never lose one to our failure, so it always comes back. The
   * daily ceiling is a *bill* control, and the bill is charged the moment the
   * model produces a completion — a brief that runs to the full 16k
   * max_tokens and then fails validation is the most expensive call the app
   * can make. Refunding the ceiling for those would have left the loop that
   * generates them bounded by nothing but the per-IP throttle, which is the
   * exact hole this ceiling exists to close.
   *
   * So the ceiling is only handed back when we are confident nothing was
   * generated: no client at all (MissingApiKeyError, thrown before the
   * request is built), or the API rejecting the request outright
   * (Anthropic.APIError — a 429 or a 5xx produces no completion and no
   * charge). Everything else keeps its unit.
   */
  const releaseReservations = async (err: unknown) => {
    const nothingWasGenerated = err instanceof MissingApiKeyError || err instanceof Anthropic.APIError;
    try {
      await reservation.release();
      await mailbox?.release();
      // Fair use is a host's allowance too, so it comes back whatever failed.
      await fairUse?.release();
      if (nothingWasGenerated) {
        // GH7: the address's free unit and the account's failure slot come back
        // on the ceiling's terms. Refunding them for a paid-for failure let one
        // address send failing briefs all day without ever reaching its cap.
        await freeIp?.release();
        await failed?.release();
        await daily.release();
        // Same terms as the shared ceiling: this subscriber's daily unit comes
        // back only when we are confident the model produced nothing.
        await proDaily?.release();
      }
    } catch (releaseErr) {
      // Never let bookkeeping replace the diagnosis. Without this, a database
      // blip or an Upstash timeout in here would throw straight out of the
      // catch block below and the caller would get an opaque 500 instead of
      // the 422 telling them exactly what to change.
      console.error("Failed to release a generation reservation:", releaseErr);
    }
  };

  let generated;
  try {
    // GH5: generation, its retries and ACC8's second attempt all end inside
    // the function's time, with room left to save. What is left after it
    // goes to the review, which ends as "not checked" if it runs short.
    generated = await generateQuizPack(parsed.data.prompt, undefined, {
      deadline: startedAt + maxDuration * 1000 - SAVE_MARGIN_MS,
    });
  } catch (err) {
    await releaseReservations(err);
    logFailedGeneration(err);
    if (err instanceof MissingApiKeyError) {
      // Not an upstream failure — nothing to hide, and "please try again"
      // would be actively misleading here since retrying can't help.
      const res = NextResponse.json(
        {
          ...apiError("notConfigured"),
          // Three different conditions answer 503 — this one, the daily
          // ceiling, and an upstream model outage — so the client cannot tell
          // them apart from the status. Only this one means "generation is
          // not set up here", and only this one should offer the demo pack.
          notConfigured: true,
        },
        { status: 503 }
      );
      return res;
    }
    // Log the real cause server-side; don't forward raw SDK/API error
    // internals (model names, request ids, etc.) to the client. A decline is
    // not a failure — the model worked, it just said no — so it is not logged
    // as one, or every refused brief would read like an outage.
    if (isAnthropicCreditExhausted(err)) {
      // The one generation failure that needs somebody to do something about it
      // rather than a retry, so it is logged as its own thing and with a string
      // worth alerting on.
      console.error(
        `${CREDIT_EXHAUSTED_LOG}: the Anthropic account cannot be charged, so no pack can be ` +
          `generated until it is topped up. Retrying will not help.`,
        err
      );
      await sendAlertEmail(
        "Anthropic credit exhausted",
        "Pack generation is paused: the Anthropic account cannot be charged. Top it up or check auto-reload."
      );
    } else if (err instanceof ModelDeclinedError) {
      console.warn("Quiz pack brief declined by the model:", err.reason || err.detail || "(no reason given)");
    } else {
      console.error("Quiz pack generation failed:", err);
      const status = failureStatus(err);
      if (status >= 500) {
        await sendAlertEmail(
          "Pack generation failed",
          `Pack generation answered ${status}: the model call failed or its output could not be used.`
        );
      }
    }
    const res = NextResponse.json(failureBody(err), { status: failureStatus(err) });
    return res;
  }

  if (generated.droppedQuestions > 0 || generated.droppedRounds > 0) {
    console.warn(
      `Quiz pack salvaged: dropped ${generated.droppedQuestions} question(s) and ` +
        `${generated.droppedRounds} round(s)${generated.truncated ? " after a max_tokens truncation" : ""}.`
    );
  }

  /**
   * ACC2: the accuracy review. It runs after the generation has been paid for
   * and counted, and it cannot undo either: whatever goes wrong in it, the
   * unreviewed pack is saved and marked not checked, and nothing reserved
   * above is released for it — the generation happened. It never throws.
   */
  const reviewed = await reviewForSaving(
    generated.pack,
    maxDuration * 1000 - (Date.now() - startedAt) - SAVE_MARGIN_MS
  );
  logGeneration(generated, reviewed);
  if (reviewed.failure === "credit_exhausted") {
    await sendAlertEmail(
      "Anthropic credit exhausted",
      "Packs are being saved unchecked: the Anthropic account ran out of credit during the accuracy review. Top it up or check auto-reload."
    );
  }

  let pack;
  try {
    pack = await createPackFromGenerated(reviewed.pack, parsed.data.prompt, existing.id, reviewed.record);
  } catch (err) {
    // The model ran and was billed, so the daily unit stays spent — but the
    // caller has nothing to show for it, and charging them a free pack for
    // our storage failure would, at FREE_LIMIT of 2, lock them out for 30
    // days after two of these.
    console.error("Generated pack could not be saved:", err);
    try {
      await reservation.release();
      await mailbox?.release();
      await fairUse?.release();
      // The model ran and was billed, so the shared ceiling keeps its unit, and
      // so do the address's free unit and the account's failure slot (GH7) —
      // but this subscriber has nothing to show for it, and one of their ten a
      // day should not be spent on our storage failure.
      await proDaily?.release();
    } catch (releaseErr) {
      console.error("Failed to release a generation reservation:", releaseErr);
    }
    await sendAlertEmail("Generated pack not saved", "A generated pack could not be saved to the database and the host got a 500.");
    const res = NextResponse.json(
      apiError("generatedNotSaved"),
      { status: 500 }
    );
    return res;
  }

  // Counted now rather than reserved earlier, because this is a record of what
  // was produced rather than a permit to produce it: /refunds quotes this number
  // back to a host, and a pack that failed to save is not one they generated
  // (M8). It never throws — losing a count is a smaller failure than answering
  // 500 for a pack that exists.
  if (proDaily) await countProGenerationInPeriod(existing.id);
  // GH7: a saved pack is not a failure.
  await failed?.release();

  const res = NextResponse.json({ pack }, { status: 201 });
  return res;
}
