import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAlertEmails, sendAlertEmail } from "@/lib/alert-email";

const fetchMock = vi.fn();

beforeEach(() => {
  __resetAlertEmails();
  fetchMock.mockReset().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("ALERT_EMAIL_TO", "owner@example.test");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("EMAIL_FROM", "alerts@example.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("sendAlertEmail", () => {
  it("emails the owner through Resend", async () => {
    await sendAlertEmail("server error", "GET /x failed");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    const body = JSON.parse(init.body);
    expect(body.to).toEqual(["owner@example.test"]);
    expect(body.subject).toBe("TriviaFoundry alert: server error");
    expect(body.text).toContain("GET /x failed");
  });

  it("sends one email per kind per 15 minutes", async () => {
    const t0 = 1_000_000;
    await sendAlertEmail("server error", "a", t0);
    await sendAlertEmail("server error", "b", t0 + 14 * 60_000);
    await sendAlertEmail("Anthropic credit exhausted", "c", t0 + 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await sendAlertEmail("server error", "d", t0 + 15 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a failed send does not hold back the next one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 500 }));
    await sendAlertEmail("server error", "a", 1_000_000);
    await sendAlertEmail("server error", "b", 1_000_000 + 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does nothing unless ALERT_EMAIL_TO, RESEND_API_KEY and EMAIL_FROM are all set", async () => {
    for (const name of ["ALERT_EMAIL_TO", "RESEND_API_KEY", "EMAIL_FROM"]) {
      vi.stubEnv("ALERT_EMAIL_TO", "owner@example.test");
      vi.stubEnv("RESEND_API_KEY", "re_test");
      vi.stubEnv("EMAIL_FROM", "alerts@example.test");
      vi.stubEnv(name, "");
      await sendAlertEmail(`kind ${name}`, "x");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("logs a failed send and never throws", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 500 }));
    await expect(sendAlertEmail("one", "x")).resolves.toBeUndefined();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(sendAlertEmail("two", "x")).resolves.toBeUndefined();
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual([
      'alert-email-failed: Resend answered HTTP 500 for "one"',
      'alert-email-failed: could not reach Resend for "two"',
    ]);
  });
});
