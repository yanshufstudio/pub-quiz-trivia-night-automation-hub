"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Countdown } from "@/components/Countdown";
import { Scoreboard } from "@/components/Scoreboard";
import { StatusBadge } from "@/components/StatusBadge";
import { TrophyIcon } from "@/components/icons";
import { Wordmark } from "@/components/Wordmark";
import { rankOf, topScorers } from "@/lib/scoreboard-summary";
import {
  clearStoredTeam,
  readStoredTeam,
  writeStoredTeam,
  type StoredTeam,
} from "@/lib/team-session";
import { readJoinCode } from "@/lib/join-url";
import { errorText, getT, offeredLanguages, toLanguage, type Translator, type Language } from "@/i18n";
import { LanguageProvider, useT } from "@/i18n/react";
import { questionMediaUrl } from "@/lib/question-media-url";
import type { RoundTeamState, ScoreboardRow, SessionQuestion, TeamSessionState } from "@/lib/api-types";
import { RoundTeamPlay } from "./RoundTeamPlay";

/** Same-origin `<img>` at the question's own media route — never a URL held
 * anywhere but our own DB-backed bytes (see src/lib/media.ts). Renders
 * nothing when the question carries no image, which is most questions.
 *
 * The join code and this team's token ride on the URL because that route no
 * longer serves a question's image to whoever asks (see
 * src/lib/question-media-access.ts) and an `<img>` cannot send a header. The
 * token is already on the query string of every poll this page makes, so
 * nothing is exposed here that was not already. */
function QuestionImage({
  question,
  team,
}: {
  question: SessionQuestion | null | undefined;
  team: StoredTeam;
}) {
  if (!question?.hasMedia) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- our own API route, not a next/image-optimizable asset
    <img
      src={questionMediaUrl(question.id, { code: team.code, token: team.token })}
      alt=""
      className="mx-auto mt-4 max-h-64 rounded-xl border border-white/15"
    />
  );
}

export function TeamPortal() {
  const pageT = useT();
  const [stored, setStored] = useState<StoredTeam | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [answer, setAnswer] = useState("");
  const [state, setState] = useState<TeamSessionState | RoundTeamState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The id of the question the `answer` draft belongs to. When the host
  // advances, the next poll brings a different id and the draft is replaced
  // by whatever the server holds for the new question (usually nothing), so a
  // team can never submit the previous question's text by accident.
  const answerQuestionId = useRef<string | null>(null);
  // True from loading a remembered team until its first poll answers, so a
  // game that has gone (404) shows the join form without first flashing the
  // team's screen. A game that is over stays: a phone reloaded after Finish
  // shows the final scores and its place, not the join form.
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  // The token of the team this phone is in right now. A poll already on its
  // way when the team left answers for a team that is gone; its "Invalid team
  // token" used to land on the empty join form after Leave.
  const liveToken = useRef<string | null>(null);
  // A poll failed and none has answered since: a calm badge, not an error.
  const [reconnecting, setReconnecting] = useState(false);
  // Polls are numbered as they start. Coming back from a locked screen sends
  // one at once beside the 3 s tick, so two can be in flight; an older one
  // answering last must not put the game back where it was.
  // Read by the poll timer, which must not restart every time the state changes.
  const endedRef = useRef(false);
  const pollsStarted = useRef(0);
  const newestApplied = useRef(0);
  // The language of the game whose code is in the join form.
  const [codeLanguage, setCodeLanguage] = useState<Language | null>(null);
  // The game's language once a poll has said it, or its code has; the page's
  // until then.
  const t = getT(state ? toLanguage(state.language) : (codeLanguage ?? pageT.lang));
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    // A team already in the game learns it from its own poll.
    if (!hydrated || stored || code.length < 5 || offeredLanguages().length < 2) return;
    let cancelled = false;
    fetch(`/api/sessions/${code}/display`)
      .then((res) => (res.ok ? res.json() : null))
      .then((game: { language: string } | null) => {
        if (!cancelled) setCodeLanguage(game ? toLanguage(game.language) : null);
      })
      // Offline or a wrong code: pressing Join says so. This only picks the words.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [code, hydrated, stored]);

  // Back to the join form, for the game in the URL if there is one, with no
  // team name carried over from the game being left.
  const forgetTeam = useCallback(() => {
    clearStoredTeam();
    liveToken.current = null;
    setReconnecting(false);
    setStored(null);
    setState(null);
    setName("");
    setCode(readJoinCode(window.location.search));
    answerQuestionId.current = null;
    setAnswer("");
  }, []);

  useEffect(() => {
    // localStorage isn't available during SSR, so the real value can only be
    // read after mount — reading it via a lazy useState initializer instead
    // would make the client's first render diverge from the server-rendered
    // HTML (a hydration mismatch). Deferring to an effect, gated by
    // `hydrated`, keeps the first paint identical on server and client.
    let existing = readStoredTeam();
    // A code in the URL is the game this phone is trying to join. A team
    // remembered from a different game is not a place to keep: opening the
    // new game's link used to show the old game's screen, for good.
    const urlCode = readJoinCode(window.location.search);
    if (existing && urlCode && urlCode !== existing.code) {
      clearStoredTeam();
      existing = null;
    }
    liveToken.current = existing?.token ?? null;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStored(existing);
    if (existing) {
      setCode(existing.code);
      setName(existing.teamName);
      // The same game, or no code at all: keep the team only if its game is
      // still on. The first poll decides; until then nothing is shown.
      checkingRef.current = true;
      setChecking(true);
    } else {
      // Arriving via the host desk's QR code (/play?code=ABCDE): prefill the
      // session code so the team only has to pick a name.
      setCode(readJoinCode(window.location.search));
    }
    setHydrated(true);
  }, []);

  const refresh = useCallback(async (team: StoredTeam) => {
    const poll = ++pollsStarted.current;
    try {
      const res = await fetch(`/api/sessions/${team.code}?token=${encodeURIComponent(team.token)}`);
      const data = await res.json();
      if (liveToken.current !== team.token) return;
      if (poll < newestApplied.current) return;
      newestApplied.current = poll;
      setReconnecting(false);
      const firstCheck = checkingRef.current;
      checkingRef.current = false;
      setChecking(false);
      if (!res.ok) {
        if (firstCheck && res.status === 404) {
          forgetTeam();
          return;
        }
        if (res.status === 401) forgetTeam();
        setError(errorText(tRef.current, data, "common.couldNotLoadSession"));
        return;
      }
      setError(null);
      setState(data);
      endedRef.current = data.status === "ENDED";
      const questionId: string | null = data.question?.id ?? null;
      if (questionId !== answerQuestionId.current) {
        answerQuestionId.current = questionId;
        setAnswer(data.myAnswer?.text ?? "");
      } else if (data.myAnswer?.text && data.status !== "QUESTION_ACTIVE") {
        setAnswer(data.myAnswer.text);
      }
    } catch {
      if (liveToken.current !== team.token) return;
      if (poll < newestApplied.current) return;
      newestApplied.current = poll;
      checkingRef.current = false;
      setChecking(false);
      // The next good poll clears it; what the phone was showing stays.
      setReconnecting(true);
    }
  }, [forgetTeam]);

  useEffect(() => {
    if (!stored) return;
    endedRef.current = false;
    // Standard fetch-on-mount-and-interval polling: refresh() sets state
    // asynchronously after its own await, not synchronously in this body.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh(stored);
    // No ticks for a game that has ended or a tab nobody is looking at: a phone
    // left open in a pocket used to reload the finished game every 3 s for good.
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible" || endedRef.current) return;
      void refresh(stored);
    }, 3000);
    // Back from a locked screen or a dropped network: ask now, not at the next tick.
    const pollNow = () => void refresh(stored);
    const onVisible = () => {
      if (document.visibilityState === "visible") pollNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", pollNow);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", pollNow);
    };
  }, [stored, refresh]);

  async function join(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const sessionCode = code.trim().toUpperCase();
      const res = await fetch(`/api/sessions/${sessionCode}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errorText(t, data, "team.couldNotJoin"));
      const team: StoredTeam = {
        code: sessionCode,
        token: data.token,
        teamId: data.teamId,
        teamName: data.teamName,
      };
      writeStoredTeam(team);
      liveToken.current = team.token;
      setStored(team);
      answerQuestionId.current = null;
      setAnswer("");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("team.couldNotJoin"));
    } finally {
      setBusy(false);
    }
  }

  async function submitAnswer(event: React.FormEvent) {
    event.preventDefault();
    if (!stored) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${stored.code}/answers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: stored.token, text: answer.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errorText(t, data, "team.couldNotSubmit"));
      await refresh(stored);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("team.couldNotSubmit"));
    } finally {
      setBusy(false);
    }
  }

  function leave() {
    // Best-effort: the server removes the team only if it has not answered
    // yet (see /api/sessions/[code]/leave), so the name is free to rejoin.
    // The phone forgets the team either way; the response is not awaited.
    if (stored) {
      void fetch(`/api/sessions/${stored.code}/leave`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: stored.token }),
        keepalive: true,
      }).catch(() => {});
    }
    backToJoinForm();
  }

  function backToJoinForm() {
    forgetTeam();
    // Not the code just left, even when it is the one in the URL.
    if (stored && readJoinCode(window.location.search) === stored.code) setCode("");
  }

  if (!hydrated || checking) {
    return <div className="min-h-dvh bg-stage" />;
  }

  if (!stored) {
    return (
      <LanguageProvider lang={t.lang} document>
      <div className="flex min-h-dvh flex-col bg-stage px-5 py-8 text-stage-fg">
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center">
          {/* The one place the brand appears on a team's phone: the join
              screen, before the night starts. Never during a question. */}
          <Wordmark className="mb-8 text-[1.35rem]" />
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-mint">{t("team.portal")}</p>
          <h1 className="mt-3 font-serif text-3xl font-semibold tracking-tight">{t("team.joinTitle")}</h1>
          <p className="mt-2 text-stage-muted">{t("team.joinHelp")}</p>

          <form onSubmit={join} className="mt-8 space-y-5">
            <label className="block">
              <span className="text-sm font-medium">{t("team.sessionCode")}</span>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z2-9]/g, "").slice(0, 5))}
                inputMode="text"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                placeholder="AB3K7"
                dir="ltr"
                className="mt-2 h-14 w-full rounded-xl border border-white/15 bg-white px-4 font-mono text-2xl tracking-[0.28em] text-stage outline-none focus:ring-2 focus:ring-gold"
                required
              />
            </label>
            <label className="block">
              <span className="text-sm font-medium">{t("team.teamName")}</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={40}
                placeholder={t("team.namePlaceholder")}
                dir={t.dirOf(name)}
                className="mt-2 h-14 w-full rounded-xl border border-white/15 bg-white px-4 text-lg text-stage outline-none focus:ring-2 focus:ring-gold"
                required
              />
            </label>
            {error ? <p className="rounded-lg bg-red-500/15 px-3 py-2 text-sm text-red-200">{error}</p> : null}
            <button
              type="submit"
              disabled={busy || code.length < 5 || name.trim().length === 0}
              className="h-14 w-full rounded-xl bg-gold text-lg font-semibold text-stage disabled:opacity-40"
            >
              {busy ? t("team.joining") : t("team.join")}
            </button>
          </form>
        </div>
      </div>
      </LanguageProvider>
    );
  }

  return (
    <LanguageProvider lang={t.lang} document>
    <div className="flex min-h-dvh flex-col bg-stage px-5 py-6 text-stage-fg">
      <header className="mx-auto flex w-full max-w-md items-start justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-[0.18em] text-gold">
            <span dir={t.dirOf(stored.teamName)}>{stored.teamName}</span>
          </p>
          <p className="mt-1 font-mono text-lg tracking-[0.16em]">{stored.code}</p>
        </div>
        <div className="flex flex-col items-end gap-2">
          {state ? <StatusBadge status={state.status} dark /> : null}
          <button type="button" onClick={leave} className="min-h-11 px-2 text-sm text-stage-muted underline-offset-2">
            {t("team.leave")}
          </button>
        </div>
      </header>

      <main className="mx-auto mt-6 flex w-full max-w-md flex-1 flex-col">
        {reconnecting ? (
          <p
            role="status"
            className="fixed left-1/2 top-3 z-20 -translate-x-1/2 rounded-full bg-black/50 px-3 py-1 text-sm font-semibold text-stage-fg"
          >
            {t("common.reconnecting")}
          </p>
        ) : null}
        {error ? <p className="mb-4 rounded-lg bg-red-500/15 px-3 py-2 text-sm text-red-200">{error}</p> : null}

        {/* Every game started since round mode shipped (RM8); the panels
            below are the one-question-at-a-time flow, kept for games that
            were already running. */}
        {state?.mode === "ROUND" ? (
          <RoundTeamPlay state={state} team={stored} onChanged={() => refresh(stored)} />
        ) : null}

        {state?.mode === "ROUND" ? null : !state || state.status === "LOBBY" ? (
          <LobbyPanel t={t} teamName={stored.teamName} state={state} />
        ) : null}

        {state?.status === "QUESTION_ACTIVE" ? (
          <form onSubmit={submitAnswer} className="flex flex-1 flex-col">
            <div className="flex items-start justify-between gap-3">
              <RoundKicker t={t} state={state} />
              <Countdown timer={state.timer} dark />
            </div>
            <h2 className="mt-3 font-serif text-2xl font-semibold leading-snug">{state.question?.text}</h2>
            <QuestionImage question={state.question} team={stored} />
            {state.question?.type === "MULTIPLE_CHOICE" ? (
              <div className="mt-6 flex-1 space-y-3">
                <span className="text-sm font-medium">{t("team.yourAnswer")}</span>
                <div className="grid gap-3">
                  {state.question.options.map((option) => (
                    <button
                      key={option}
                      type="button"
                      onClick={() => setAnswer(option)}
                      className={`h-14 rounded-xl border px-4 text-start text-lg font-medium ${
                        answer === option
                          ? "border-gold bg-gold text-stage"
                          : "border-white/15 bg-white text-stage"
                      }`}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <label className="mt-6 block flex-1">
                <span className="text-sm font-medium">{t("team.yourAnswer")}</span>
                <textarea
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  rows={4}
                  maxLength={500}
                  className="mt-2 min-h-32 w-full rounded-xl border border-white/15 bg-white px-4 py-3 text-lg text-stage outline-none focus:ring-2 focus:ring-gold"
                  required
                />
              </label>
            )}
            <button
              type="submit"
              disabled={busy || answer.trim().length === 0}
              className="mt-4 h-14 w-full rounded-xl bg-gold text-lg font-semibold text-stage disabled:opacity-40"
            >
              {busy ? t("team.sending") : state.myAnswer ? t("team.updateAnswer") : t("team.submitAnswer")}
            </button>
            {state.myAnswer ? (
              <p className="mt-3 text-center text-sm text-stage-muted">
                {t("team.answerIn", { answer: state.myAnswer.text })}
              </p>
            ) : null}
          </form>
        ) : null}

        {state?.status === "REVEAL" ? <RevealPanel t={t} state={state} team={stored} /> : null}
        {/* The same ending in both modes: the champions treatment, the
            place, the final scores. */}
        {state?.status === "ENDED" && state.scoreboard ? (
          <EndedPanel
            t={t}
            scoreboard={state.scoreboard}
            teamName={state.teamName}
            teamId={stored.teamId}
            onJoinAnother={backToJoinForm}
          />
        ) : null}
      </main>
    </div>
    </LanguageProvider>
  );
}

function RoundKicker({ t, state }: { t: Translator; state: TeamSessionState }) {
  return (
    <p className="text-xs font-semibold uppercase tracking-[0.16em] text-gold">
      {[
        t("common.roundN", { round: state.roundNumber }),
        state.round?.title,
        t("common.questionShort", { question: state.questionNumber }),
        state.question ? t("common.pts", { count: state.question.points }) : null,
      ]
        .filter((part) => part != null)
        .join(t("common.partsSeparator"))}
    </p>
  );
}

function LobbyPanel({ t, teamName, state }: { t: Translator; teamName: string; state: TeamSessionState | null }) {
  return (
    <div className="flex flex-1 flex-col">
      <h2 className="font-serif text-3xl font-semibold">{t("team.youreIn", { team: teamName })}</h2>
      <p className="mt-3 text-lg text-stage-muted">{t("team.sitTight")}</p>
      <section className="mt-8 rounded-2xl bg-white/5 p-4">
        <h3 className="mb-3 font-semibold">{t("common.scoreboard")}</h3>
        <Scoreboard rows={state?.scoreboard ?? []} highlightName={teamName} dark />
      </section>
    </div>
  );
}

function RevealPanel({ t, state, team }: { t: Translator; state: TeamSessionState; team: StoredTeam }) {
  const correct = state.myAnswer?.isCorrect;
  return (
    <div className="flex flex-1 flex-col">
      <RoundKicker t={t} state={state} />
      <h2 className="mt-3 font-serif text-2xl font-semibold leading-snug">{state.question?.text}</h2>
      <QuestionImage question={state.question} team={team} />
      <div
        className={`mt-6 rounded-2xl px-4 py-5 ${
          correct ? "bg-emerald-500/15 text-emerald-100" : "bg-red-500/15 text-red-100"
        }`}
      >
        <p className="text-sm font-semibold uppercase tracking-wide">
          {state.myAnswer
            ? correct
              ? t("team.correctPoints", { points: state.myAnswer.pointsAwarded ?? 0 })
              : t("team.notThisTime")
            : t("team.noAnswerSubmitted")}
        </p>
        {state.myAnswer ? <p className="mt-2 text-lg">{t("team.youSaid", { answer: state.myAnswer.text })}</p> : null}
        {state.question?.answer ? (
          <p className="mt-2 text-lg font-semibold">{t("team.answer", { answer: state.question.answer })}</p>
        ) : null}
      </div>
      <section className="mt-8 rounded-2xl bg-white/5 p-4">
        <h3 className="mb-3 font-semibold">{t("common.scoreboard")}</h3>
        <Scoreboard rows={state.scoreboard} highlightName={state.teamName} dark />
      </section>
    </div>
  );
}

function EndedPanel({
  t,
  scoreboard,
  teamName,
  teamId,
  onJoinAnother,
}: {
  t: Translator;
  scoreboard: ScoreboardRow[];
  teamName: string;
  teamId: string;
  onJoinAnother: () => void;
}) {
  const state = { scoreboard, teamName };
  // By id; by name only for a team remembered without one (readStoredTeam does not require it).
  const mine = state.scoreboard.find((row) => (teamId ? row.teamId === teamId : row.name === state.teamName));
  const place = mine ? rankOf(state.scoreboard, mine.teamId) : null;
  const { winners } = topScorers(state.scoreboard);
  const isWinner = mine != null && winners.some((row) => row.teamId === mine.teamId);
  return (
    <div className="flex flex-1 flex-col motion-safe:animate-reveal">
      {isWinner ? (
        <>
          <TrophyIcon className="h-9 w-9 text-gold" />
          <p className="mt-4 text-xs font-semibold uppercase tracking-[0.2em] text-gold">
            {winners.length > 1 ? t("team.tiedWin") : t("team.won")}
          </p>
          <h2 className="mt-2 font-serif text-3xl font-semibold">{t("team.champions", { team: state.teamName })}</h2>
        </>
      ) : (
        <h2 className="font-serif text-3xl font-semibold">{t("team.quizOver")}</h2>
      )}
      <p className="mt-3 text-lg text-stage-muted">
        {[
          isWinner ? t("team.quizOver") : null,
          place && mine
            ? t("team.finished", {
                team: state.teamName,
                place: t.ordinal(place),
                points: t("common.points", { count: mine.score }),
              })
            : t("team.thanks"),
        ]
          .filter(Boolean)
          .join(t("common.sentenceSeparator"))}
      </p>
      <section className="mt-8 rounded-2xl bg-white/5 p-4">
        <h3 className="mb-3 font-semibold">{t("common.finalScores")}</h3>
        <Scoreboard rows={state.scoreboard} highlightName={state.teamName} dark />
      </section>
      <button
        type="button"
        onClick={onJoinAnother}
        className="mt-6 h-12 min-h-12 rounded-xl border border-white/20 px-4 text-base font-semibold"
      >
        {t("team.joinAnother")}
      </button>
    </div>
  );
}
