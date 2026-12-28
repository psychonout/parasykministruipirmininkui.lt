import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import worker from "../src/index.js";

// Uses the installed Chrome, so there is no browser download locally or in CI.
test.use({ channel: "chrome", locale: "lt-LT" });

const LETTER = `[Vardas Pavardė]
[Adresas]
[El. paštas, telefonas]

PRAŠYMAS DĖL VIEŠOJO TRANSPORTO

[Data], [Vieta]

Gerbiamasis Ministre Pirmininke,

Trūksta autobusų [gyvenvietės pavadinimas] & aplink.

Pagarbiai
[Vardas Pavardė]`;

const realFetch = globalThis.fetch;
let upstream;
test.beforeEach(() => {
  upstream = [];
  globalThis.fetch = async (url, init) => {
    upstream.push({ url, body: JSON.parse(init.body) });
    return Response.json({ message: { content: LETTER } });
  };
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const env = (over) => ({
  OLLAMA_API_KEY: "test",
  OLLAMA_MODEL: "test",
  MINISTER_GENDERS: { svietimo: "f" },
  LIMITER: { limit: async () => ({ success: true }) },
  ...over,
});
const generate = (body, over) =>
  worker.fetch(new Request("https://site.test/api/generate", { method: "POST", body: JSON.stringify(body) }), env(over));

test.describe("worker", () => {
  test("rejects bad input without calling the model", async () => {
    for (const body of [{}, { question: "  " }, { question: "a".repeat(2001) }, { question: "a", minister: "toString" }]) {
      expect((await generate(body)).status).toBe(400);
    }
    expect(upstream).toHaveLength(0);
  });

  test("fails closed on the rate limit", async () => {
    expect((await generate({ question: "a" }, { LIMITER: undefined })).status).toBe(503);
    expect((await generate({ question: "a" }, { LIMITER: { limit: async () => ({ success: false }) } })).status).toBe(429);
    expect(upstream).toHaveLength(0);
  });

  test("hides upstream errors", async () => {
    globalThis.fetch = async () => new Response("secret detail", { status: 401 });
    const res = await generate({ question: "a" });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("secret detail");
  });

  test("addresses ministers by gender", async () => {
    const list = await (await worker.fetch(new Request("https://site.test/api/ministers"), env())).json();
    expect(list.find((m) => m.id === "svietimo").dative).toBe("švietimo, mokslo ir sporto ministrei");
    expect(list.find((m) => m.id === "pm").dative).toBe("Ministrui Pirmininkui");
    expect(list.every((m) => m.email)).toBe(true);
  });
});

const openLetter = async (page) => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.host !== "site.test") return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.fulfill({ contentType: "text/html", body: html });
    const res = await worker.fetch(new Request(req.url(), { method: req.method(), body: req.postData() }), env());
    return route.fulfill({ status: res.status, contentType: "application/json", body: await res.text() });
  });
  await page.goto("https://site.test/");
  await expect(page.locator("#minister option")).not.toHaveCount(1);
  await page.fill("#question", "Kur autobusai?");
  await page.click("#submit");
  await expect(page.locator("#output")).toBeVisible();
};
const query = async (page, id) => new URL(await page.locator(id).getAttribute("href")).searchParams;

test.describe("letter", () => {
  test.beforeEach(({ page }) => openLetter(page));

  test("fills brackets while typing and restores them when cleared", async ({ page }) => {
    const letter = page.locator("#result");
    await page.fill("#sender-name", "Ona Onaitė");
    await page.fill("#sender-email", "ona@example.com");
    await page.fill("#sender-phone", "+370 600 00000");
    await expect(letter).toContainText("ona@example.com, +370 600 00000");
    await expect(letter.getByText("Ona Onaitė")).toHaveCount(2);
    await expect(letter).not.toContainText("[Data]");
    await page.fill("#sender-name", "");
    await expect(letter.getByText("[Vardas Pavardė]")).toHaveCount(2);
  });

  test("keeps manual edits and highlights every unfilled bracket", async ({ page }) => {
    const invented = page.locator(".slot", { hasText: "[gyvenvietės pavadinimas]" });
    await expect(invented).toHaveClass(/empty/);
    await invented.selectText();
    await page.keyboard.type("Rudaminoje");
    await page.fill("#sender-name", "Ona Onaitė");
    await page.locator(".slot").first().selectText();
    await page.keyboard.type("Ona O.");
    await page.fill("#sender-town", "Vilnius");
    await expect(page.locator("#result")).toContainText("autobusų Rudaminoje & aplink");
    await expect(page.locator(".slot").first()).toHaveText("Ona O.");
    await expect(page.locator(".slot.empty", { hasText: "Rudaminoje" })).toHaveCount(0);
  });

  test("send links carry the current letter", async ({ page }) => {
    await page.fill("#sender-name", "Ona Onaitė");
    for (const [id, subject] of [["#gmail", "su"], ["#outlook", "subject"], ["#yahoo", "subject"], ["#mailto", "subject"]]) {
      const q = await query(page, id);
      expect(q.get(subject)).toBe("PRAŠYMAS DĖL VIEŠOJO TRANSPORTO");
      expect(q.get("body")).toMatch(/^Ona Onaitė\r\n/);
      expect(q.get("body")).toMatch(/& aplink\.\r\n\r\nPagarbiai\r\nOna Onaitė$/);
      expect(await page.locator(id).getAttribute("href")).toContain("lrvkanceliarija%40lrv.lt");
    }
  });

  test("never sends sender details to the server", async ({ page }) => {
    const sent = [];
    page.on("request", (r) => sent.push(r.url() + (r.postData() ?? "")));
    await page.fill("#sender-name", "Ona Onaitė");
    await page.click("#submit");
    await expect(page.locator("#submit")).toBeEnabled();
    expect(upstream).toHaveLength(2);
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.stringify([sent, upstream])).not.toContain("Onaitė");
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 375, height: 700 }, isMobile: true, hasTouch: true, userAgent: "iPhone" });

  test("shows mail app buttons instead of webmail and does not overflow", async ({ page }) => {
    await openLetter(page);
    await expect(page.locator("#mailto-touch")).toBeVisible();
    await expect(page.locator("#gmail-app")).toBeVisible();
    await expect(page.locator("#gmail")).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  });
});
