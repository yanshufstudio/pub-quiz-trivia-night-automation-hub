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
import type { Subscription } from "@paddle/paddle-node-sdk";
import { db } from "@/lib/db";
import { getPaddle } from "@/lib/paddle/client";
import { paddleEnv } from "@/lib/paddle/config";
import { priceOwnership } from "@/lib/paddle/prices";

type Account = { email: string; creator: { id: string; paddleCustomerId: string | null; paddleSubscriptionId: string | null } | null };

/**
 * Every subscription still able to charge this account, as Paddle reports it.
 *
 * Asked by email as well as by our own row, which only knows what a webhook
 * told it. Throws if one of them cannot be placed.
 */
async function liveSubscriptions({ email, creator }: Account): Promise<Subscription[]> {
  const paddle = getPaddle();
  const boundId = creator?.paddleSubscriptionId;
  const found = new Map<string, Subscription>();
  // Fetched by id because it throws when Paddle does not know it. A list made
  // with the wrong environment's key would only come back empty.
  if (boundId) found.set(boundId, await paddle.subscriptions.get(boundId));

  const customerIds = new Set(creator?.paddleCustomerId ? [creator.paddleCustomerId] : []);
  for await (const customer of paddle.customers.list({ email: [email], status: ["active", "archived"] })) {
    customerIds.add(customer.id);
  }
  if (customerIds.size > 0) {
    const live = paddle.subscriptions.list({
      customerId: [...customerIds],
      status: ["active", "trialing", "past_due", "paused"],
    });
    for await (const sub of live) found.set(sub.id, sub);
  }

  return [...found.values()].filter((sub) => {
    if (sub.status === "canceled") return false;
    const creatorId = (sub.customData as { creatorId?: unknown } | null)?.creatorId;
    if (sub.id === boundId || (creator && creatorId === creator.id)) return true;
    // The Paddle account also sells another product (prices.ts).
    if (priceOwnership(sub.items.map((item) => item.price?.id)) === "foreign") {
      console.log(`Leaving ${sub.id} alone: not a TriviaFoundry price.`);
      return false;
    }
    throw new Error(`${sub.id} is ${sub.status} for this customer but not tied to this account. Check it in Paddle first.`);
  });
}

export async function deleteAccount(address: string, confirm: boolean): Promise<"preview" | "cancelled" | "deleted"> {
  const email = address.trim().toLowerCase();
  const user = await db.user.findUnique({ where: { email }, include: { creator: true } });
  if (!user) throw new Error(`No account for ${email}`);
  const { creator } = user;

  const live = await liveSubscriptions(user);
  console.log(`${email}: account ${user.id}, Paddle ${paddleEnv()}, ${live.length} live subscription(s)`);
  for (const sub of live) console.log(`  ${sub.id} ${sub.status}, next charge ${sub.nextBilledAt ?? "none"}`);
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
      // Fails if a new subscription arrived since Paddle was asked.
      await tx.creator.delete({ where: { id: creator.id, AND: { paddleSubscriptionId: creator.paddleSubscriptionId } } });
    }
    await tx.user.delete({ where: { id: user.id, creator: null } });
  });
  return "deleted";
}

async function main() {
  const args = process.argv.slice(2);
  const [email] = args;
  if (!email?.includes("@") || args.length > 2 || (args.length === 2 && args[1] !== "--confirm")) {
    throw new Error("Usage: npm run delete-account -- <email> [--confirm]");
  }
  const outcome = {
    preview: "Nothing changed. Add --confirm to go ahead.",
    cancelled: "Nothing deleted yet. Run the same command again in a minute to delete the account.",
    deleted: "Account deleted.",
  };
  console.log(outcome[await deleteAccount(email, args.length === 2)]);
}

if (process.argv[1]?.endsWith("delete-account.ts")) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
