/**
 * Deletes one account, for a deletion request sent by email (/privacy,
 * "Deleting your data"). Nothing in the app deletes accounts; use this rather
 * than deleting rows by hand, which leaves the Paddle subscription charging.
 *
 *   npm run delete-account -- host@example.com            show what would happen
 *   npm run delete-account -- host@example.com --confirm  do it
 *
 * An account with a live subscription takes two --confirm runs. The first
 * cancels at Paddle and stops; the second deletes, once Paddle itself reports
 * nothing live. Any doubt or failure stops it with the account still there.
 *
 * Reads the environment of the deployment the account is on: DATABASE_URL,
 * DATABASE_AUTH_TOKEN, NEXT_PUBLIC_PADDLE_ENV, PADDLE_API_KEY (able to read
 * customers and to read and write subscriptions) and the price ids.
 */
import "dotenv/config"; // Prisma 7 no longer reads .env itself.
import type { Subscription } from "@paddle/paddle-node-sdk";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getPaddle } from "@/lib/paddle/client";
import { paddleEnv } from "@/lib/paddle/config";
import { priceOwnership } from "@/lib/paddle/prices";

type Account = Prisma.UserGetPayload<{ include: { creator: true } }>;

/**
 * Every subscription still able to charge this account, as Paddle reports it.
 *
 * Reads every live subscription rather than this customer's: the buyer can
 * change the email in the checkout, so an account's subscription can sit under
 * a customer we have never recorded. The checkout's creator id finds it.
 * Throws if one under this account's own customer cannot be placed.
 */
async function liveSubscriptions({ email, creator }: Account): Promise<Subscription[]> {
  const paddle = getPaddle();
  const boundId = creator?.paddleSubscriptionId;
  const found = new Map<string, Subscription>();
  // Fetched by id because it throws when Paddle does not know it. A list made
  // with the wrong environment's key would only come back empty.
  if (boundId) found.set(boundId, await paddle.subscriptions.get(boundId));

  const customerIds = new Set([creator?.paddleCustomerId]);
  for await (const customer of paddle.customers.list({ email: [email], status: ["active", "archived"] })) {
    customerIds.add(customer.id);
  }
  const live = paddle.subscriptions.list({ status: ["active", "trialing", "past_due", "paused"], perPage: 200 });
  for await (const sub of live) found.set(sub.id, sub);

  return [...found.values()].filter((sub) => {
    if (sub.status === "canceled") return false;
    const creatorId = (sub.customData as { creatorId?: unknown } | null)?.creatorId;
    if (sub.id === boundId || (creator && creatorId === creator.id)) return true;
    if (!customerIds.has(sub.customerId)) return false;
    // The Paddle account also sells another product (prices.ts).
    const priceIds = sub.items.map((item) => item.price?.id);
    if (priceOwnership(priceIds) === "foreign") {
      console.log(`Leaving ${sub.id} alone: ${priceIds.join(", ")} is not a TriviaFoundry price in this environment.`);
      return false;
    }
    throw new Error(`${sub.id} is ${sub.status} for this customer but not tied to this account. Check it in Paddle first.`);
  });
}

export async function deleteAccount(address: string, confirm: boolean): Promise<"preview" | "cancelled" | "deleted"> {
  // Sandbox knows nothing of a real subscription, so "nothing live" there would
  // delete a paying customer's account.
  if (paddleEnv() !== "production" && !(process.env.DATABASE_URL ?? "file:").startsWith("file:")) {
    throw new Error("NEXT_PUBLIC_PADDLE_ENV must be production to delete from a hosted database.");
  }
  const email = address.trim().toLowerCase();
  const user = await db.user.findUnique({ where: { email }, include: { creator: true } });
  if (!user) throw new Error(`No account for ${email}`);
  const { creator } = user;

  const live = await liveSubscriptions(user);
  console.log(`${email}: account ${user.id}, Paddle ${paddleEnv()}, ${live.length} live subscription(s)`);
  for (const sub of live) console.log(`  ${sub.id} ${sub.status}, next charge ${sub.nextBilledAt ?? "none"}`);
  if (creator?.proPeriodStartedAt) {
    // What /refunds decides by, and gone once the account is.
    console.log(`  ${creator.proPacksGeneratedInPeriod} Pro pack(s) since ${creator.proPeriodStartedAt.toISOString()}. Settle any refund first.`);
  }
  if (!confirm) return "preview";

  if (live.length > 0) {
    for (const { id } of live) {
      const { status } = await getPaddle().subscriptions.cancel(id, { effectiveFrom: "immediately" });
      if (status !== "canceled") throw new Error(`Paddle says ${id} is still ${status}. Nothing was deleted.`);
      console.log(`Cancelled ${id}.`);
    }
    return "cancelled";
  }

  await db.$transaction(async (tx) => {
    if (creator) {
      // Games on their own packs go with the packs; this is the rest.
      await tx.session.deleteMany({ where: { creatorId: creator.id } });
      // The claim stays, so a second trial is still refused; the id does not.
      await tx.trialClaim.updateMany({ where: { creatorId: creator.id }, data: { subscriptionId: "" } });
      // Fails if a new subscription arrived since Paddle was asked.
      await tx.creator.delete({ where: { id: creator.id, AND: { paddleSubscriptionId: creator.paddleSubscriptionId } } });
    }
    await tx.user.delete({ where: { id: user.id, creator: null } });
  }, { timeout: 30_000 });
  return "deleted";
}

async function main() {
  const [email, flag, ...rest] = process.argv.slice(2);
  if (!email?.includes("@") || (flag !== undefined && flag !== "--confirm") || rest.length > 0) {
    throw new Error("Usage: npm run delete-account -- <email> [--confirm]");
  }
  const outcome = {
    preview: "Nothing changed. Add --confirm to go ahead.",
    cancelled: "Nothing deleted yet. Run the same command again in a minute to delete the account.",
    deleted: "Account deleted.",
  };
  console.log(outcome[await deleteAccount(email, flag === "--confirm")]);
}

if (process.argv[1]?.endsWith("delete-account.ts")) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
