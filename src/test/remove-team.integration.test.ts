import { afterAll, describe, expect, it, vi } from "vitest";

import type { Prisma } from "@prisma/client";

import { DELETE as removeTeam } from "@/app/api/sessions/[code]/teams/route";
import { db } from "@/lib/db";
import { signInTestHost } from "./auth-fixture";
import { roundGame } from "./round-fixture";

const host = await signInTestHost();
const game = roundGame(host);
const params = (code: string) => ({ params: Promise.resolve({ code }) });

afterAll(async () => {
  await db.$disconnect();
});

function remove(code: string, body: object, withCookie = true) {
  return removeTeam(game.request(`/api/sessions/${code}/teams`, "DELETE", body, withCookie), params(code));
}

async function teamId(token: string) {
  return (await db.team.findUniqueOrThrow({ where: { token } })).id;
}

describe("host removes a team (M2)", () => {
  it("removes a team that has answered, with its answers, and frees its name", async () => {
    const { code, hostToken } = await game.create();
    const prank = await game.join(code, "Rude Name");
    const real = await game.join(code, "Real Team");
    await game.advance(code, hostToken, "start");
    await game.advance(code, hostToken, "ask_next");
    expect((await game.answer(code, prank, 0, "Canberra")).status).toBe(201);
    const id = await teamId(prank);

    const res = await remove(code, { hostToken, teamId: id });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });

    expect(await db.answer.count({ where: { teamId: id } })).toBe(0);
    expect((await game.teamView(code, prank)).status).toBe(401);
    expect((await game.teamView(code, real)).status).toBe(200);
    const hostView = await (await game.hostView(code, hostToken)).json();
    expect(hostView.teams.map((t: { name: string }) => t.name)).toEqual(["Real Team"]);
    expect(await game.join(code, "Rude Name")).toEqual(expect.any(String));
  });

  it("needs the host key and a signed-in host", async () => {
    const { code, hostToken } = await game.create();
    const id = await teamId(await game.join(code, "Stays"));
    expect((await remove(code, { hostToken: "wrong", teamId: id })).status).toBe(401);
    expect((await remove(code, { hostToken, teamId: id }, false)).status).toBe(401);
    expect(await db.team.count({ where: { id } })).toBe(1);
  });

  it("cannot remove another game's team", async () => {
    const mine = await game.create();
    const other = await game.create();
    const id = await teamId(await game.join(other.code, "Elsewhere"));
    expect((await remove(mine.code, { hostToken: mine.hostToken, teamId: id })).status).toBe(404);
    expect(await db.team.count({ where: { id } })).toBe(1);
  });

  it("is refused once the game has ended", async () => {
    const { code, hostToken } = await game.create();
    const id = await teamId(await game.join(code, "Final"));
    await game.advance(code, hostToken, "end");
    expect((await remove(code, { hostToken, teamId: id })).status).toBe(409);
    expect(await db.team.count({ where: { id } })).toBe(1);
  });

  it("a team removed while close round rescores does not make the close fail (L1)", async () => {
    const { code, hostToken } = await game.create();
    const prank = await game.join(code, "Gone Mid Close");
    const real = await game.join(code, "Still Here");
    await game.advance(code, hostToken, "start");
    await game.advance(code, hostToken, "ask_next");
    await game.answer(code, prank, 0, "Canberra");
    await game.answer(code, real, 0, "Canberra");
    await game.advance(code, hostToken, "ask_next");
    // Stale marks, so the rescore has a row of each team's to rewrite.
    const session = await db.session.findUniqueOrThrow({ where: { code } });
    await db.answer.updateMany({ where: { sessionId: session.id }, data: { isCorrect: false, pointsAwarded: 0 } });
    const prankId = await teamId(prank);

    // The removal lands between the rescore's read of the answers and its writes.
    const realTransaction = db.$transaction.bind(db);
    const spy = vi.spyOn(db, "$transaction").mockImplementationOnce(((fn: (tx: Prisma.TransactionClient) => unknown) =>
      realTransaction(async (tx) => {
        let removed = false;
        const answer = new Proxy(tx.answer, {
          get(target, prop, receiver) {
            if (prop !== "findMany") return Reflect.get(target, prop, receiver);
            return async (args: Prisma.AnswerFindManyArgs) => {
              const rows = await target.findMany(args);
              if (!removed) {
                removed = true;
                await tx.team.deleteMany({ where: { id: prankId } });
              }
              return rows;
            };
          },
        });
        return fn(new Proxy(tx, { get: (t, p, r) => (p === "answer" ? answer : Reflect.get(t, p, r)) }));
      })) as typeof db.$transaction);

    const res = await game.advance(code, hostToken, "close_round");
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect((await res.json()).session).toMatchObject({ status: "ROUND_MARKING" });
    expect(await db.team.count({ where: { id: prankId } })).toBe(0);
    const kept = await db.answer.findFirstOrThrow({ where: { teamId: await teamId(real) } });
    expect(kept).toMatchObject({ isCorrect: true, pointsAwarded: 1 });
  });
});
