import { expect, test } from "@playwright/test";
import {
  newCodexProvider,
  newClaudeProvider,
} from "../../tests/helpers/native-provider-fixtures";
import {
  draftFixture,
  isConfigurationMutation,
  mockApi,
  type ConfigurationView,
} from "./fixtures";

test("saving locks the entire pricing form and Copy From until the request completes", async ({
  page,
}) => {
  const initial = draftFixture();
  initial.config.providers[0].models.push("target");
  const api = await mockApi(page, initial);
  await page.goto("/console/pricing?model=target");
  const copy = page.getByRole("button", { name: "Copy From" });
  await copy.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "example-model" }).click();
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();

  const save = page.getByRole("button", { name: "Save changes" });
  const contextWindow = page.getByLabel("Context window (tokens)");
  const input = page.getByLabel("Input", { exact: true }).first();
  await page.route("**/console/api/**", async (route) => {
    if (isConfigurationMutation(route.request())) {
      await expect(save).toBeDisabled();
      await expect(contextWindow).toBeDisabled();
      await expect(input).toBeDisabled();
      await expect(copy).toBeDisabled();
    }
    await route.fallback();
  });
  const version = api.current().version;
  await save.click();
  await expect.poll(() => api.current().version).toBe(version + 1);
  for (const control of [copy, contextWindow, input])
    await expect(control).toBeEnabled();
  await expect(save).toBeDisabled();
  await input.fill("9");
  await expect(save).toBeEnabled();
});

test("unchanged and reverted values do not produce pricing revisions", async ({
  page,
}) => {
  const api = await mockApi(page);
  await page.goto("/console/pricing");
  const save = page.getByRole("button", { name: "Save changes" });
  const input = page.getByLabel("Input", { exact: true }).first();
  await expect(save).toBeDisabled();
  const original = await input.inputValue();
  await input.fill("7");
  await expect(save).toBeEnabled();
  await input.fill(original);
  await expect(save).toBeDisabled();
  await input.press("Enter");
  expect(api.calls.filter((call) => call.startsWith("PUT "))).toEqual([]);
});

test("a malformed save response keeps edits retryable without reporting success", async ({
  page,
}) => {
  const api = await mockApi(page);
  const version = api.current().version;
  await page.goto("/console/pricing");
  const save = page.getByRole("button", { name: "Save changes" });
  const input = page.getByLabel("Input", { exact: true }).first();
  await input.fill("7");
  await page.route(
    "**/models/*/pricing",
    (route) =>
      route.fulfill({
        json: { version: version + 1, item: { context_window: null } },
      }),
    { times: 1 },
  );
  await save.click();
  await expect(
    page.getByText("Unable to complete this request"),
  ).toBeInViewport();
  await expect(page.getByText("Changes saved")).toHaveCount(0);
  await expect(input).toHaveValue("7");
  await save.click();
  await expect.poll(() => api.current().version).toBe(version + 1);
  expect(api.current().config.model_prices![0].pricing!.tiers[0].input).toBe(
    "7",
  );
});

test("a pricing 409 refreshes the baseline and waits for explicit reload of conflicting edits", async ({
  page,
}) => {
  const api = await mockApi(page);
  await page.goto("/console/pricing");
  const save = page.getByRole("button", { name: "Save changes" });
  const input = page.getByLabel("Input", { exact: true }).first();
  const contextWindow = page.getByLabel("Context window (tokens)");
  await input.fill("7");
  await contextWindow.fill("8192");
  await page.route(
    "**/models/*/pricing",
    (route) => {
      const current = api.current();
      current.version += 1;
      current.config.model_prices![0].pricing!.tiers[0].input = "9";
      current.config.providers[0].model_settings![
        "example-model"
      ].context_window = 4096;
      return route.fulfill({
        status: 409,
        json: { error: "Configuration changed" },
      });
    },
    { times: 1 },
  );
  await save.click();
  const reload = page.getByRole("button", { name: "Reload saved values" });
  await expect(reload).toBeInViewport();
  await expect(save).toBeDisabled();
  await expect(input).toBeDisabled();
  await expect(input).toHaveValue("7");
  await expect(contextWindow).toHaveValue("8192");
  await reload.click();
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue("9");
  await expect(contextWindow).toHaveValue("4096");
  await expect(save).toBeDisabled();
});

test("context-only saves preserve pricing and removing pricing preserves context", async ({
  page,
}) => {
  const api = await mockApi(page);
  const { version, config } = api.current();
  await page.goto("/console/pricing");
  const contextWindow = page.getByLabel("Context window (tokens)");
  const save = page.getByRole("button", { name: "Save changes" });
  await contextWindow.fill("8192");
  await save.click();
  await expect.poll(() => api.current().version).toBe(version + 1);
  expect(api.current().config.model_prices).toEqual(config.model_prices);
  await page.getByRole("button", { name: "Remove pricing" }).click();
  await save.click();
  await expect.poll(() => api.current().config.model_prices).toEqual([]);
  await page.reload();
  await expect(contextWindow).toHaveValue("8192");
  await expect(
    page.getByRole("button", { name: "Configure prices" }),
  ).toBeVisible();
});

test("invalid context or rates block the entire save", async ({ page }) => {
  const api = await mockApi(page);
  await page.goto("/console/pricing");
  const contextWindow = page.getByLabel("Context window (tokens)");
  const input = page.getByLabel("Input", { exact: true }).first();
  const save = page.getByRole("button", { name: "Save changes" });
  await input.fill("4");
  await contextWindow.fill("0");
  await save.click();
  await expect(contextWindow).toHaveAttribute("aria-invalid", "true");
  await contextWindow.fill("8192");
  await input.fill("-1");
  await save.click();
  await expect(input).toHaveAttribute("aria-invalid", "true");
  expect(api.calls.filter((call) => call.startsWith("PUT "))).toEqual([]);
});

test("a lost pricing response retains both edits and retries the same operation", async ({
  page,
}) => {
  const api = await mockApi(page);
  const version = api.current().version;
  await page.goto("/console/pricing");
  const contextWindow = page.getByLabel("Context window (tokens)");
  const input = page.getByLabel("Input", { exact: true }).first();
  const save = page.getByRole("button", { name: "Save changes" });
  await contextWindow.clear();
  await input.fill("7");
  api.loseNextSaveResponse();
  await save.click();
  const error = page.getByText("Unable to complete this request");
  await expect(error).toBeInViewport();
  await expect(contextWindow).toHaveValue("");
  await expect(input).toHaveValue("7");
  await save.click();
  await expect(error).toBeHidden();
  await expect(input).toBeEnabled();
  await expect(save).toBeDisabled();
  expect(api.calls.filter((call) => call.startsWith("PUT "))).toHaveLength(2);
  expect(api.current().version).toBe(version + 1);
  await page.reload();
  await expect(contextWindow).toHaveValue("");
  await expect(input).toHaveValue("7");
});

for (const width of [1280, 390]) {
  test(`save stays in view while editing long pricing forms at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    await mockApi(page);
    await page.goto("/console/pricing");
    const save = page.getByRole("button", { name: "Save changes" });
    const addTier = page.getByRole("button", { name: "Add context tier" });
    await page.getByLabel("Context window (tokens)").scrollIntoViewIfNeeded();
    await expect(addTier).not.toBeInViewport();
    await expect(save).toBeInViewport({ ratio: 1 });
    await page
      .getByLabel("Input", { exact: true })
      .last()
      .scrollIntoViewIfNeeded();
    await expect(save).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("End");
    await expect(addTier).toBeInViewport({ ratio: 1 });
    await expect(save).toBeInViewport({ ratio: 1 });
    const last = await addTier.boundingBox();
    expect(last!.y + last!.height).toBeLessThan((await save.boundingBox())!.y);
    await page.getByRole("tab", { name: "Price history" }).click();
    await expect(save).toBeHidden();
  });
}

test("Copy From searches saved prices and fills an unpriced model without saving", async ({
  page,
}) => {
  const initial = draftFixture();
  const provider = initial.config.providers[0];
  provider.models.push("new-model", "unpriced");
  const source = initial.config.model_prices![0];
  const pricing = source.pricing!;
  pricing.currency = "EUR";
  pricing.fast_multiplier = "2.5";
  Object.assign(pricing.tiers[0], {
    cache_write_5m: "0",
    cache_write_1h: "8",
    cache_write_30m: "4",
    cache_write_12h: "12",
    image_input: "0",
    image_output: "6",
    image_cache_write: "0.2",
    image_cache_read: "0",
  });
  const api = await mockApi(page, initial);
  await page.goto("/console/pricing?model=new-model");
  const contextWindow = page.getByLabel("Context window (tokens)");
  const trigger = page.getByRole("button", { name: "Copy From" });
  const dialog = page.getByRole("dialog");
  const copy = dialog.getByRole("button", { name: "Copy", exact: true });
  await contextWindow.fill("123");
  await trigger.click();
  await expect(dialog.getByLabel("Source provider")).toHaveText(provider.name!);
  await expect(dialog.getByRole("button", { name: "unpriced" })).toHaveCount(0);
  await dialog.getByLabel("Source model").fill("missing");
  await expect(dialog.getByText("No matching models.")).toBeVisible();
  await expect(copy).toBeDisabled();
  await dialog.getByLabel("Source model").fill("EXAMPLE");
  await dialog.getByRole("button", { name: source.model }).click();
  for (const value of ["1,000,000 tokens", "EUR", "2.5", "2"])
    await expect(dialog.getByText(value, { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(contextWindow).toHaveValue("123");
  await expect(
    page.getByRole("button", { name: "Configure prices" }),
  ).toBeVisible();
  await trigger.click();
  await expect(copy).toBeDisabled();
  await dialog.getByRole("button", { name: source.model }).click();
  await copy.click();
  await expect(contextWindow).toHaveValue("1000000");
  await expect(page.getByLabel("Currency")).toHaveValue("EUR");
  await expect(page.getByLabel("Fast multiplier")).toHaveValue("2.5");
  await expect(page.getByLabel("Up to input tokens (inclusive)")).toHaveValue(
    "200000",
  );
  expect(api.calls.filter((call) => !call.startsWith("GET "))).toEqual([]);

  await page.getByRole("button", { name: "Test pricing" }).click();
  await dialog.getByLabel("Use Fast prices").check();
  const preview = page.waitForRequest((request) =>
    request.url().endsWith("/pricing/preview"),
  );
  await dialog.getByRole("button", { name: "Calculate cost" }).click();
  expect((await preview).postDataJSON().price).toEqual({
    provider_id: provider.id,
    model: "new-model",
    pricing,
  });
  await page.keyboard.press("Escape");
  const input = page.getByLabel("Input", { exact: true }).first();
  await input.fill("9");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect
    .poll(
      () =>
        api.current().config.providers[0].model_settings?.["new-model"]
          .context_window,
    )
    .toBe(1000000);
  await expect(trigger).toBeEnabled();
  await expect(input).toHaveValue("9");
  await expect
    .poll(() => api.current().config.model_prices)
    .toEqual([
      source,
      {
        provider_id: provider.id,
        model: "new-model",
        pricing: {
          ...pricing,
          tiers: [{ ...pricing.tiers[0], input: "9" }, pricing.tiers[1]],
        },
      },
    ]);
  await page.reload();
  await expect(contextWindow).toHaveValue("1000000");
  await expect(input).toHaveValue("9");
});

test("same-model shortcut replaces existing tiers and clears unset fields together", async ({
  page,
}) => {
  const initial: ConfigurationView = draftFixture();
  const target = initial.config.model_prices![0];
  target.pricing!.fast_multiplier = "3";
  target.pricing!.tiers[0].image_input = "12";
  const codex = newCodexProvider();
  codex.models = [target.model];
  initial.config.providers.push(codex);
  const pricing = { currency: "USD", tiers: [target.pricing!.tiers[1]] };
  initial.config.model_prices!.push({
    provider_id: codex.id,
    model: target.model,
    pricing,
  });
  const api = await mockApi(page, initial);
  await page.goto("/console/pricing");
  const contextWindow = page.getByLabel("Context window (tokens)");
  await page.getByRole("button", { name: "Copy From" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: target.model })).toHaveCount(
    0,
  );
  await dialog.getByRole("button", { name: "Codex" }).click();
  await expect(dialog.getByLabel("Source provider")).toHaveText("Codex");
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(contextWindow).toHaveValue("");
  await expect(page.getByLabel("Fast multiplier")).toHaveValue("");
  await expect(page.getByLabel("Input", { exact: true })).toHaveValue("6");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect
    .poll(
      () =>
        api
          .current()
          .config.model_prices?.find(
            (price) => price.provider_id === target.provider_id,
          )?.pricing,
    )
    .toEqual(pricing);
  await expect(page.getByRole("button", { name: "Copy From" })).toBeEnabled();
  await expect(contextWindow).toHaveValue("");
  await expect
    .poll(
      () =>
        api.current().config.providers[0].model_settings?.[target.model]
          .context_window,
    )
    .toBeUndefined();
  await page.reload();
  await expect(contextWindow).toHaveValue("");
  await expect(page.getByLabel("Input", { exact: true })).toHaveValue("6");
});

test("Claude copies a different model across providers without Fast or cache duration conversion", async ({
  page,
}) => {
  const initial: ConfigurationView = draftFixture();
  const claude = newClaudeProvider();
  claude.models = ["claude-target"];
  initial.config.providers.push(claude);
  const source = initial.config.model_prices![0];
  source.pricing!.fast_multiplier = "2";
  source.pricing!.tiers[0].cache_write_30m = "0";
  const api = await mockApi(page, initial);
  await page.goto(`/console/pricing?provider=${claude.id}`);
  await page.getByRole("button", { name: "Copy From" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Source provider").click();
  await page.getByRole("option", { name: "example-provider" }).click();
  await dialog.getByRole("button", { name: source.model }).click();
  await expect(dialog.getByText(/won’t be copied to Claude/)).toBeVisible();
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(page.getByLabel("Fast multiplier")).toHaveCount(0);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect
    .poll(() => api.current().config.model_prices)
    .toEqual([
      source,
      {
        provider_id: claude.id,
        model: "claude-target",
        pricing: {
          currency: "USD",
          tiers: source.pricing!.tiers,
        },
      },
    ]);
});

test("Copy From retains the editing baseline and blocks copying during conflicts", async ({
  page,
  context,
}) => {
  await page.clock.install();
  const initial = draftFixture();
  initial.config.providers[0].models.push("target");
  const api = await mockApi(page, initial);
  await page.goto("/console/pricing?model=target");
  const trigger = page.getByRole("button", { name: "Copy From" });
  await trigger.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "example-model" }).click();
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();
  const current = api.current();
  current.config.providers[0].model_settings!.target.context_window = 4096;
  current.config.model_prices!.push({
    ...current.config.model_prices![0],
    model: "target",
    pricing: { ...current.config.model_prices![0].pricing!, currency: "EUR" },
  });
  current.version += 1;
  await page.clock.fastForward(31_000);
  await context.setOffline(true);
  await context.setOffline(false);
  const reload = page.getByRole("button", { name: "Reload saved values" });
  await expect(reload).toHaveCount(1);
  await expect(reload).toBeInViewport();
  await expect(trigger).toBeDisabled();
  await expect(page.getByLabel("Context window (tokens)")).toHaveValue(
    "1000000",
  );
  await reload.click();
  await expect(page.getByLabel("Context window (tokens)")).toHaveValue("4096");
  await expect(page.getByLabel("Currency")).toHaveValue("EUR");
  await expect(trigger).toBeEnabled();
});

test("Fast multiplier is saved and previewed with the edited Standard rates", async ({
  page,
}) => {
  const initial = draftFixture();
  const provider = initial.config.providers[0];
  const model = provider.models[0];
  const api = await mockApi(page, initial);
  await page.goto(`/console/pricing?provider=${provider.id}&model=${model}`);
  const multiplier = page.getByLabel("Fast multiplier");
  await expect(multiplier).toHaveValue("");
  await expect(
    page.getByRole("button", { name: "Configure Fast prices" }),
  ).toHaveCount(0);
  await multiplier.fill("2");
  await page.getByLabel("Input", { exact: true }).first().fill("9");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect
    .poll(() => api.current().config.model_prices?.[0].pricing?.fast_multiplier)
    .toBe("2");
  const pricing = api.current().config.model_prices![0].pricing!;
  expect(pricing.tiers[0].input).toBe("9");
  await page.reload();
  await expect(page.getByLabel("Fast multiplier")).toHaveValue("2");
  const preview = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/pricing/preview"),
  );
  await page.getByRole("button", { name: "Test pricing" }).click();
  await page.getByLabel("Use Fast prices").check();
  await page.getByRole("button", { name: "Calculate cost" }).click();
  expect((await preview).postDataJSON()).toMatchObject({
    service_tier: "fast",
    price: { pricing },
  });
  await page.keyboard.press("Escape");
  await multiplier.clear();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect
    .poll(() => api.current().config.model_prices?.[0].pricing?.fast_multiplier)
    .toBeUndefined();
});

for (const format of ["openai", "anthropic"] as const) {
  test(`${format}: native pricing saves the matching durations and previews them`, async ({
    page,
  }) => {
    const initial: ConfigurationView = draftFixture();
    const native =
      format === "openai" ? newCodexProvider() : newClaudeProvider();
    native.models = ["native-model"];
    initial.config.providers.push(native);
    const template = initial.config.model_prices![0].pricing!;
    initial.config.model_prices!.push({
      provider_id: native.id,
      model: "native-model",
      pricing: {
        ...template,
        fast_multiplier: "2",
        tiers: [template.tiers[0], { ...template.tiers[1] }],
      },
    });
    const mock = await mockApi(page, initial);
    await page.goto(
      `/console/pricing?provider=${native.id}&model=native-model`,
    );
    await page.getByRole("tab", { name: "Price history" }).click();
    await expect(page.getByText("No saved prices yet")).toBeVisible();
    await page.getByRole("tab", { name: "Rates & context" }).click();
    await expect(page.getByLabel("Fast multiplier")).toHaveCount(
      format === "openai" ? 1 : 0,
    );
    const group = format === "openai" ? "OpenAI" : "Claude";
    const short = format === "openai" ? "30 minutes" : "5 minutes";
    const long = format === "openai" ? "12 hours" : "1 hour";
    await page
      .getByText(`Optional ${group} cache duration prices`, { exact: true })
      .first()
      .click();
    await page
      .getByLabel(`Cache write · ${short}`, { exact: true })
      .first()
      .fill("0");
    await page
      .getByLabel(`Cache write · ${long}`, { exact: true })
      .first()
      .fill("8");
    const other = format === "openai" ? "Claude" : "OpenAI";
    await expect(
      page.getByText(`Optional ${other} cache duration prices`, {
        exact: true,
      }),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    const field = format === "openai" ? "cache_write_30m" : "cache_write_5m";
    await expect
      .poll(
        () =>
          mock
            .current()
            .config.model_prices?.find(
              (price) => price.provider_id === native.id,
            )?.pricing?.tiers[0][field],
      )
      .toBe("0");
    await page.route("**/console/api/pricing/history?**", (route) =>
      route.fulfill({
        json: {
          items: [
            {
              id: "price-history",
              revision: mock.current().version,
              created_at: Date.now(),
              price: mock
                .current()
                .config.model_prices!.find(
                  (price) => price.provider_id === native.id,
                )!,
            },
          ],
        },
      }),
    );
    await page.getByRole("tab", { name: "Price history", exact: true }).click();
    await page
      .getByText(`Revision ${mock.current().version}`, { exact: false })
      .click();
    await expect(
      page.getByRole("columnheader", {
        name: `Cache write · ${short}`,
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("cell", { name: "0", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("tab", { name: "Rates & context", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Test pricing", exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Use Fast prices")).toHaveCount(
      format === "openai" ? 1 : 0,
    );
    await expect(
      dialog.getByLabel(`Cache write · ${short}`, { exact: true }),
    ).toBeVisible();
    const requestPromise = page.waitForRequest((request) =>
      request.url().endsWith("/pricing/preview"),
    );
    await dialog
      .getByRole("button", { name: "Calculate cost", exact: true })
      .click();
    const payload = (await requestPromise).postDataJSON();
    expect(payload.usage[`${field}_tokens`]).toBe(20000);
    expect(
      payload.usage[
        format === "openai" ? "cache_write_5m_tokens" : "cache_write_30m_tokens"
      ],
    ).toBeNull();
  });
}

test("AI Gateway exposes both formats and clears inactive calculator counters", async ({
  page,
}) => {
  await mockApi(page);
  await page.goto("/console/pricing");
  await expect(
    page
      .getByText("Optional OpenAI cache duration prices", { exact: true })
      .first(),
  ).toBeVisible();
  await expect(
    page
      .getByText("Optional Claude cache duration prices", { exact: true })
      .first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Test pricing", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Cache duration format", { exact: true }).click();
  await page.getByRole("option", { name: "Claude", exact: true }).click();
  await expect(
    dialog.getByLabel("Cache write · 30 minutes", { exact: true }),
  ).toHaveCount(0);
  await dialog
    .getByLabel("Cache write · 5 minutes", { exact: true })
    .fill("20000");
  await dialog.getByLabel("Cache write · 1 hour", { exact: true }).fill("0");
  const pending = page.waitForRequest((request) =>
    request.url().endsWith("/pricing/preview"),
  );
  await dialog
    .getByRole("button", { name: "Calculate cost", exact: true })
    .click();
  const payload = (await pending).postDataJSON();
  expect(payload.usage.cache_write_30m_tokens).toBeNull();
  expect(payload.usage.cache_write_12h_tokens).toBeNull();
  expect(payload.usage.cache_write_5m_tokens).toBe(20000);
});

test("AI Gateway calculator selects configured Claude prices and leaves OpenAI counters unknown", async ({
  page,
}) => {
  const initial = draftFixture();
  for (const tier of initial.config.model_prices![0].pricing!.tiers) {
    tier.cache_write_5m = "5";
    tier.cache_write_1h = "10";
  }
  await mockApi(page, initial);
  await page.goto("/console/pricing");
  await page.getByRole("button", { name: "Test pricing", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("combobox", {
      name: "Cache duration format",
      exact: true,
    }),
  ).toHaveText("Claude");
  await expect(
    dialog.getByLabel("Cache write · 5 minutes", { exact: true }),
  ).toHaveValue("20000");
  await expect(
    dialog.getByLabel("Cache write · 30 minutes", { exact: true }),
  ).toHaveCount(0);
  const pending = page.waitForRequest((request) =>
    request.url().endsWith("/pricing/preview"),
  );
  await dialog
    .getByRole("button", { name: "Calculate cost", exact: true })
    .click();
  const payload = (await pending).postDataJSON();
  expect(payload.usage.cache_write_5m_tokens).toBe(20000);
  expect(payload.usage.cache_write_30m_tokens).toBeNull();
  expect(payload.usage.cache_write_12h_tokens).toBeNull();
});

test("fresh pricing skips empty native providers and saves the first model price", async ({
  page,
}) => {
  const initial: ConfigurationView = draftFixture();
  initial.config.providers.unshift(newCodexProvider());
  initial.config.model_prices = [];
  const mock = await mockApi(page, initial);
  await page.goto("/console/pricing");
  await expect(
    page.getByRole("combobox", { name: "Provider", exact: true }),
  ).toContainText("example-provider");
  await expect(page.getByRole("button", { name: "Copy From" })).toBeDisabled();
  await expect(
    page.getByText("No other models have prices yet."),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Configure prices", exact: true })
    .click();
  for (const [label, value] of [
    ["Input", "2"],
    ["Output", "4"],
    ["Cache read", "0.5"],
    ["Cache write", "0"],
  ]) {
    await page.getByLabel(label, { exact: true }).fill(value);
  }
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect
    .poll(
      () =>
        mock
          .current()
          .config.model_prices?.find(
            (price) => price.provider_id === "example-provider",
          )?.pricing?.tiers[0].input,
    )
    .toBe("2");
  await page.goto(
    "/console/pricing?provider=removed-provider&model=removed-model",
  );
  await expect(page.getByLabel("Input", { exact: true })).toHaveValue("2");
});

test("an explicitly selected provider without models keeps the provider switcher", async ({
  page,
}) => {
  const initial: ConfigurationView = draftFixture();
  const native = newCodexProvider();
  initial.config.providers.unshift(native);
  await mockApi(page, initial);
  await page.goto(`/console/pricing?provider=${native.id}`);
  await expect(
    page.getByRole("combobox", { name: "Provider", exact: true }),
  ).toContainText("Codex");
  await expect(
    page.getByRole("link", { name: "Configure provider", exact: true }),
  ).toHaveAttribute("href", "/console/providers/codex");
  await page.getByRole("combobox", { name: "Provider", exact: true }).click();
  await page
    .getByRole("option", { name: "example-provider", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Save changes", exact: true }),
  ).toBeVisible();
});

test("an installation with no configured models provides a settings path", async ({
  page,
}) => {
  const initial: ConfigurationView = draftFixture();
  initial.config.providers = [newCodexProvider()];
  initial.config.model_prices = [];
  initial.config.api_keys = [];
  await mockApi(page, initial);
  await page.goto("/console/pricing");
  await expect(
    page.getByRole("combobox", { name: "Provider", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("link", { name: "Configure provider", exact: true })
    .click();
  await expect(page).toHaveURL(/\/console\/providers\/codex$/);
});
