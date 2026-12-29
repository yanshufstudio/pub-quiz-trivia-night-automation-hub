import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { refuseIfLiveGame } from "@/lib/live-game-guard";
import { isAdminTokenConfigured, isAuthorizedAdmin } from "@/lib/admin-auth";
import { hostSessionForRequest, unauthorized } from "@/lib/auth-guard";
import { canEditPack, canReadPack, packNotFound, packOwnership, requirePackOwner } from "@/lib/pack-access";
import { apiError } from "@/lib/api-error";
import { isOffered } from "@/i18n";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // A pack read is every question and every answer, so it needs an account
  // and it needs to be *your* account. This route was open until now — no
  // session, no ownership, just the id — on the theory that a cuid is
  // unlisted. Nothing in the client has ever called it (the editor is
  // server-rendered and a team's phone reads /api/sessions/[code]), so the
  // only thing that hole was serving was whoever found an id.
  const host = await hostSessionForRequest(req);
  if (!host) return unauthorized();

  const { id } = await params;
  const pack = await db.quizPack.findUnique({
    where: { id },
    include: {
      rounds: {
        orderBy: { index: "asc" },
        include: {
          questions: { orderBy: { index: "asc" }, include: { media: { select: { id: true } } } },
        },
      },
    },
  });
  // Someone else's pack answers exactly as a missing one does, so an id
  // cannot be probed for existence.
  if (!pack || !canReadPack(pack, host.creator.id)) return packNotFound();
  // An attached image is reported as a flag; the bytes are served separately
  // by /api/questions/[id]/media so that a pack read stays a small JSON
  // payload however many images the pack carries. The rest of the row is
  // passed through unchanged — `options` and `acceptableAnswers` stay in
  // their stored JSON-string form here, as they always have.
  return NextResponse.json({
    pack: {
      ...pack,
      rounds: pack.rounds.map((round) => ({
        ...round,
        questions: round.questions.map(({ media, ...question }) => ({ ...question, hasMedia: media !== null })),
      })),
    },
  });
}

/** The pack's language (H1), the one thing about a pack itself that can change.
 * A game under way keeps the language it started in, so none is refused. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const host = await hostSessionForRequest(req);
  if (!host) return unauthorized();
  const { id } = await params;
  if (!(await packOwnership({ packId: id }))) return packNotFound();
  const forbidden = await requirePackOwner(host.creator.id, { packId: id });
  if (forbidden) return forbidden;

  const body: { language?: unknown } | null = await req.json().catch(() => null);
  const language = body?.language;
  if (!isOffered(language)) {
    return NextResponse.json(apiError("packLanguageUnavailable"), { status: 400 });
  }
  // Deleted in another tab since the check above.
  const { count } = await db.quizPack.updateMany({ where: { id }, data: { language } });
  if (count === 0) return packNotFound();
  return NextResponse.json({ language });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // The operator's admin token deletes anything; otherwise only the pack's
  // own creator may delete it. Both fail with the same 401 so a probe can't
  // tell an unowned id from a wrong token.
  //
  // isAuthorizedAdmin fails closed when ADMIN_TOKEN is unset (see its
  // comment), so there is no configuration of this deployment in which the
  // ownership check below is skipped. isAdminTokenConfigured() is kept in
  // front of it to state that intent at the call site rather than leaving it
  // to be re-derived from the helper.
  const adminOverride = isAdminTokenConfigured() && isAuthorizedAdmin(req);
  if (!adminOverride) {
    const [ownership, host] = await Promise.all([packOwnership({ packId: id }), hostSessionForRequest(req)]);
    // Still one indistinguishable 401 for "no session", "not your pack" and
    // "wrong admin token" — a probe must not be able to tell an id it does
    // not own from one that does not exist.
    if (!host || !ownership || !canEditPack(ownership, host.creator.id)) {
      return NextResponse.json(apiError("badAdminToken"), { status: 401 });
    }
  }
  // Deleting the pack cascades its sessions, teams and answers away with it.
  // Mid-game that destroys the running quiz, so it waits for the game to end —
  // and that applies to the admin override as well: this is a data-integrity
  // rule, not a permission (H6).
  const live = await refuseIfLiveGame(id);
  if (live) return live;

  await db.quizPack.delete({ where: { id } }).catch(() => null);
  return NextResponse.json({ ok: true });
}
