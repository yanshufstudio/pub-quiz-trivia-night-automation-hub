import { RESEND_ENDPOINT } from "@/lib/sign-in-email";

/**
 * Emails the owner about a failure that needs a person, over the Resend account
 * the sign-in email uses. Off unless ALERT_EMAIL_TO, RESEND_API_KEY and
 * EMAIL_FROM are all set. One email per kind per QUIET_MS per instance, kept in
 * memory so it still works when Upstash is what broke; a failed send does not
 * start the quiet period. Never throws: a failed send is logged, and must not
 * become a second failure for the visitor.
 */

const QUIET_MS = 15 * 60 * 1000;
// Short: the Paddle webhook and generate routes wait for it before answering.
const SEND_TIMEOUT_MS = 2000;

const lastSent = new Map<string, number>();

export async function sendAlertEmail(kind: string, detail: string, now = Date.now()): Promise<void> {
  const to = process.env.ALERT_EMAIL_TO?.trim();
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!to || !apiKey || !from) return;

  const last = lastSent.get(kind);
  if (last !== undefined && now - last < QUIET_MS) return;
  lastSent.set(kind, now);

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `TriviaFoundry alert: ${kind}`,
        text: `${detail}\n\nFurther alerts of this kind are held for ${QUIET_MS / 60_000} minutes. Details are in Vercel's runtime logs.`,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.ok) return;
    lastSent.delete(kind);
    console.error(`alert-email-failed: Resend answered HTTP ${res.status} for "${kind}"`);
  } catch (error) {
    lastSent.delete(kind);
    console.error(`alert-email-failed: could not reach Resend for "${kind}"`, error);
  }
}

/** Exposed for tests: the quiet period is module-level and outlives a test. */
export function __resetAlertEmails() {
  lastSent.clear();
}
