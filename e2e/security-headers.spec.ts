import { test, expect } from "@playwright/test";

/**
 * The security headers, asserted on real responses (L17).
 *
 * Checked against the served response rather than against next.config.ts,
 * because a header in a config that never reaches the browser is worth nothing —
 * and `headers()` in this Next version applies to paths matched before the
 * filesystem, which is a rule easy to get subtly wrong.
 */

const EXPECTED: Record<string, string> = {
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy":
    'camera=("https://buy.paddle.com" "https://sandbox-buy.paddle.com"), microphone=(), geolocation=()',
  "x-content-type-options": "nosniff",
};
const PAGE_CSP = "base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

// A static page, a dynamic page, an API route, and the two surfaces that carry
// something worth not leaking.
const PATHS = ["/", "/pricing", "/sign-in", "/play", "/api/creator/status"] as const;

for (const path of PATHS) {
  test(`${path} carries the security headers`, async ({ request }) => {
    const res = await request.get(path, { failOnStatusCode: false });
    const headers = res.headers();
    for (const [key, value] of Object.entries(EXPECTED)) {
      expect(headers[key], `${path} -> ${key}`).toBe(value);
    }
    // Pages only: an API route sets its own policy where it needs one.
    expect(headers["content-security-policy"]).toBe(path.startsWith("/api/") ? undefined : PAGE_CSP);
  });
}

test("the headers do not stop Google sign-in or Paddle checkout being offered", async ({
  page,
}) => {
  // Google sign-in is a full-page redirect, not a frame, and Paddle's overlay is
  // Paddle's iframe inside our page — neither is governed by our own
  // X-Frame-Options. What can be checked here is that the pages still render the
  // controls, i.e. nothing was broken by adding the headers.
  await page.goto("/sign-in");
  await expect(page.getByLabel("Email address")).toBeVisible();

  await page.goto("/pricing");
  await expect(page.getByRole("heading", { name: /Pro/ }).first()).toBeVisible();
});

test("the camera allowlist names Paddle's checkout origins and nothing else", async ({ request }) => {
  // camera=() would have blocked card scanning inside Paddle's overlay — our
  // header breaking a payment feature, on the page where a failure costs money.
  // What must not happen while fixing that is widening the policy further than
  // the checkout.
  const policy = (await request.get("/pricing")).headers()["permissions-policy"];

  expect(policy).toContain('camera=("https://buy.paddle.com" "https://sandbox-buy.paddle.com")');

  // Exact origins, because a wildcard is a Chrome extension to the grammar
  // rather than part of it, and an item a browser cannot parse can take the
  // directive with it.
  expect(policy).not.toContain("*.paddle.com");
  // Not `self`: our own pages never ask for the camera.
  expect(policy).not.toMatch(/camera=\([^)]*\bself\b/);
  // And the two nobody needs are still closed.
  expect(policy).toContain("microphone=()");
  expect(policy).toContain("geolocation=()");
});

test("the report-only policy covers the public pages and the listed Paddle origins, and reports any other", async ({ page }) => {
  const violations: string[] = [];
  await page.exposeFunction("recordViolation", (v: string) => violations.push(v));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) =>
      (window as unknown as { recordViolation(v: string): void }).recordViolation(
        `${e.disposition} ${e.effectiveDirective} ${e.blockedURI}`
      )
    );
  });
  // Nothing here reaches Paddle, ProfitWell or Vercel.
  await page.route(/^https:/, (route) => route.fulfill({ status: 200, body: "" }));

  for (const path of ["/", "/sign-in", "/play", "/quizzes/chanukah", "/pricing"]) {
    await page.goto(path, { waitUntil: "networkidle" });
  }

  // What Paddle.js adds to the page when a checkout opens.
  const load = (tag: "script" | "link" | "iframe", url: string) =>
    page.evaluate(
      ([tag, url]) =>
        new Promise((done) => {
          const el = document.createElement(tag);
          Object.assign(el, { rel: "stylesheet", href: url, src: url, onload: done, onerror: done });
          document.body.append(el);
        }),
      [tag, url]
    );
  await load("script", "https://cdn.paddle.com/paddle/v2/paddle.js");
  await load("script", "https://public.profitwell.com/js/profitwell.js");
  for (const env of ["", "sandbox-"]) {
    await load("link", `https://${env}cdn.paddle.com/paddle/v2/assets/css/paddle.css`);
    await load("iframe", `https://${env}buy.paddle.com/paddlejs/v2`);
  }
  await page.evaluate(() => fetch("https://www2.profitwell.com/", { method: "POST", mode: "no-cors" }));
  expect(violations).toEqual([]);

  // The control: an origin nobody listed is reported.
  await load("script", "https://unlisted.example/x.js");
  await expect.poll(() => violations).toEqual(["report script-src-elem https://unlisted.example/x.js"]);
});
