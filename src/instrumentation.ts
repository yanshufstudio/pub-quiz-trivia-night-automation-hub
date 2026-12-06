import type { Instrumentation } from "next";
import { sendAlertEmail } from "@/lib/alert-email";

/** An error no route caught reaches the owner's inbox, not only the logs. */
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  const message = err instanceof Error ? err.message : String(err);
  const digest = typeof err === "object" && err !== null && "digest" in err ? String(err.digest) : "none";
  await sendAlertEmail(
    "server error",
    `${request.method} ${request.path.split("?")[0]} failed (${context.routeType}, ${context.routePath}).\n` +
      `Error: ${message}\nDigest: ${digest}`
  );
};
