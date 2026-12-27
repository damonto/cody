import { expect, test, type Route } from "@playwright/test";
import { SECRET_PLACEHOLDER } from "../../src/shared/secrets";
import { mockApi } from "./fixtures";

const endpoint = "**/console/api/providers/discover-models";
const fresh = { id: "upstream-7", display_name: "Seven" };
const other = { id: "another", display_name: "Another" };

test("discover before saving a gateway, search, select and add manual IDs", async ({
  page,
}) => {
  const mock = await mockApi(page);
  await page.route(endpoint, async (route) => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    expect(request.postDataJSON()).toMatchObject({
      version: 1,
      base_url: "https://new.test/v1",
      credentials: [{ auth: { type: "api_key", api_key: "new-secret" } }],
    });
    expect(request.postData()).not.toContain("rowId");
    await route.fulfill({ json: { models: [fresh, other] } });
  });
  await page.goto("/console/providers/ai-gateway");
  await page.getByRole("button", { name: "Add provider" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Upstream base URL").fill("https://new.test/v1");
  await dialog.getByRole("tab", { name: "Credentials" }).click();
  await dialog.getByLabel("API key", { exact: true }).fill("new-secret");
  await dialog.getByRole("tab", { name: "Models" }).click();
  await dialog.getByRole("button", { name: "Discover models" }).click();
  const model = dialog.getByRole("checkbox", { name: /upstream-7/ });
  await expect(model).not.toBeChecked();
  const search = dialog.getByRole("searchbox");
  await search.fill("SEVEN");
  await expect(dialog.getByRole("checkbox")).toHaveCount(1);
  await model.check();
  await search.fill("upstream");
  await expect(model).toBeChecked();
  await dialog
    .getByLabel("Add models manually")
    .fill("custom\ncustom\nupstream-7");
  await dialog.getByRole("button", { name: "Add models" }).click();
  await expect(dialog.getByRole("checkbox", { name: "custom" })).toBeChecked();
  await expect(
    dialog.getByRole("checkbox", { name: /another/i }),
  ).not.toBeChecked();
  expect(mock.current().version).toBe(1);
  await dialog.getByRole("tab", { name: "Connection" }).click();
  await dialog.getByLabel("Provider name").fill("New gateway");
  await dialog.getByRole("button", { name: "Save provider" }).click();
  await expect(dialog).toBeHidden();
  expect(
    mock.current().config.providers.find((item) => item.name === "New gateway")
      ?.models,
  ).toEqual(["upstream-7", "custom"]);
});

test("saved models survive discovery, errors and retries until explicitly removed", async ({
  page,
}) => {
  const mock = await mockApi(page);
  let calls = 0;
  await page.route(endpoint, async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      id: "example-provider",
      version: 1,
      credentials: [{ id: "primary", auth: { api_key: SECRET_PLACEHOLDER } }],
    });
    calls++;
    if (calls === 2)
      return route.fulfill({
        status: 502,
        json: { error: "Catalog unavailable" },
      });
    await route.fulfill({ json: { models: calls === 1 ? [fresh] : [other] } });
  });
  await page.goto("/console/providers/ai-gateway");
  await page.getByRole("button", { name: "Configure", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Models" }).click();
  const saved = dialog.getByRole("checkbox", { name: "example-model" });
  await expect(saved).toBeChecked();
  await saved.uncheck();
  await expect(dialog.getByText(/may remove prices and routes/)).toBeVisible();
  const save = dialog.getByRole("button", { name: "Save provider" });
  await save.click();
  await expect(dialog).toBeVisible();
  await saved.check();
  const discover = dialog.getByRole("button", { name: "Discover models" });
  await discover.click();
  const model = dialog.getByRole("checkbox", { name: /upstream-7/ });
  await model.check();
  const toggle = dialog.getByRole("switch", { name: "Enabled for upstream-7" });
  await toggle.click();
  await discover.click();
  await expect(dialog.getByText("Catalog unavailable")).toBeVisible();
  await expect(model).toBeChecked();
  await model.uncheck();
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(
    dialog.getByRole("checkbox", { name: /another/i }),
  ).toBeVisible();
  await expect(saved).toBeChecked();
  await expect(toggle).toHaveCount(0);
  await model.check();
  await expect(toggle).not.toBeChecked();
  await saved.uncheck();
  expect(mock.current().version).toBe(1);
  expect(mock.calls.some((call) => call.endsWith("/reveal"))).toBe(false);
  await save.click();
  await expect(dialog).toBeHidden();
  expect(mock.current().config.providers[0].models).toEqual(["upstream-7"]);
  expect(mock.current().config.providers[0].model_settings).toEqual({
    "upstream-7": { id: expect.any(String), disabled: true },
  });
});

test("changing connection details discards discovered options and cancels stale requests", async ({
  page,
}) => {
  await mockApi(page);
  let capture!: (route: Route) => void;
  const pending = new Promise<Route>((resolve) => {
    capture = resolve;
  });
  let calls = 0;
  await page.route(endpoint, async (route) => {
    if (++calls === 2) return capture(route);
    await route.fulfill({ json: { models: [fresh, other] } });
  });
  await page.goto("/console/providers/ai-gateway");
  await page.getByRole("button", { name: "Configure", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const models = dialog.getByRole("tab", { name: "Models" });
  await models.click();
  const discover = dialog.getByRole("button", { name: "Discover models" });
  await discover.click();
  const selected = dialog.getByRole("checkbox", { name: /upstream-7/ });
  await selected.check();
  await discover.click();
  const request = await pending;
  const cancelled = page.waitForEvent("requestfailed", {
    predicate: (req) => req.url().endsWith("/discover-models"),
  });
  await dialog.getByRole("tab", { name: "Credentials" }).click();
  await dialog.getByLabel("API key", { exact: true }).fill("rotated");
  await request.fulfill({
    json: { models: [{ id: "stale", display_name: "Stale" }] },
  });
  await cancelled;
  await models.click();
  await expect(discover).toBeEnabled();
  await expect(selected).toBeChecked();
  await expect(
    dialog.getByRole("checkbox", { name: /another|stale/i }),
  ).toHaveCount(0);
});

test("only the highest-priority draft key is submitted and manual entry works without a catalog", async ({
  page,
}) => {
  const mock = await mockApi(page);
  await page.route(endpoint, async (route) => {
    expect(route.request().postDataJSON().credentials).toMatchObject([
      { priority: 150, auth: { api_key: "chosen-key" } },
    ]);
    expect(route.request().postData()).not.toContain("other-secret");
    await route.fulfill({
      status: 502,
      json: { error: "Upstream does not support listing models." },
    });
  });
  await page.goto("/console/providers/ai-gateway");
  await page.getByRole("button", { name: "Configure", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Credentials" }).click();
  const keys = dialog.getByLabel("API key", { exact: true });
  await keys.fill("other-secret");
  await dialog.getByRole("button", { name: "Add credential" }).click();
  await keys.last().fill("chosen-key");
  await dialog.getByLabel("Credential priority").last().fill("150");
  await dialog.getByRole("tab", { name: "Models" }).click();
  await dialog.getByRole("button", { name: "Discover models" }).click();
  await expect(
    dialog.getByText("Upstream does not support listing models."),
  ).toBeVisible();
  await dialog.getByLabel("Add models manually").fill("manual");
  await dialog.getByRole("button", { name: "Add models" }).click();
  await dialog.getByRole("button", { name: "Save provider" }).click();
  await expect(dialog).toBeHidden();
  expect(mock.current().config.providers[0].models).toEqual([
    "example-model",
    "manual",
  ]);
});

test("only a change to the effective connection invalidates discovery", async ({
  page,
}) => {
  await mockApi(page);
  await page.route(endpoint, (route) =>
    route.fulfill({ json: { models: [fresh] } }),
  );
  await page.goto("/console/providers/ai-gateway");
  await page.getByRole("button", { name: "Configure", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const models = dialog.getByRole("tab", { name: "Models" });
  const credentials = dialog.getByRole("tab", { name: "Credentials" });
  const discover = dialog.getByRole("button", { name: "Discover models" });
  const option = dialog.getByRole("checkbox", { name: /upstream-7/ });
  await models.click();
  await discover.click();
  await expect(option).toBeVisible();
  await credentials.click();
  await dialog.getByLabel("Credential name").fill("Renamed");
  await dialog.getByRole("button", { name: "Add credential" }).click();
  await dialog.getByLabel("API key", { exact: true }).last().fill("backup-key");
  await models.click();
  await expect(dialog.getByText(/Renamed/)).toBeVisible();
  await expect(option).toBeVisible();
  await credentials.click();
  await dialog.getByLabel("Credential priority").last().fill("150");
  await models.click();
  await expect(option).toHaveCount(0);
  await discover.click();
  await expect(option).toBeVisible();
  await dialog.getByRole("tab", { name: "Connection" }).click();
  await dialog.getByLabel("Upstream base URL").fill("https://changed.test/v1");
  await models.click();
  await expect(option).toHaveCount(0);
  await expect(
    dialog.getByRole("checkbox", { name: "example-model" }),
  ).toBeChecked();
});

test("search reaches models beyond the first page without losing selection", async ({
  page,
}) => {
  await mockApi(page);
  const models = Array.from({ length: 120 }, (_, index) => ({
    id: `item-${index}`,
    display_name: `Option ${index}`,
  }));
  await page.route(endpoint, (route) => route.fulfill({ json: { models } }));
  await page.goto("/console/providers/ai-gateway");
  await page.getByRole("button", { name: "Configure", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Models" }).click();
  await dialog.getByRole("button", { name: "Discover models" }).click();
  const more = dialog.getByRole("button", { name: "Show more models" });
  const last = dialog.getByRole("checkbox", { name: /item-119/ });
  await expect(more).toBeVisible();
  await expect(last).toHaveCount(0);
  const search = dialog.getByRole("searchbox");
  await search.fill("Option 119");
  await last.check();
  await search.clear();
  await more.click();
  await expect(last).toBeChecked();
  await expect(more).toHaveCount(0);

  await dialog.getByLabel("Add models manually").fill("manual");
  await dialog.getByRole("button", { name: "Add models" }).click();
  await expect(dialog.getByRole("checkbox", { name: "manual" })).toBeChecked();
  // Long model lists must scroll inside the picker, without extending the dialog past its footer.
  const save = dialog.getByRole("button", { name: "Save provider" });
  const extraSpace = await save.evaluate((button) => {
    const modal = button.closest<HTMLElement>('[role="dialog"]')!;
    modal.scrollTop = modal.scrollHeight;
    return (
      modal.getBoundingClientRect().bottom -
      button.getBoundingClientRect().bottom -
      parseFloat(getComputedStyle(modal).paddingBottom)
    );
  });
  expect(extraSpace).toBeLessThanOrEqual(1);
});

test("a disabled gateway model retains its settings and editable price", async ({
  page,
}) => {
  const api = await mockApi(page);
  const saved = () => api.current().config.providers[0];
  const before = saved().model_settings?.["example-model"];
  const open = async () => {
    await page.getByRole("button", { name: "Configure", exact: true }).click();
    await dialog.getByRole("tab", { name: "Models" }).click();
  };
  await page.goto("/console/providers/ai-gateway");
  const dialog = page.getByRole("dialog");
  const toggle = dialog.getByRole("switch", {
    name: "Enabled for example-model",
  });
  await open();
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(dialog.getByText("0 enabled / 1 configured")).toBeVisible();
  await expect(dialog.getByText(/may remove prices and routes/)).toHaveCount(0);
  await dialog.getByRole("searchbox").fill("unrelated");
  await expect(toggle).toHaveCount(0);
  await dialog.getByRole("searchbox").clear();
  await dialog.getByRole("tab", { name: "Credentials" }).click();
  await dialog.getByRole("tab", { name: "Models" }).click();
  await expect(toggle).not.toBeChecked();
  expect(api.current().version).toBe(1);
  await dialog.getByRole("button", { name: "Save provider" }).click();
  await expect(dialog).toBeHidden();
  expect(saved().models).toEqual(["example-model"]);
  expect(saved().model_settings?.["example-model"]).toEqual({
    ...before,
    disabled: true,
  });

  await page.goto("/console/pricing");
  const input = page.getByLabel("Input", { exact: true }).first();
  await expect(input).toHaveValue("3");
  await input.fill("7");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => api.current().version).toBe(3);
  expect(saved().model_settings?.["example-model"]).toEqual({
    ...before,
    disabled: true,
  });
  await page.goto("/console/providers/ai-gateway");
  await open();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await open();
  await expect(toggle).not.toBeChecked();
});
