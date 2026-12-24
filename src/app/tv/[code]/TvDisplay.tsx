"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import QRCode from "react-qr-code";
import { QuestionText } from "@/components/QuestionText";
import { RoundCountdown } from "@/components/RoundCountdown";
import { Wordmark } from "@/components/Wordmark";
import type { RoundDisplayState, RoundQuestionView, ScoreboardRow } from "@/lib/api-types";
import { buildJoinUrl } from "@/lib/join-url";
import { questionLabel } from "@/lib/question-number";
import { questionMediaUrl } from "@/lib/question-media-url";
import { noScoresYet, rankOf } from "@/lib/scoreboard-summary";
import { getT, toLanguage } from "@/i18n";
import { LanguageProvider, useT } from "@/i18n/react";

/**
 * The pub's TV (RM9).
 *
 * A fixed 1920×1080 stage, scaled to fit whatever screen it is on, so a TV's
 * own browser, a cast tab and a laptop on Extend all show the same picture
 * with nothing to scroll or zoom. Nothing on it needs a mouse or hover — a TV
 * remote cannot provide either. It polls every three seconds; a failed poll
 * shows a small "Reconnecting…" badge and backs off, and a 429 waits for as
 * long as the server says to, so the screen never goes dead.
 */

const STAGE_W = 1920;
const STAGE_H = 1080;
const POLL_MS = 3000;
const ENDED_POLL_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

function subscribeResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}
const windowSize = () => `${window.innerWidth}x${window.innerHeight}`;

function subscribeFullscreen(onChange: () => void) {
  document.addEventListener("fullscreenchange", onChange);
  return () => document.removeEventListener("fullscreenchange", onChange);
}

export function TvDisplay({ code }: { code: string }) {
  const pageT = useT();
  const [state, setState] = useState<RoundDisplayState | null>(null);
  const [failing, setFailing] = useState(false);
  const [missing, setMissing] = useState(false);

  const size = useSyncExternalStore(subscribeResize, windowSize, () => `${STAGE_W}x${STAGE_H}`);
  const [w, h] = size.split("x").map(Number);
  const scale = Math.min(w / STAGE_W, h / STAGE_H);

  const fullscreen = useSyncExternalStore(
    subscribeFullscreen,
    () => document.fullscreenElement != null,
    () => false
  );
  const canFullscreen = useSyncExternalStore(
    subscribeFullscreen,
    () => document.fullscreenEnabled === true,
    () => false
  );

  // Poll, backing off on failure. A 429 carries Retry-After; wait at least
  // that long rather than make the limiter's job harder.
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let failures = 0;

    async function poll() {
      let wait = POLL_MS;
      // Nobody is watching a hidden tab: skip the request and look again shortly.
      if (document.visibilityState !== "visible") {
        timer = window.setTimeout(poll, wait);
        return;
      }
      try {
        const res = await fetch(`/api/sessions/${code}/display`, { cache: "no-store" });
        if (res.status === 404) {
          if (!cancelled) setMissing(true);
        } else if (!res.ok) {
          failures += 1;
          const retryAfter = Number(res.headers.get("Retry-After")) * 1000 || 0;
          wait = Math.max(retryAfter, Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS));
          if (!cancelled) setFailing(true);
        } else {
          const body = (await res.json()) as RoundDisplayState;
          failures = 0;
          // A finished game changes only if the host corrects a score, so it is
          // asked about rarely: a TV left on used to poll every 3 s all night.
          if (body.status === "ENDED") wait = ENDED_POLL_MS;
          if (!cancelled) {
            setState(body);
            setFailing(false);
            setMissing(false);
          }
        }
      } catch {
        failures += 1;
        wait = Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS);
        if (!cancelled) setFailing(true);
      }
      if (!cancelled) timer = window.setTimeout(poll, wait);
    }

    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code]);

  // Keep the screen awake where the browser allows it. The lock is dropped
  // whenever the page is hidden, so it is asked for again on return.
  useEffect(() => {
    type WakeLock = { release: () => Promise<void> };
    const nav = navigator as Navigator & { wakeLock?: { request: (type: "screen") => Promise<WakeLock> } };
    let lock: WakeLock | null = null;
    const request = () => {
      if (document.visibilityState !== "visible" || !nav.wakeLock) return;
      nav.wakeLock
        .request("screen")
        .then((l) => {
          lock = l;
        })
        .catch(() => {});
    };
    request();
    document.addEventListener("visibilitychange", request);
    return () => {
      document.removeEventListener("visibilitychange", request);
      void lock?.release().catch(() => {});
    };
  }, []);

  const t = state ? getT(toLanguage(state.language)) : pageT;

  return (
    <LanguageProvider lang={t.lang} document>
    <div className="stage-surface tv-surface fixed inset-0 overflow-hidden bg-stage-deep text-stage-fg">
      <div
        data-testid="tv-stage"
        className="absolute left-1/2 top-1/2 overflow-hidden bg-stage"
        style={{
          width: STAGE_W,
          height: STAGE_H,
          transform: `translate(-50%, -50%) scale(${scale})`,
        }}
      >
        {missing ? (
          <Centered>
            <p className="text-[64px] font-semibold">{t("tv.noGame", { code })}</p>
            <p className="mt-6 text-[36px] text-stage-muted">{t("tv.checkCode")}</p>
          </Centered>
        ) : state ? (
          <Screen state={state} />
        ) : (
          <Centered>
            <p className="text-[48px] text-stage-muted">{t("tv.connecting")}</p>
          </Centered>
        )}

        {failing ? (
          <p
            role="status"
            className="absolute end-10 top-8 rounded-full bg-black/50 px-6 py-2 text-[28px] font-semibold text-stage-fg"
          >
            {t("common.reconnecting")}
          </p>
        ) : null}
      </div>

      {canFullscreen && !fullscreen ? (
        <button
          type="button"
          onClick={() => void document.documentElement.requestFullscreen().catch(() => {})}
          className="absolute bottom-4 end-4 z-10 min-h-11 rounded-xl bg-white/10 px-4 text-sm font-semibold"
        >
          {t("tv.fullScreen")}
        </button>
      ) : null}
    </div>
    </LanguageProvider>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full flex-col items-center justify-center px-24 text-center">{children}</div>;
}

function Screen({ state }: { state: RoundDisplayState }) {
  const t = useT();
  if (state.scoreboard && (state.scoreboardShown || state.status === "ENDED")) {
    return <ScoreboardScreen state={state} rows={state.scoreboard} />;
  }
  switch (state.status) {
    case "LOBBY":
      return <Lobby state={state} />;
    case "ROUND_OPEN":
      return <OpenRound state={state} />;
    case "ROUND_MARKING":
      return (
        <Centered>
          <p className="text-[40px] font-semibold uppercase tracking-[0.2em] text-gold">
            {t("common.roundN", { round: state.roundNumber })}
          </p>
          <p className="mt-6 font-serif text-[120px] leading-none">{t("tv.answersIn")}</p>
        </Centered>
      );
    case "ROUND_REVEAL":
      return <Reveal state={state} />;
    default:
      return null;
  }
}

function Lobby({ state }: { state: RoundDisplayState }) {
  const t = useT();
  if (state.paperOnly) {
    return (
      <div className="flex h-full flex-col justify-center px-28">
        <p className="text-[40px] text-stage-muted">{t("tv.tonightsTeams")}</p>
        <TeamNames teams={state.teams} />
      </div>
    );
  }
  // Client component: window is defined by the time this renders.
  const joinUrl = buildJoinUrl(window.location.origin, state.code);
  const host = `${window.location.host}/play`;
  return (
    <div className="flex h-full items-center gap-24 px-28">
      <div className="min-w-0 flex-1">
        <p className="text-[40px] text-stage-muted">{t("tv.joinAt")}</p>
        <p className="text-[64px] font-semibold">{host}</p>
        <p className="mt-10 text-[40px] text-stage-muted">{t("tv.withCode")}</p>
        <p className="font-mono text-[200px] font-bold leading-none tracking-[0.12em] text-gold">{state.code}</p>
        <TeamNames teams={state.teams} />
      </div>
      <div className="shrink-0 rounded-3xl bg-white p-8">
        <QRCode value={joinUrl} size={420} role="img" aria-label={t("common.scanToJoin")} />
      </div>
    </div>
  );
}

function TeamNames({ teams }: { teams: RoundDisplayState["teams"] }) {
  const t = useT();
  return (
    <ul className="mt-12 flex max-h-[220px] flex-wrap gap-4 overflow-hidden">
      {teams.map((team) => (
        <li key={team.name} dir={t.dirOf(team.name)} className="rounded-full bg-white/10 px-6 py-2 text-[32px]">
          {team.name}
        </li>
      ))}
    </ul>
  );
}

function questionSize(text: string) {
  if (text.length > 220) return "text-[48px]";
  if (text.length > 140) return "text-[60px]";
  if (text.length > 70) return "text-[72px]";
  return "text-[88px]";
}

function OpenRound({ state }: { state: RoundDisplayState }) {
  const t = useT();
  const total = state.totalQuestionsInRound;
  return (
    <div className="flex h-full flex-col px-24 py-16">
      <div className="flex items-center justify-between gap-8">
        <p className="text-[44px] font-semibold text-gold">
          {questionLabel(t, state.roundNumber, state.askedCount, total)}
        </p>
        <RoundCountdown countdown={state.countdown} serverNow={state.serverNow} className="text-[56px]" />
      </div>
      <Dots asked={state.askedCount} total={total} />
      {state.tvShowsAll ? (
        <ol className="mt-10 min-h-0 flex-1 space-y-6 overflow-hidden">
          {state.questions.map((q) => (
            <li key={q.id} className="flex gap-6 text-[40px] leading-tight">
              <span className="shrink-0 font-semibold text-gold">{t("common.questionShort", { question: q.index + 1 })}</span>
              <QuestionText as="span" text={q.text} className="min-w-0 text-start" />
            </li>
          ))}
        </ol>
      ) : (
        <BigQuestion code={state.code} question={state.questions[state.questions.length - 1] ?? null} />
      )}
    </div>
  );
}

function Dots({ asked, total }: { asked: number; total: number }) {
  const t = useT();
  return (
    <div className="mt-6 flex gap-4" aria-label={t("tv.asked", { asked, total })}>
      {Array.from({ length: total }, (_, i) => (
        <span
          key={i}
          className={`h-5 w-5 rounded-full ${i < asked ? "bg-gold" : "border-2 border-white/25"}`}
        />
      ))}
    </div>
  );
}

function BigQuestion({ code, question }: { code: string; question: RoundQuestionView | null }) {
  const t = useT();
  if (!question) return null;
  return (
    <div className="mt-10 flex min-h-0 flex-1 gap-12">
      <div className="flex min-w-0 flex-1 flex-col">
        <QuestionText
          text={question.text}
          as="h1"
          className={`font-serif leading-[1.1] text-start ${questionSize(question.text)}`}
        />
        {question.type === "MULTIPLE_CHOICE" && question.options.length > 0 ? (
          <ul className="mt-10 grid grid-cols-2 gap-6">
            {question.options.map((option, i) => (
              <li key={option} className="flex gap-4 rounded-2xl bg-white/10 px-8 py-5 text-[44px]">
                <span className="font-semibold text-gold">{t("common.optionLetters")[i]}</span>
                <span dir={t.dirOf(option)} className="min-w-0">
                  {option}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {question.hasMedia ? (
        <StagePicture key={question.id} src={questionMediaUrl(question.id, { code, display: true })} />
      ) : null}
    </div>
  );
}

const PICTURE_W = 760;
const PICTURE_H = 720;

/**
 * A question's picture at the largest size the picture area holds, scaled up
 * or down with its shape kept, so a small phone photo fills the area's height
 * instead of a quarter of it. CSS alone can shrink a picture to fit but not
 * grow one without stretching it or letterboxing its box, so the size comes
 * from the picture's own pixels once it loads; it stays hidden until then.
 */
function StagePicture({ src }: { src: string }) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  return (
    // eslint-disable-next-line @next/next/no-img-element -- our own API route, not a next/image-optimizable asset
    <img
      src={src}
      alt=""
      onLoad={(e) => {
        const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
        const scale = Math.min(PICTURE_W / w, PICTURE_H / h);
        setSize({ width: w * scale, height: h * scale });
      }}
      style={size ?? { visibility: "hidden" }}
      className="max-h-[720px] max-w-[760px] shrink-0 self-start rounded-3xl"
    />
  );
}

function Reveal({ state }: { state: RoundDisplayState }) {
  const t = useT();
  const total = state.totalQuestionsInRound;
  const all = state.revealedCount >= total;
  if (all) {
    return (
      <div className="flex h-full flex-col px-24 py-16">
        <p className="text-[44px] font-semibold text-gold">{t("tv.theAnswers", { round: state.roundNumber })}</p>
        <ol className="mt-10 min-h-0 flex-1 space-y-5 overflow-hidden">
          {state.questions.map((q) => (
            <li key={q.id} className="flex gap-6 text-[36px] leading-tight">
              <span className="shrink-0 font-semibold text-gold">{t("common.questionShort", { question: q.index + 1 })}</span>
              <span className="min-w-0 flex-1">
                <QuestionText as="span" text={q.text} className="block text-start text-stage-muted" />
                <span className="block font-semibold">
                  <span dir={t.dirOf(q.answer ?? "")}>{q.answer}</span>
                </span>
              </span>
            </li>
          ))}
        </ol>
      </div>
    );
  }
  const question = state.questions[state.questions.length - 1];
  if (!question) return null;
  return (
    <div className="flex h-full flex-col px-24 py-16">
      <p className="text-[44px] font-semibold text-gold">
        {questionLabel(t, state.roundNumber, question.index + 1, total)}
      </p>
      <QuestionText
        text={question.text}
        as="h1"
        className={`mt-10 font-serif leading-[1.1] text-start ${questionSize(question.text)}`}
      />
      <p className="mt-12 rounded-3xl bg-emerald-500/20 px-10 py-8 text-[72px] font-semibold text-emerald-100">
        <span dir={t.dirOf(question.answer ?? "")}>{question.answer}</span>
      </p>
    </div>
  );
}

function ScoreboardScreen({ state, rows }: { state: RoundDisplayState; rows: ScoreboardRow[] }) {
  const t = useT();
  const ended = state.status === "ENDED";
  return (
    <div className="flex h-full flex-col px-24 py-16">
      <p className="text-[56px] font-semibold text-gold">{ended ? t("common.finalScores") : t("common.scoreboard")}</p>
      {noScoresYet(state) ? (
        <p className="mt-10 font-serif text-[72px] leading-[1.1] text-stage-muted">{t("common.noScoresYet")}</p>
      ) : (
        <ol className="mt-10 grid min-h-0 flex-1 grid-flow-col grid-rows-8 gap-x-12 gap-y-4 overflow-hidden">
          {rows.map((row) => (
            <li key={row.teamId} className="flex items-center gap-6 rounded-2xl bg-white/10 px-8 text-[40px]">
              <span className="w-16 shrink-0 font-semibold tabular-nums text-gold">{rankOf(rows, row.teamId)}</span>
              <span className="min-w-0 flex-1 truncate">
                <span dir={t.dirOf(row.name)}>{row.name}</span>
              </span>
              <span className="shrink-0 font-semibold tabular-nums">{row.score}</span>
            </li>
          ))}
        </ol>
      )}
      {ended ? (
        <p className="mt-8 flex items-center justify-center gap-[0.35em] text-[32px] text-stage-muted">
          {t.rich("tv.madeWith", { brand: <Wordmark /> })}
        </p>
      ) : null}
    </div>
  );
}
