import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { GET as exportPack } from "@/app/api/packs/[id]/export/route";
import { PATCH as patchPack } from "@/app/api/packs/[id]/route";
import { POST as importPack } from "@/app/api/packs/import/route";
import { createPackFromGenerated } from "@/lib/create-pack";
import { db } from "@/lib/db";
import { testOwner } from "./owner-fixture";

/** H1: a pack knows its language. It is read from the text, carried by the
 * pack file and changed in the editor, and an unreleased language can come in
 * by none of those ways. */

const owner = await testOwner();
const stranger = await testOwner();

const pack = (question: string, answer: string) => ({
  title: `${answer} ${Math.random().toString(36).slice(2, 6)}`,
  rounds: [{ title: answer, category: answer, questions: [{ text: question, answer, points: 1, type: "TEXT" as const }] }],
});
const hebrew = () => pack("מהי בירת צרפת, שבה עומד מגדל אייפל המפורסם?", "פריז");
const english = () => pack("What is the capital of France?", "Paris");

const request = (path: string, method: string, body?: unknown, cookieHeader = owner.cookieHeader) =>
  new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...cookieHeader },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const languageOf = async (id: string) => (await db.quizPack.findUniqueOrThrow({ where: { id } })).language;
const setLanguage = (id: string, language: unknown, cookieHeader = owner.cookieHeader) =>
  patchPack(request(`/api/packs/${id}`, "PATCH", { language }, cookieHeader), at(id));
const fileOf = async (id: string) => (await exportPack(request(`/api/packs/${id}/export`, "GET"), at(id))).json();
const importFile = (file: unknown) => importPack(request("/api/packs/import", "POST", file));

afterEach(() => vi.unstubAllEnvs());
afterAll(() => db.$disconnect());

describe("while Hebrew is on offer", () => {
  beforeEach(() => vi.stubEnv("NEXT_PUBLIC_PREVIEW_LANGUAGES", "on"));

  it("reads a new pack's language from its text", async () => {
    expect((await createPackFromGenerated(hebrew(), "brief", owner.id)).language).toBe("he");
    expect((await createPackFromGenerated(english(), "brief", owner.id)).language).toBe("en");
  });

  it("carries the host's choice through export and import, over what the text says", async () => {
    const { id } = await createPackFromGenerated(hebrew(), "brief", owner.id);
    expect((await setLanguage(id, "en")).status).toBe(200);
    const file = await fileOf(id);
    expect(file.language).toBe("en");
    const res = await importFile(file);
    expect(res.status).toBe(201);
    expect(await languageOf((await res.json()).pack.id)).toBe("en");
  });

  it("reads the language of a file exported before files carried one", async () => {
    const { id } = await createPackFromGenerated(hebrew(), "brief", owner.id);
    const { language, ...older } = await fileOf(id);
    expect(language).toBe("he");
    expect(await languageOf((await (await importFile(older)).json()).pack.id)).toBe("he");
  });

  it("changes the language for the pack's owner only", async () => {
    const { id } = await createPackFromGenerated(english(), "brief", owner.id);
    expect((await setLanguage(id, "he", stranger.cookieHeader)).status).toBe(403);
    expect((await setLanguage(id, "he", { Cookie: "" } as typeof owner.cookieHeader)).status).toBe(401);
    expect((await setLanguage("missing", "he")).status).toBe(404);
    expect(await languageOf(id)).toBe("en");
    expect((await setLanguage(id, "he")).status).toBe(200);
    expect(await languageOf(id)).toBe("he");
  });
});

describe("before Hebrew is released", () => {
  it("leaves a Hebrew pack on English screens, as today", async () => {
    expect((await createPackFromGenerated(hebrew(), "brief", owner.id)).language).toBe("en");
  });

  it("refuses to set it", async () => {
    const { id } = await createPackFromGenerated(english(), "brief", owner.id);
    for (const language of ["he", "xx", 7, undefined]) {
      const res = await setLanguage(id, language);
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("packLanguageUnavailable");
    }
    expect(await languageOf(id)).toBe("en");
  });

  it("refuses a file in it, rather than importing it as English", async () => {
    const { id } = await createPackFromGenerated(english(), "brief", owner.id);
    const res = await importFile({ ...(await fileOf(id)), language: "he" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("packLanguageUnavailable");
  });
});
