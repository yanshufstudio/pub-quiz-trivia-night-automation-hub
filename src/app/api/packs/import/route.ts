import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { createPackFromGenerated } from "@/lib/create-pack";
import { hostSessionForRequest, unauthorized } from "@/lib/auth-guard";
import { MAX_MEDIA_PER_PACK, prepareImageForStorage } from "@/lib/media";
import { PACK_FILE_FORMAT, PACK_FILE_VERSION, packFileSchema, type PackFile } from "@/lib/pack-file";
import { MAX_PACK_FILE_BYTES } from "@/lib/pack-file-limits";
import { rateLimit } from "@/lib/rate-limit";
import { apiError } from "@/lib/api-error";
import { isOffered } from "@/i18n";

/**
 * Attaches each question's embedded `image` (a v2 file only — v1 has none)
 * to the row `createPackFromGenerated` just created for it. The file is
 * whatever a host chose to upload, so this base64 blob is exactly as
 * hostile as an upload's request body and goes through the very same
 * `prepareImageForStorage` — sniff, decode, re-encode, strip metadata — as
 * `POST /api/questions/[id]/media`. An image that fails that (bad base64,
 * unsupported format, corrupt, oversized, wrong dimensions) is dropped
 * rather than failing the whole import: "degrade, don't reject", the same
 * choice `degradeInvalidMultipleChoice` makes for a bad option set — a host
 * re-importing a 40-question pack should not lose it over one bad picture.
 * The per-pack cap is enforced here exactly as on upload, so a file can't
 * hand a pack more images than the API would ever let it accumulate.
 */
async function attachImportedMedia(
  createdRounds: { questions: { id: string; index: number }[] }[],
  fileRounds: PackFile["rounds"]
) {
  let attached = 0;
  for (let r = 0; r < createdRounds.length; r++) {
    // createPackFromGenerated's own query doesn't order `questions` (only
    // `rounds`), so this doesn't lean on default row order to line a
    // question back up with its position in the file — it sorts on the
    // `index` createPackFromGenerated itself assigned from that same
    // position, which is guaranteed to match.
    const createdQuestions = [...createdRounds[r].questions].sort((a, b) => a.index - b.index);
    const fileQuestions = fileRounds[r]?.questions ?? [];
    for (let q = 0; q < createdQuestions.length; q++) {
      const image = fileQuestions[q]?.image;
      if (!image) continue;
      if (attached >= MAX_MEDIA_PER_PACK) break;

      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(Buffer.from(image.data, "base64"));
      } catch {
        continue;
      }
      if (bytes.length === 0) continue;

      const prepared = await prepareImageForStorage(bytes);
      if (!prepared.ok) continue;

      const { mime, width, height, byteSize, bytes: storedBytes } = prepared.info;
      await db.questionMedia.create({
        data: {
          questionId: createdQuestions[q].id,
          mime,
          bytes: new Uint8Array(storedBytes),
          byteSize,
          width,
          height,
        },
      });
      attached += 1;
    }
  }
}

const TOO_BIG = Symbol("too big");

/**
 * The request body as text, TOO_BIG once more than `limit` bytes have come, or
 * null if the upload broke off. Decoded as req.json() would: TextDecoder drops
 * a leading byte-order mark, which Windows editors add when saving a file.
 */
async function readBodyUpTo(req: NextRequest, limit: number): Promise<string | null | typeof TOO_BIG> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return TOO_BIG;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function POST(req: NextRequest) {
  // No AI call, so it doesn't count against the free-tier generation cap —
  // but it is a write that stores whatever bytes it is handed, so it keeps
  // the same ceiling as seed even behind an account.
  const limited = await rateLimit(req, "packs:import", { limit: 20, windowMs: 10 * 60 * 1000 });
  if (!limited.allowed) {
    return NextResponse.json(
      apiError("tooManyImports"),
      { status: 429, headers: { "Retry-After": String(limited.retryAfterSeconds) } }
    );
  }

  // Importing creates a pack, and a pack belongs to an account.
  const host = await hostSessionForRequest(req);
  if (!host) return unauthorized();

  // Before the body is read. On Vercel a request this big never arrives, which
  // is why the import button checks the file first; this is the same answer for
  // anything that reaches the route another way.
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_PACK_FILE_BYTES) {
    return NextResponse.json(apiError("packTooBigToImport"), { status: 413 });
  }

  // The declared size can be missing or wrong, so the bytes are counted too
  // as they arrive, and reading stops at the limit.
  const text = await readBodyUpTo(req, MAX_PACK_FILE_BYTES);
  if (text === TOO_BIG) {
    return NextResponse.json(apiError("packTooBigToImport"), { status: 413 });
  }
  let body: unknown = null;
  try {
    body = text === null ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  if (body === null || typeof body !== "object") {
    return NextResponse.json(apiError("notAPackFile"), { status: 400 });
  }

  const parsed = packFileSchema.safeParse(body);
  if (!parsed.success) {
    const { format, version } = body as { format?: unknown; version?: unknown };
    const error =
      format !== PACK_FILE_FORMAT
        ? `That isn't a pack file exported from this app (expected format "${PACK_FILE_FORMAT}").`
        : version !== 1 && version !== PACK_FILE_VERSION
          ? `This pack file is version ${String(version)}; this app reads versions 1 and ${PACK_FILE_VERSION}.`
          : "This pack file is missing or has invalid questions. Re-export it and try again.";
    return NextResponse.json({ error }, { status: 400 });
  }

  // The importer owns the copy — this is how a host turns a shared
  // (ownerless) pack, the demo one included, into one they can edit.
  const { title, prompt, rounds, language } = parsed.data;
  if (language !== undefined && !isOffered(language)) {
    return NextResponse.json(apiError("packLanguageUnavailable"), { status: 400 });
  }
  const pack = await createPackFromGenerated({ title, rounds, language }, prompt ?? `Imported pack: ${title}`, host.creator.id);
  // A v1 file has no `image` field on any question, so this is a no-op for
  // one — the loop finds nothing to attach and returns immediately.
  await attachImportedMedia(pack.rounds, rounds);
  return NextResponse.json({ pack }, { status: 201 });
}
