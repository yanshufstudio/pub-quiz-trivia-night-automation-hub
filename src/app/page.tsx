import Link from "next/link";
import { AccountNav } from "@/components/AccountNav";
import { LiveScoreboardPreview } from "@/components/LiveScoreboardPreview";
import { NAV_LINKS, SIGN_TARGET } from "@/components/SiteHeader";
import { Wordmark } from "@/components/Wordmark";
import { ArrowRightIcon } from "@/components/icons";
import type { Metadata } from "next";
import { HOME_DESCRIPTION, HOME_TITLE, pageMetadata } from "@/lib/page-metadata";
import { formatBytes, MAX_MEDIA_BYTES } from "@/lib/media-limits";

// The root layout carries the same title and description, as the default for
// pages with none of their own; this adds the homepage's og:url and canonical.
export const metadata: Metadata = pageMetadata({
  path: "/",
  title: HOME_TITLE,
  description: HOME_DESCRIPTION,
});

const steps = [
  {
    href: "/create",
    title: "Write it",
    body: `Describe the rounds and topics you want (90s pop, local history, the town's past) and the pack is written for you, in words. Add your own pictures to any question, up to ${formatBytes(MAX_MEDIA_BYTES)} each, for a picture round.`,
    cta: "Open the wizard",
  },
  {
    href: "/packs",
    title: "Edit & print",
    body: "Fix a question, swap an answer, reorder a round. Then print the presenter script and the team answer sheets.",
    cta: "View packs",
  },
  {
    href: "/play",
    title: "Run it live",
    body: "Put the host screen on the TV. Teams join from their phones with a code, answer in real time, and watch the scores climb.",
    cta: "Join a session",
  },
];

export default function Home() {
  return (
    <div className="bg-stage text-stage-fg">
      <div className="mx-auto w-full max-w-5xl px-5 pt-7">
        {/* The homepage carries its own copy of the site chrome (see
            SiteHeader) rather than rendering that component, so the sign
            can sit straight on the stage with no rule under it. */}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-4 max-md:justify-center">
          <Wordmark href="/" className={`text-[1.5rem] ${SIGN_TARGET}`} />
          {/* The account corner rides along with the links here as well —
              the two rows import both from one place so they cannot drift
              apart again the way the labels and Pricing did. */}
          {/* 48px targets, as in SiteHeader, and -my-1.5 for the same reason:
              the extra height reaches into the space around the row rather
              than moving it. The 24px between labels used to be the gap
              (gap-x-6); it is now the links' own padding (px-3 each side,
              gap-x-0), so the words sit the same distance apart and the space
              between them is pressable rather than dead.

              Below md it stacks and centres, exactly as SiteHeader does (see
              the note there). -ml-3 is the one-row case: it takes back the
              first link's left padding, which is also 12px of the room the
              row needs to fit on one line. Stacked, that offset would push
              the centred links 6px left, so max-md:ml-0 drops it. */}
          <nav className="-my-1.5 -ml-3 flex flex-wrap items-center gap-x-0 gap-y-1 text-sm font-semibold text-stage-muted max-md:ml-0 max-md:w-full max-md:justify-center">
            {NAV_LINKS.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="inline-flex min-h-12 min-w-12 items-center justify-center px-3 transition-colors hover:text-gold"
              >
                {link.label}
              </Link>
            ))}
            <AccountNav />
          </nav>
        </div>

        {/* From lg the scoreboard sits beside the headline; below that it
            follows the buttons, so the main button stays on a phone's first
            screen. */}
        <main className="grid items-center gap-x-10 gap-y-12 pt-12 pb-16 sm:pt-16 sm:pb-20 lg:grid-cols-[minmax(0,1fr)_29rem]">
          <div>
            <h1 className="max-w-2xl font-serif text-[2.6rem] leading-[1.05] text-balance sm:text-6xl">
              Tonight&apos;s quiz, <span className="text-gold">forged</span> while you pour.
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-relaxed text-stage-fg/90">
              Describe the rounds you want. TriviaFoundry writes the whole pub quiz or trivia night:
              a full pack, a presenter script and answer sheets to print. Then it runs the night
              live, while every team&apos;s phone lights up with the question.
            </p>

            <div className="mt-8 flex flex-wrap gap-3">
              <Link
                href="/create"
                className="inline-flex h-12 items-center rounded-lg bg-gold px-5 text-sm font-bold text-stage transition-transform hover:-translate-y-px"
              >
                Write my quiz
              </Link>
              <Link
                href="/play"
                className="group inline-flex h-12 items-center gap-1.5 rounded-lg border-2 border-mint/80 px-5 text-sm font-bold text-mint transition-colors hover:border-mint hover:bg-mint/10"
              >
                Join as a team
                <ArrowRightIcon className="h-3.5 w-3.5 transition-transform group-hover:translate-x-1" />
              </Link>
            </div>
          </div>

          <LiveScoreboardPreview />
        </main>
      </div>

      {/* The three steps stay on the stage — one room, not a hand-off to a
          lighter page — as one running order, the way a menu board lists the
          night. Numbered because they do happen in this order. */}
      <div className="border-t border-brass/30">
        <section aria-labelledby="how-a-night-runs" className="mx-auto w-full max-w-5xl px-5 py-16 sm:py-20">
          <h2 id="how-a-night-runs" className="max-w-2xl font-serif text-3xl tracking-tight text-balance sm:text-4xl">
            How a night runs: three steps before the room fills up
          </h2>

          <ol className="mt-8 divide-y divide-brass/40 border-y border-brass/40">
            {steps.map((step, i) => (
              <li key={step.href}>
                <Link
                  href={step.href}
                  className="group grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-4 py-7 md:grid-cols-[3.5rem_minmax(0,1fr)_11rem] md:gap-x-6 md:py-8"
                >
                  <span aria-hidden="true" className="font-serif text-4xl leading-none text-gold md:text-5xl">
                    {i + 1}
                  </span>
                  <div>
                    <h3 className="font-serif text-2xl transition-colors group-hover:text-gold">{step.title}</h3>
                    <p className="mt-2 max-w-xl leading-relaxed text-stage-fg/90">{step.body}</p>
                  </div>
                  <span className="mt-4 inline-flex items-center gap-1.5 text-sm font-bold text-mint max-md:col-start-2 md:mt-0 md:self-center md:justify-self-end">
                    {step.cta}
                    <ArrowRightIcon className="h-3.5 w-3.5 transition-transform group-hover:translate-x-1" />
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}
