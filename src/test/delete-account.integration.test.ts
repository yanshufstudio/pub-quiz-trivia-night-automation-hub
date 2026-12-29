import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPackFromGenerated } from "@/lib/create-pack";
import { db } from "@/lib/db";
import { DEMO_PACK } from "@/lib/demo-pack";
import * as paddleClient from "@/lib/paddle/client";
import { deleteAccount } from "../../scripts/delete-account";
import { signInTestHost, type TestHost } from "./auth-fixture";

/**
 * Deleting an account must never leave its Paddle subscription charging. Every
 * failure here asserts the same thing: the account is still there.
 */

type Sub = { id: string; status: string; customerId: string; customData: { creatorId: string } | null; items: { price: { id: string } }[] };

const sub = (id: string, creatorId: string | null, status = "active", priceId = "pri_monthly_test"): Sub => ({
  id,
  status,
  customerId: "ctm_test",
  customData: creatorId ? { creatorId } : null,
  items: [{ price: { id: priceId } }],
});

/** Paddle, holding these subscriptions under one customer. */
function fakePaddle(subs: Sub[]) {
  const subscriptions = {
    get: vi.fn(async (id: string) => {
      const found = subs.find((s) => s.id === id);
      if (!found) throw new Error("subscription not found");
      return found;
    }),
    list: vi.fn(async function* (query: { status: string[] }) {
      yield* subs.filter((s) => query.status.includes(s.status));
    }),
    cancel: vi.fn(async (id: string) => {
      const found = subs.find((s) => s.id === id)!;
      found.status = "canceled";
      return found;
    }),
  };
  const customers = {
    list: vi.fn(async function* () {
      if (subs.length) yield { id: "ctm_test" };
    }),
  };
  vi.spyOn(paddleClient, "getPaddle").mockReturnValue({ subscriptions, customers } as never);
  return subscriptions;
}

async function subscribedHost(): Promise<TestHost & { subId: string }> {
  const host = await signInTestHost();
  const subId = `sub_${host.id}`;
  await db.creator.update({
    where: { id: host.id },
    data: { plan: "PRO", paddleCustomerId: "ctm_test", paddleSubscriptionId: subId, subscriptionStatus: "active" },
  });
  return { ...host, subId };
}

async function expectAccountKept(host: TestHost) {
  expect(await db.user.findUnique({ where: { id: host.userId } })).not.toBeNull();
  expect(await db.creator.findUnique({ where: { id: host.id } })).not.toBeNull();
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_PADDLE_PRICE_MONTHLY", "pri_monthly_test");
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.$disconnect();
});

describe("deleteAccount", () => {
  it("changes nothing without confirm", async () => {
    const host = await subscribedHost();
    const paddle = fakePaddle([sub(host.subId, host.id)]);
    expect(await deleteAccount(host.email, false)).toBe("preview");
    expect(paddle.cancel).not.toHaveBeenCalled();
    await expectAccountKept(host);
  });

  it("cancels immediately, and deletes only on the next run", async () => {
    const host = await subscribedHost();
    const paddle = fakePaddle([sub(host.subId, host.id)]);

    expect(await deleteAccount(host.email, true)).toBe("cancelled");
    expect(paddle.cancel).toHaveBeenCalledExactlyOnceWith(host.subId, { effectiveFrom: "immediately" });
    await expectAccountKept(host);

    expect(await deleteAccount(host.email, true)).toBe("deleted");
    expect(paddle.cancel).toHaveBeenCalledTimes(1);
    expect(await db.user.findUnique({ where: { id: host.userId } })).toBeNull();
    expect(await db.creator.findUnique({ where: { id: host.id } })).toBeNull();
  });

  it("does not take our own row's word that a subscription is cancelled", async () => {
    const host = await subscribedHost();
    await db.creator.update({ where: { id: host.id }, data: { subscriptionStatus: "canceled", plan: "FREE" } });
    fakePaddle([sub(host.subId, host.id, "active")]);
    expect(await deleteAccount(host.email, true)).toBe("cancelled");
    await expectAccountKept(host);
  });

  it("keeps the account when the cancellation fails", async () => {
    const host = await subscribedHost();
    fakePaddle([sub(host.subId, host.id)]).cancel.mockRejectedValue(new Error("paddle is down"));
    await expect(deleteAccount(host.email, true)).rejects.toThrow("paddle is down");
    await expectAccountKept(host);
  });

  it("keeps the account when Paddle answers without having cancelled", async () => {
    const host = await subscribedHost();
    const stillActive = sub(host.subId, host.id);
    fakePaddle([stillActive]).cancel.mockResolvedValue(stillActive);
    await expect(deleteAccount(host.email, true)).rejects.toThrow(/still active/);
    await expectAccountKept(host);
  });

  it("keeps the account when Paddle does not know its subscription (wrong key or environment)", async () => {
    const host = await subscribedHost();
    fakePaddle([]);
    await expect(deleteAccount(host.email, true)).rejects.toThrow("subscription not found");
    await expectAccountKept(host);
  });

  it.each(["active", "trialing", "past_due", "paused"])(
    "finds a subscription that is %s, which our database never recorded, under another email address",
    async (status) => {
      const host = await signInTestHost();
      const paddle = fakePaddle([{ ...sub("sub_unrecorded", host.id, status), customerId: "ctm_other_email" }]);
      expect(await deleteAccount(host.email, true)).toBe("cancelled");
      expect(paddle.cancel).toHaveBeenCalledWith("sub_unrecorded", { effectiveFrom: "immediately" });
      await expectAccountKept(host);
    }
  );

  it("ignores another customer's subscription", async () => {
    const host = await signInTestHost();
    const paddle = fakePaddle([{ ...sub("sub_theirs", "another-creator"), customerId: "ctm_theirs" }]);
    expect(await deleteAccount(host.email, true)).toBe("deleted");
    expect(paddle.cancel).not.toHaveBeenCalled();
  });

  it("refuses a hosted database while Paddle is the sandbox", async () => {
    const host = await signInTestHost();
    fakePaddle([]);
    vi.stubEnv("DATABASE_URL", "libsql://production.example");
    await expect(deleteAccount(host.email, true)).rejects.toThrow(/must be production/);
    await expectAccountKept(host);
  });

  it("keeps the trial claim but not the subscription id in it", async () => {
    const host = await signInTestHost();
    fakePaddle([]);
    await db.trialClaim.create({ data: { mailboxKey: host.id, creatorId: host.id, subscriptionId: "sub_trial" } });
    expect(await deleteAccount(host.email, true)).toBe("deleted");
    expect((await db.trialClaim.findUniqueOrThrow({ where: { mailboxKey: host.id } })).subscriptionId).toBe("");
  });

  it("leaves the customer's subscription to the other product alone", async () => {
    const host = await signInTestHost();
    const paddle = fakePaddle([sub("sub_other_product", null, "active", "pri_other_product")]);
    expect(await deleteAccount(host.email, true)).toBe("deleted");
    expect(paddle.cancel).not.toHaveBeenCalled();
  });

  it("stops at a subscription it cannot place, cancelling and deleting nothing", async () => {
    const host = await subscribedHost();
    const paddle = fakePaddle([sub(host.subId, host.id), sub("sub_whose", "another-creator")]);
    await expect(deleteAccount(host.email, true)).rejects.toThrow(/sub_whose/);
    expect(paddle.cancel).not.toHaveBeenCalled();
    await expectAccountKept(host);
  });

  it("stops at one of our prices under the same email address with no account named", async () => {
    const host = await signInTestHost();
    fakePaddle([sub("sub_unnamed", null)]);
    await expect(deleteAccount(host.email, true)).rejects.toThrow(/sub_unnamed/);
    await expectAccountKept(host);
  });

  it("deletes nothing if a subscription arrives after Paddle was asked", async () => {
    const host = await signInTestHost();
    fakePaddle([]);
    vi.spyOn(paddleClient.getPaddle().customers, "list").mockImplementation(async function* () {
      await db.creator.update({ where: { id: host.id }, data: { paddleSubscriptionId: `sub_late_${host.id}` } });
    } as never);
    await expect(deleteAccount(host.email, true)).rejects.toThrow();
    await expectAccountKept(host);
  });

  it("deletes the packs, games and sign-in sessions with the account, and nobody else's", async () => {
    const [host, other] = [await signInTestHost(), await signInTestHost()];
    fakePaddle([]);
    const pack = await createPackFromGenerated(DEMO_PACK, "p", host.id);
    const demo = await createPackFromGenerated({ ...DEMO_PACK, title: "Ownerless" }, "p", null);
    const kept = await createPackFromGenerated(DEMO_PACK, "p", other.id);
    for (const [packId, creatorId] of [[pack.id, host.id], [demo.id, host.id], [kept.id, other.id]]) {
      const key = crypto.randomUUID();
      await db.session.create({ data: { packId, creatorId, code: key, hostToken: key } });
    }

    // However the request spelled the address.
    expect(await deleteAccount(` ${host.email.toUpperCase()} `, true)).toBe("deleted");

    expect(await db.quizPack.findUnique({ where: { id: pack.id } })).toBeNull();
    expect(await db.session.count({ where: { packId: { in: [pack.id, demo.id] } } })).toBe(0);
    expect(await db.authSession.count({ where: { userId: host.userId } })).toBe(0);
    expect(await db.quizPack.findUnique({ where: { id: demo.id } })).not.toBeNull();
    expect(await db.session.count({ where: { packId: kept.id } })).toBe(1);
    await expectAccountKept(other);
  });

  it("refuses an address with no account", async () => {
    fakePaddle([]);
    await expect(deleteAccount("nobody@example.com", true)).rejects.toThrow(/No account/);
  });
});
