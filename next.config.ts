import type { NextConfig } from "next";

// /pricing's Subscribe buttons need these at build time: Next inlines
// NEXT_PUBLIC_* values into the client bundle, so a production build without
// them would ship buttons that cannot open a checkout. A Vercel variable typed
// as the legacy "Secret" also resolves empty at build time, with the same
// result. So a production build that lacks any of them fails, loudly, instead.
//
// Only production builds are checked. Preview, CI and local builds without
// Paddle values still work, and /pricing says checkout is not switched on
// rather than showing a button (src/app/pricing/ProCheckout.tsx).
const REQUIRED_PUBLIC_PADDLE = [
  "NEXT_PUBLIC_PADDLE_ENV",
  "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN",
  "NEXT_PUBLIC_PADDLE_PRICE_MONTHLY",
  "NEXT_PUBLIC_PADDLE_PRICE_ANNUAL",
] as const;

// PRC9: the trial prices are server-only, so a missing one would not break the
// bundle — it would 503 every new account's checkout at runtime. Same guard.
const REQUIRED_SERVER_PADDLE = ["PADDLE_PRICE_MONTHLY_TRIAL", "PADDLE_PRICE_ANNUAL_TRIAL"] as const;

if (process.env.VERCEL_ENV === "production") {
  for (const name of [...REQUIRED_PUBLIC_PADDLE, ...REQUIRED_SERVER_PADDLE]) {
    if (!process.env[name]) {
      throw new Error(`Build aborted: ${name} is empty. Set it as a Vercel Config variable and redeploy.`);
    }
  }
}

const isDev = process.env.NODE_ENV === "development";

/**
 * The part of the content security policy that is enforced: directives nothing
 * on the site, or in Paddle.js, relies on. `frame-ancestors` repeats
 * X-Frame-Options for the browsers that prefer it.
 */
const CSP_ENFORCED = "base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

/**
 * The whole policy, report-only: a browser logs what it would have blocked to
 * its console and blocks nothing. It can be enforced (by sending this value as
 * Content-Security-Policy instead of CSP_ENFORCED) once a real sandbox checkout
 * on a preview logs no violation: Paddle publishes no list of the origins it
 * needs, so the ones below were read out of the script it serves (24 Dec 2026).
 *
 * One policy for every path, because a client-side navigation keeps the policy
 * of the page first loaded: Paddle allowed on /pricing alone would fail for
 * anyone who arrived through the home page.
 *
 * - script-src 'unsafe-inline': Next's own inline scripts differ per page, and
 *   the alternative, a nonce, makes every static page dynamic
 *   (node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md).
 * - Paddle: paddle.js, its stylesheet and the checkout frame. Paddle.js also
 *   loads ProfitWell, which posts to www2.profitwell.com. Live and sandbox are
 *   both listed, as for `camera` below.
 * - Development only: React's eval, and the analytics debug script. In
 *   production Vercel serves analytics from this site's own origin.
 */
const CSP_REPORT_ONLY = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' https://cdn.paddle.com https://public.profitwell.com${
    isDev ? " 'unsafe-eval' https://va.vercel-scripts.com" : ""
  }`,
  "style-src 'self' 'unsafe-inline' https://cdn.paddle.com https://sandbox-cdn.paddle.com",
  "connect-src 'self' https://www2.profitwell.com",
  "frame-src https://buy.paddle.com https://sandbox-buy.paddle.com",
  CSP_ENFORCED,
].join("; ");

/**
 * Response headers every path gets (L17).
 *
 * What each one is actually for here, rather than because a checklist said so:
 *
 * - **X-Frame-Options: DENY** — nothing on this site should ever be framed. The
 *   host desk carries the controls that advance a live quiz and the answers for
 *   the current question; the editor carries every answer in a pack. Framing
 *   either is the setup for a clickjack.
 *
 *   This governs *our* pages being framed by somebody else. It does **not**
 *   affect Paddle's overlay checkout, which is Paddle's iframe inside our page —
 *   the framed document there is Paddle's and carries Paddle's headers. Google
 *   sign-in is a full-page redirect to accounts.google.com, not a frame, so it is
 *   unaffected too.
 *
 * - **Referrer-Policy: strict-origin-when-cross-origin** — paths on this site
 *   carry things worth not leaking in a Referer: a five-character join code, a
 *   pack id, and `/sign-in/confirm`, whose query string carries a live sign-in
 *   code. Cross-origin requests now send only the origin.
 *
 * - **Permissions-Policy** — the app itself asks for no camera, microphone or
 *   location and never has, so `microphone=()` and `geolocation=()` are
 *   statements that stay true rather than restrictions on anything.
 *
 *   `camera` is the exception, because this header applies to embedded frames as
 *   well as to us, and Paddle's overlay checkout is an embedded frame that may
 *   offer to scan a card. `camera=()` would have blocked that — a payment feature
 *   broken by our header, on the one page where a failure costs money. So the
 *   checkout's own origins are allowed and nothing else is:
 *
 *     camera=("https://buy.paddle.com" "https://sandbox-buy.paddle.com")
 *
 *   **Exact origins, not `https://*.paddle.com`.** Chrome has accepted wildcard
 *   origins in this header since M108, but they are a Chrome extension rather
 *   than part of the W3C Permissions Policy origin-list grammar, and header
 *   support in Firefox and Safari is partial at best — an item a browser cannot
 *   parse risks taking the directive with it. Two exact origins are valid
 *   everywhere the header is understood. Both are listed because previews run
 *   against Paddle's sandbox and production against live, and a deployment should
 *   not need a different header from its own previews.
 *
 *   `self` is deliberately absent: our own pages never ask for the camera, so
 *   naming ourselves would widen the policy to no purpose.
 *
 *   **This is necessary and not sufficient, and nobody should read it as a
 *   guarantee that card scanning works.** A cross-origin frame gets a permission
 *   only where the embedder's policy allows the origin AND the `<iframe>` itself
 *   carries `allow="camera"`. That attribute is set by Paddle.js, which builds
 *   the frame — we cannot set it and did not test it, because the real overlay
 *   cannot be driven from the sandbox. What changed here is that our header is no
 *   longer the thing standing in the way.
 *
 * - **X-Content-Type-Options: nosniff** — the app serves uploaded image bytes
 *   from its own origin (/api/questions/[id]/media). Those responses already set
 *   a Content-Type derived from the bytes' own magic number rather than from
 *   anything the uploader said, and this is the second lock: a browser must not
 *   reconsider that type and decide something is a script.
 */
const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: CSP_ENFORCED },
  { key: "Content-Security-Policy-Report-Only", value: CSP_REPORT_ONLY },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value:
      'camera=("https://buy.paddle.com" "https://sandbox-buy.paddle.com"), ' +
      "microphone=(), geolocation=()",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
] as const;

const nextConfig: NextConfig = {
  async headers() {
    return [
      { source: "/:path*", headers: [...SECURITY_HEADERS] },
      // Uploaded images keep the stricter policy their route sets: a header set
      // here wins over a route's own, and the last match here wins.
      {
        source: "/api/questions/:id/media",
        headers: [{ key: "Content-Security-Policy", value: "default-src 'none'; sandbox" }],
      },
    ];
  },
};

export default nextConfig;
