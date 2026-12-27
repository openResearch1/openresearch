import type { Locator, Page } from "@playwright/test"

import type { Model, ProviderListResponse, Session } from "@opencode-ai/sdk/v2/client"

import { cleanupSession, clickListItem, sessionIDFromUrl } from "../actions"
import { test as base, expect } from "../fixtures"
import { promptSelector, sessionControlNoticeSelector } from "../selectors"
import { sessionPath } from "../utils"

const VIEWS = "[data-session-view]"
const VARIANT = '[data-slot="select-select-trigger"]'
const TURN = /\/session\/[^/]+\/(message|prompt_async|command|shell|remote_task)(?:\?|$)/
const PROMPT = /\/session\/[^/]+\/prompt_async(?:\?|$)/
const CATALOG = {
  all: [
    {
      id: "opencode",
      name: "OpenCode",
      source: "api",
      env: [],
      models: Object.fromEntries(
        ["A", "B"].map((name) => {
          const id = `e2e-model-${name.toLowerCase()}`
          return [
            id,
            {
              id,
              providerID: "opencode",
              name: `Test Model ${name}`,
              family: id,
              api: { id, url: "https://models.invalid/v1", npm: "@ai-sdk/openai-compatible" },
              capabilities: {
                temperature: true,
                reasoning: true,
                attachment: false,
                toolcall: true,
                input: { text: true, audio: false, image: false, video: false, pdf: false },
                output: { text: true, audio: false, image: false, video: false, pdf: false },
                interleaved: false,
              },
              // A connected paid catalog exercises the real ModelSelectorPopover, not the unpaid upsell.
              cost: { input: 1, output: 1, cache: { read: 0, write: 0 } },
              limit: { context: 128_000, output: 8_192 },
              status: "active",
              options: {},
              headers: {},
              release_date: new Date().toISOString().slice(0, 10),
              variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } },
            } satisfies Model,
          ]
        }),
      ),
    },
  ],
  default: { opencode: "e2e-model-a" },
  connected: ["opencode"],
} satisfies ProviderListResponse

const test = base.extend<{ sessions: Session[] }>({
  sessions: async ({ sdk }, use) => {
    const sessions: Session[] = []
    try {
      for (const name of ["A", "B"]) {
        const session = await sdk.session
          .create({ title: `e2e models ${name} ${crypto.randomUUID()}` })
          .then((result) => result.data)
        if (!session) throw new Error("Session creation did not return a session")
        sessions.push(session)
      }
      await use(sessions)
    } finally {
      for (const session of sessions.toReversed()) await cleanupSession({ sdk, sessionID: session.id })
    }
  },
})

test.beforeEach(async ({ page }) => {
  // Fixture only the API catalog; ModelsProvider, LocalProvider, storage and selectors stay real.
  await page.route(/\/provider(?:\?|$)/, (route) => route.fulfill({ json: CATALOG }))
  await page.route(TURN, async (route) => {
    if (route.request().method() !== "POST") return route.continue()
    await route.abort()
    throw new Error(`Unexpected model-triggering request: ${route.request().url()}`)
  })
})

async function view(page: Page) {
  const selected = page.getByRole("tablist", { name: "Session tabs", exact: true }).locator('[aria-selected="true"]')
  await expect(selected).toHaveAttribute("aria-controls", /^session-view-/)
  const id = await selected.getAttribute("aria-controls")
  const tab = page.getByRole("tablist", { name: "Session tabs", exact: true }).locator(`[aria-controls="${id}"]`)
  const root = page.locator(`${VIEWS}[id="${id}"]`)
  await expect(root.locator(promptSelector)).toBeVisible()
  return { tab, root }
}

async function open(page: Page, session: Session) {
  await page.locator('[data-action="project-sessions"]').click()
  const overview = page.locator('[data-page="project-sessions"]')
  await expect(overview).toBeVisible()
  const link = overview.locator(`[data-session-id="${session.id}"] a[href]`)
  await expect(link).toHaveText(session.title)
  await link.click()
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(session.id)
  return view(page)
}

async function selection(root: Locator, name: "A" | "B", variant: "Default" | "low" | "high") {
  await expect(root.getByRole("button", { name: `Test Model ${name}`, exact: true })).toBeVisible()
  await expect(root.locator(VARIANT).filter({ hasText: /^(Default|low|high)$/ })).toHaveText(variant)
}

async function select(page: Page, root: Locator, name: "A" | "B", variant: "low" | "high") {
  await root.getByRole("button", { name: /^Test Model [AB]$/ }).click()
  const picker = page.getByRole("dialog", { name: "Select model", exact: true })
  await expect(picker).toBeVisible()
  await picker.getByRole("textbox").fill(`Test Model ${name}`)
  await clickListItem(picker, { key: `opencode:e2e-model-${name.toLowerCase()}` })
  await expect(picker).toHaveCount(0)
  await root
    .locator(VARIANT)
    .filter({ hasText: /^(Default|low|high)$/ })
    .click()
  const dropdown = page.locator('[data-component="select-content"]')
  await expect(dropdown.getByRole("option", { name: "low", exact: true })).toBeVisible()
  await expect(dropdown.getByRole("option", { name: "high", exact: true })).toBeVisible()
  await dropdown.getByRole("option", { name: variant, exact: true }).click()
  await expect(dropdown).toHaveCount(0)
  await selection(root, name, variant)
}

test("session tabs isolate variants of the same model and different model selections", async ({
  page,
  sessions,
  gotoSession,
}) => {
  await gotoSession(sessions[0].id)
  const a = await view(page)
  await select(page, a.root, "A", "high")
  const b = await open(page, sessions[1])
  await select(page, b.root, "A", "low")

  for (const current of [a, b, a, b]) {
    await current.tab.click()
    await selection(current.root, "A", current === a ? "high" : "low")
  }

  await select(page, b.root, "B", "low")
  await a.tab.click()
  await selection(a.root, "A", "high")
  await b.tab.click()
  await selection(b.root, "B", "low")
})

test("an untouched tab keeps its fallback when another tab changes global recents", async ({
  page,
  sessions,
  gotoSession,
}) => {
  await gotoSession(sessions[0].id)
  const a = await view(page)
  await selection(a.root, "A", "Default")
  const b = await open(page, sessions[1])
  await select(page, b.root, "B", "low")
  await expect
    .poll(() =>
      page.evaluate(() => {
        const stored = JSON.parse(localStorage.getItem("opencode.global.dat:model") ?? "{}")
        return { recent: stored.recent?.[0], variant: stored.variant ?? {} }
      }),
    )
    .toEqual({ recent: { providerID: "opencode", modelID: "e2e-model-b" }, variant: {} })

  await a.tab.click()
  await selection(a.root, "A", "Default")
  await b.tab.click()
  await selection(b.root, "B", "low")
  await page.reload()
  await selection(b.root, "B", "low")
  await a.tab.click()
  await selection(a.root, "A", "Default")
})

test("model and variant selections survive six-view eviction and reload", async ({ page, sessions, gotoSession }) => {
  await gotoSession(sessions[0].id)
  const a = await view(page)
  await select(page, a.root, "A", "high")
  const b = await open(page, sessions[1])
  await select(page, b.root, "B", "low")
  const original = await a.root.elementHandle()
  const tabs = page.getByRole("tablist", { name: "Session tabs", exact: true })

  for (const count of [3, 4, 5, 6, 7, 8]) {
    await page.getByRole("button", { name: "New session tab", exact: true }).click()
    await expect(tabs.getByRole("tab")).toHaveCount(count)
    await expect(page.locator(VIEWS)).toHaveCount(Math.min(count, 6))
    await expect(page.locator(`${VIEWS}[data-active="true"]`).locator(promptSelector)).toBeVisible()
  }
  await expect(a.root).toHaveCount(0)
  await expect(b.root).toHaveCount(0)
  expect(await original?.evaluate((node) => node.isConnected)).toBe(false)

  await a.tab.click()
  await selection(a.root, "A", "high")
  expect(await a.root.evaluate((node, previous) => node === previous, original)).toBe(false)
  await b.tab.click()
  await selection(b.root, "B", "low")
  await page.reload()
  await expect(tabs.getByRole("tab")).toHaveCount(8)
  await selection(b.root, "B", "low")
  await a.tab.click()
  await selection(a.root, "A", "high")
})

test("two draft tabs keep independent variants through real session creation and promotion", async ({
  page,
  sdk,
  sessions,
  gotoSession,
}) => {
  // Accept only the prompt transport; POST /session and tab promotion still run normally.
  await page.route(PROMPT, (route) => route.fulfill({ status: 204, body: "" }))
  await gotoSession()
  const a = await view(page)
  await select(page, a.root, "A", "high")
  await page.getByRole("button", { name: "New session tab", exact: true }).click()
  const b = await view(page)
  await select(page, b.root, "A", "low")
  await a.tab.click()
  await selection(a.root, "A", "high")
  await page.reload()
  await selection(a.root, "A", "high")

  for (const [current, variant] of [
    [a, "high"],
    [b, "low"],
  ] as const) {
    await current.tab.click()
    await selection(current.root, "A", variant)
    const id = await current.tab.getAttribute("aria-controls")
    const request = page.waitForRequest((request) => request.method() === "POST" && PROMPT.test(request.url()))
    const response = page.waitForResponse(
      (response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/session",
    )
    await current.root.locator(promptSelector).fill(`test promotion ${variant}`)
    await current.root.locator(promptSelector).press("Enter")
    const created: Session = await (await response).json()
    sessions.push(created)
    expect(created.id).toBeTruthy()
    const sent = await request
    expect(new URL(sent.url()).pathname).toBe(`/session/${created.id}/prompt_async`)
    expect(sent.postDataJSON()).toMatchObject({
      model: { providerID: "opencode", modelID: "e2e-model-a" },
      variant,
      parts: [expect.objectContaining({ type: "text", text: `test promotion ${variant}` })],
    })
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(created.id)
    await expect(current.tab).toHaveAttribute("aria-controls", id!)
    await expect(current.tab).toHaveAttribute("aria-selected", "true")
    await expect(page.getByRole("tablist", { name: "Session tabs", exact: true }).getByRole("tab")).toHaveCount(2)
    await selection(current.root, "A", variant)
    expect(await sdk.session.get({ sessionID: created.id }).then((result) => result.data?.id)).toBe(created.id)
  }

  await page.reload()
  await selection(b.root, "A", "low")
  await a.tab.click()
  await selection(a.root, "A", "high")
})

test("a root keeps its tab selection when visiting a read-only subagent without changing another root", async ({
  page,
  sdk,
  directory,
  sessions,
  gotoSession,
}) => {
  const child = await sdk.session
    .create({ parentID: sessions[0].id, title: `e2e model subagent ${crypto.randomUUID()}` })
    .then((result) => result.data)
  if (!child) throw new Error("Subagent session creation did not return a session")
  sessions.push(child)
  await gotoSession(sessions[0].id)
  const a = await view(page)
  await select(page, a.root, "A", "high")
  const b = await open(page, sessions[1])
  await select(page, b.root, "B", "low")
  await a.tab.click()

  // Use the real router's anchor handling without reloading or reaching into tab providers.
  await page.evaluate(
    (href) => {
      const link = document.createElement("a")
      link.href = href
      document.body.append(link)
      link.click()
      link.remove()
    },
    sessionPath(directory, child.id),
  )
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(child.id)
  await expect(a.tab).toHaveAttribute("aria-selected", "true")
  await expect(page.getByRole("tablist", { name: "Session tabs", exact: true }).getByRole("tab")).toHaveCount(2)
  const notice = a.root.locator(sessionControlNoticeSelector)
  await expect(notice).toContainText(`Controlled by ${sessions[0].title}.`)
  await expect(a.root.locator(promptSelector)).toHaveCount(0)
  await b.tab.click()
  await selection(b.root, "B", "low")
  await a.tab.click()
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(child.id)
  await notice.getByRole("button", { name: "Open controller", exact: true }).click()
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(sessions[0].id)
  await expect(a.tab).toHaveAttribute("aria-selected", "true")
  await expect(page.getByRole("tablist", { name: "Session tabs", exact: true }).getByRole("tab")).toHaveCount(2)
  await selection(a.root, "A", "high")
  await b.tab.click()
  await selection(b.root, "B", "low")
})
