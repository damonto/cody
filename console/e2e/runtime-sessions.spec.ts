import { expect, test } from "@playwright/test";
import { mockApi } from "./fixtures";

const sessionsUrl = /\/console\/api\/runtime\/sessions\b/;

test.beforeEach(async ({ page }) => {
  await mockApi(page);
  await page.route("**/console/api/runtime/clients*", (route) =>
    route.fulfill({ json: { items: [{ id: "client", name: "Client" }] } }),
  );
  await page.route("**/console/api/runtime/health*", (route) =>
    route.fulfill({ json: { object: "list", scope: "inference", data: [] } }),
  );
});

test("session ID search and time sorting span cursor pages", async ({
  page,
}) => {
  const now = Date.now();
  const binding = (id: string, age: number, remaining: number) => ({
    session_id: id,
    model: "model-abc",
    provider_id: "provider",
    credential_id: "account",
    created_at: now - 60_000,
    updated_at: now - age,
    expires_at: now + remaining,
  });
  const first = [
    binding("a-ABC-1", 3000, 90_000),
    binding("b-abc-2", 2000, 60_000),
    ...Array.from({ length: 98 }, (_, i) =>
      binding(`other-${i}`, 4000, 120_000),
    ),
  ];
  const second = [binding("c-Abc-3", 1000, 75_000)];
  const requests: URLSearchParams[] = [];
  await page.route(sessionsUrl, (route) => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    const last = params.get("cursor") === "second";
    const filter = params.get("session_id_contains") ?? "";
    return route.fulfill({
      json: {
        object: "list",
        data: (last ? second : first).filter((row) =>
          row.session_id.toLowerCase().includes(filter),
        ),
        next_cursor: last ? null : "second",
      },
    });
  });
  await page.goto("/console/runtime");
  await expect(page.getByText("No active cooldowns")).toBeVisible();
  expect(requests).toHaveLength(0);
  await page.getByRole("tab", { name: "Session bindings" }).click();
  const ids = page.locator("tbody tr td:first-child");
  const next = page.getByRole("button", { name: "Next page" });
  const search = page.getByRole("searchbox", { name: "Search by session ID" });
  await expect(ids).toHaveCount(100);
  expect(requests).toHaveLength(1);
  await search.fill("model-abc");
  await expect(page.getByText("No matching session bindings")).toBeVisible();
  await search.fill("abc-3");
  await expect(ids).toHaveText(["c-Abc-3"]);
  await expect(next).toBeDisabled();
  await search.fill("");
  await next.click();
  await expect(ids).toHaveText(["c-Abc-3"]);

  await search.fill("  aBc  ");
  await expect(ids).toHaveText(["a-ABC-1", "b-abc-2", "c-Abc-3"]);
  await expect(next).toBeDisabled();

  const updated = page.getByRole("button", { name: "Last updated" });
  await updated.click();
  await expect(
    page.getByRole("columnheader", { name: "Last updated" }),
  ).toHaveAttribute("aria-sort", "descending");
  await expect(ids).toHaveText(["c-Abc-3", "b-abc-2", "a-ABC-1"]);
  await expect(updated).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(ids).toHaveText(["a-ABC-1", "b-abc-2", "c-Abc-3"]);
  const expires = page.getByRole("button", { name: "Expires" });
  await expires.click();
  await expect(
    page.getByRole("columnheader", { name: "Expires" }),
  ).toHaveAttribute("aria-sort", "ascending");
  await expect(ids).toHaveText(["b-abc-2", "c-Abc-3", "a-ABC-1"]);
  await expires.click();
  await expect(ids).toHaveText(["a-ABC-1", "c-Abc-3", "b-abc-2"]);

  await search.fill("");
  await expect(ids).toHaveCount(100);
  await next.click();
  await expect(ids).toHaveText(["b-abc-2"]);
  await search.fill("abc-3");
  await expect(ids).toHaveText(["c-Abc-3"]);
  await expires.click();
  await search.fill("");
  await expect(ids.first()).toHaveText("a-ABC-1");
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  requests.length = 0;
  await refresh.click();
  await expect.poll(() => requests.length).toBeGreaterThan(0);
  await expect(refresh).toBeEnabled();
  expect(requests.map((params) => params.get("cursor"))).toEqual([null]);
});

test("session rows show their model and clear only that model", async ({
  page,
}) => {
  const sessionId = "same/session?test";
  let rows = ["model-a", "model/b ?", null].map((model) => ({
    session_id: sessionId,
    model,
    provider_id: "provider",
    credential_id: "account",
    created_at: Date.now(),
    updated_at: Date.now(),
    expires_at: Date.now() + 60_000,
  }));
  const deletes: URL[] = [];
  await page.route(sessionsUrl, (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "DELETE") {
      deletes.push(url);
      const before = rows.length;
      rows = url.searchParams.has("model")
        ? rows.filter((row) => row.model !== url.searchParams.get("model"))
        : [];
      return route.fulfill({ json: { deleted: before - rows.length } });
    }
    return route.fulfill({
      json: { object: "list", data: rows, next_cursor: null },
    });
  });
  await page.goto("/console/runtime");
  await page.getByRole("tab", { name: "Session bindings" }).click();
  await expect(
    page.getByRole("columnheader", { name: "Model", exact: true }),
  ).toBeVisible();
  const row = page
    .getByRole("row")
    .filter({ has: page.getByText("model/b ?", { exact: true }) });
  await row.getByRole("button", { name: "Clear binding" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Confirm", exact: true })
    .click();
  await expect(row).toHaveCount(0);
  expect(deletes).toHaveLength(1);
  expect(deletes[0]?.searchParams.get("model")).toBe("model/b ?");
  expect(deletes[0]?.searchParams.has("release_context_ownership")).toBe(false);
  await expect(page.getByText("model-a", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Clear binding" })).toHaveCount(
    2,
  );
});
