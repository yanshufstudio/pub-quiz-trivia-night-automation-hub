import { test, expect } from "@playwright/test";
import { newAnonApi, signedInContext } from "./sign-in-helper";

/** A host removes a junk team from the lobby, behind a second press (M2). */
test("a host removes a team, and its phone is turned away", async ({ browser, baseURL }) => {
  const { context, api } = await signedInContext(browser, baseURL!);
  const { pack } = await (await api.post("/api/packs/seed")).json();
  const { session } = await (await api.post("/api/sessions", { data: { packId: pack.id } })).json();
  const code = session.code as string;

  const page = await context.newPage();
  await page.goto(`/host/${code}`);
  const phoneApi = await newAnonApi(baseURL!);
  const { token } = await (await phoneApi.post(`/api/sessions/${code}/join`, { data: { name: "Rude Name" } })).json();
  await phoneApi.post(`/api/sessions/${code}/join`, { data: { name: "Real Team" } });
  await expect(page.getByText("Rude Name")).toBeVisible({ timeout: 10_000 });

  await page.getByRole("button", { name: "Remove Rude Name" }).click();
  await expect(page.getByRole("button", { name: "Keep them" })).toBeFocused();
  await page.getByRole("button", { name: "Yes, remove" }).click();

  await expect(page.getByText("Rude Name")).toHaveCount(0);
  await expect(page.getByText("Real Team")).toBeVisible();
  expect((await phoneApi.get(`/api/sessions/${code}?token=${encodeURIComponent(token)}`)).status()).toBe(401);
  await phoneApi.dispose();
  await context.close();
});
