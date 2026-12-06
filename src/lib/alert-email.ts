/**
 * Emails the owner when something on the server needs a person (validate
 * review, 5 Dec: failures only reached Vercel's logs, so one could run for
 * hours unseen).
 *
 * Over the Resend account the sign-in email already uses, by plain `fetch` for
 * the same reason (src/lib/sign-in-email.ts). Off unless ALERT_EMAIL_TO is set,
 * and off in tests and local dev, which have no RESEND_API_KEY.
 *
 * At most one email per kind per 15 minutes per server instance, so a burst of
 * failures is one email, not a flooded inbox. Per instance, not shared: it
 * must keep working when Upstash is the thing that broke, and a few instances
 * means a few emails at worst.
 *
 * Never throws: it runs after a failure has already been handled, and a
 * missed alert must not turn into a second one for the visitor. A failed send
 * is logged instead.
 */

const RESEND_ENDPOINT = "https://api.resend.com/emails";
export const ALERT_EMAIL_TO_ENV = "ALERT_EMAIL_TO";
const QUIET_MS = 15 * 60 * 1000;

const lastSent = new Map<string, number>();

export async function sendAlertEmail(kind: string, detail: string, now = Date.now()): Promise<void> {
  const to = process.env[ALERT_EMAIL_TO_ENV]?.trim();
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
        text: `${detail}\n\nFurther alerts of this kind are held for 15 minutes. Details are in Vercel's runtime logs.`,
      }),
    });
    if (!res.ok) console.error(`alert-email-failed: Resend answered HTTP ${res.status} for "${kind}"`);
  } catch (error) {
    console.error(`alert-email-failed: could not reach Resend for "${kind}"`, error);
  }
}

/** Exposed for tests: the quiet period is module-level and outlives a test. */
export function __resetAlertEmails() {
  lastSent.clear();
}
