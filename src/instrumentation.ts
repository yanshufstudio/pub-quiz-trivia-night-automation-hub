import type { Instrumentation } from "next";
import { sendAlertEmail } from "@/lib/alert-email";

/** An error no route caught reaches the owner's inbox, not only the logs. */
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  // The class name only: messages (Prisma's especially) can carry tokens and
  // addresses, which stay in the access-controlled logs, not an inbox.
  const name = err instanceof Error ? err.name : typeof err;
  const digest = typeof err === "object" && err !== null && "digest" in err ? String(err.digest) : "none";
  await sendAlertEmail(
    "server error",
    `${request.method} ${request.path.split("?")[0]} failed (${context.routeType}, ${context.routePath}).\n` +
      `Error: ${name}\nDigest: ${digest}`
  );
};
