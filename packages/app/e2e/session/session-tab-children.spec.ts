import type { Page } from "@playwright/test"

import { cleanupSession, sessionIDFromUrl, waitSlug } from "../actions"
import { test as base, expect } from "../fixtures"
import { promptSelector, sessionControlNoticeSelector } from "../selectors"

type Session = { id: string; title: string; parentID?: string }

const MESSAGE = process.env.OPENCODE_E2E_MESSAGE ?? "Seeded for UI e2e"
const VIEWS = "[data-session-view]"

const test = base.extend<{ sessions: Session[] }>({
  sessions: async ({ sdk }, use) => {
    const title = process.env.OPENCODE_E2E_SESSION_TITLE ?? "E2E Session"
    const seed = await sdk.session
      .list({ search: title, roots: true })
      .then((result) => result.data?.find((session) => session.title === title))
    if (!seed) throw new Error("Missing seeded session; run this spec with bun run test:e2e:local")
    const messages = await sdk.session.messages({ sessionID: seed.id }).then((result) => result.data)
    expect(
      messages?.flatMap((message) => message.parts).some((part) => part.type === "text" && part.text === MESSAGE),
    ).toBe(true)

    const sessions: Session[] = []
    try {
      for (const name of ["root", "child", "grandchild", "other"]) {
        const parent = name === "child" ? sessions[0] : name === "grandchild" ? sessions[1] : undefined
        const title = `e2e tab ${name} ${crypto.randomUUID()}`
        const session = await (
          parent ? sdk.session.create({ parentID: parent.id, title }) : sdk.session.fork({ sessionID: seed.id })
        ).then((result) => result.data)
        if (!session) throw new Error(`Failed to create ${name} session`)
        sessions.push({ id: session.id, title, parentID: parent?.id })
        if (!parent) await sdk.session.update({ sessionID: session.id, title })
        expect(session.parentID).toBe(parent?.id)
      }
      await use(sessions)
    } finally {
      // Descendants are cleaned first so root deletion cannot race their cleanup.
      for (const session of sessions.toReversed()) await cleanupSession({ sdk, sessionID: session.id })
    }
  },
})

async function open(page: Page, session: Session) {
  await page.locator('[data-action="project-sessions"]').click()
  const overview = page.locator('[data-page="project-sessions"]')
  await expect(overview).toBeVisible()
  const link = overview.locator(`[data-session-id="${session.id}"] a[href]`)
  await expect(link).toHaveText(session.title)
  await link.click()
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(session.id)
}

async function navigate(page: Page, session: Session) {
  const slug = await waitSlug(page)
  // A plain anchor exercises the outer Router's native click handler, not history injection.
  await page.evaluate(
    ({ slug, id }) => {
      const link = document.createElement("a")
      link.href = `/${slug}/session/${id}`
      link.textContent = "Open linked session"
      link.dataset.e2eSessionLink = ""
      link.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;background:white;color:black"
      document.body.append(link)
    },
    { slug, id: session.id },
  )
  const link = page.locator("a[data-e2e-session-link]")
  try {
    await link.click()
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(session.id)
  } finally {
    await link.evaluateAll((links) => links.forEach((link) => link.remove()))
  }
}

async function owner(page: Page, session: Session) {
  const tab = page
    .getByRole("tablist", { name: "Session tabs", exact: true })
    .getByRole("tab", { name: session.title, exact: true })
  await expect(tab).toHaveAttribute("aria-selected", "true")
  await expect(tab).toHaveAttribute("id", /^session-tab-/)
  await expect(tab).toHaveAttribute("aria-controls", /^session-view-/)
  const id = (await tab.getAttribute("id"))!
  const controls = (await tab.getAttribute("aria-controls"))!
  const panel = page.locator(`${VIEWS}[id="${controls}"]`)
  await expect(panel).toBeVisible()
  await expect(panel).toHaveAttribute("aria-labelledby", id)
  return { tab, panel, id, controls }
}

test("child and grandchild navigation keep the root tab and its mounted owner", async ({
  page,
  sdk,
  sessions,
  gotoSession,
}) => {
  const [root, child, grandchild, other] = sessions
  // Stored user messages expose the real breadcrumb without starting a model response.
  for (const session of [child, grandchild]) {
    await sdk.session.prompt({
      sessionID: session.id,
      noReply: true,
      parts: [{ type: "text", text: session.title }],
    })
  }

  await gotoSession(root.id)
  const a = await owner(page, root)
  await expect(a.panel.getByRole("log")).toContainText(MESSAGE)
  const node = await a.panel.elementHandle()
  const tabs = page.getByRole("tablist", { name: "Session tabs", exact: true })
  const documents: string[] = []
  const errors: string[] = []
  page.on("request", (request) => {
    if (request.resourceType() === "document") documents.push(request.url())
  })
  page.on("pageerror", (error) => errors.push(error.message))

  const check = async (session: Session, count = 1) => {
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(session.id)
    await expect(tabs.getByRole("tab")).toHaveText(count === 1 ? [root.title] : [root.title, other.title])
    await expect(a.tab).toHaveAttribute("id", a.id)
    await expect(a.tab).toHaveAttribute("aria-controls", a.controls)
    await expect(a.tab).toHaveAttribute("aria-selected", "true")
    await expect(a.panel).toBeVisible()
    await expect(a.panel).toHaveJSProperty("inert", false)
    await expect(page.locator(VIEWS)).toHaveCount(count)
    await expect(page.locator(`${VIEWS}[data-active="true"]`)).toHaveCount(1)
    expect(await a.panel.evaluate((current, original) => current === original && current.isConnected, node)).toBe(true)
  }
  const parent = (session: Session) =>
    a.panel.getByRole("navigation", { name: "parent session", exact: true }).getByRole("link", {
      name: session.title,
      exact: true,
    })

  await check(root)
  for (const [session, controller] of [
    [child, root],
    [grandchild, child],
  ]) {
    await navigate(page, session)
    await expect(a.panel.locator(sessionControlNoticeSelector)).toContainText(`Controlled by ${controller.title}.`)
    await expect(a.panel.locator(promptSelector)).toHaveCount(0)
    await expect(a.panel.getByRole("log")).toContainText(session.title)
    await expect(parent(controller)).toBeVisible()
    await check(session)
  }

  await expect(parent(child)).toHaveAttribute("href", `/${await waitSlug(page)}/session/${child.id}`)
  await parent(child).click()
  await check(child)
  await expect(a.panel.getByRole("log")).toContainText(child.title)
  await expect(parent(root)).toHaveAttribute("href", `/${await waitSlug(page)}/session/${root.id}`)
  await parent(root).click()
  await check(root)
  await expect(a.panel.locator(promptSelector)).toBeVisible()
  await expect(a.panel.getByRole("log")).toContainText(MESSAGE)

  await navigate(page, child)
  await check(child)
  await open(page, other)
  const b = await owner(page, other)
  const previous = await b.panel.elementHandle()
  expect(b.controls).not.toBe(a.controls)
  await expect(tabs.getByRole("tab")).toHaveText([root.title, other.title])
  await expect(a.panel).toBeHidden()
  await expect(a.panel).toHaveJSProperty("inert", true)
  expect(await a.panel.evaluate((current, original) => current === original && current.isConnected, node)).toBe(true)

  await a.tab.click()
  await check(child, 2)
  await expect(a.panel.locator(sessionControlNoticeSelector)).toContainText(`Controlled by ${root.title}.`)
  await expect(b.panel).toBeHidden()
  await expect(b.panel).toHaveJSProperty("inert", true)
  expect(await b.panel.evaluate((current, original) => current === original && current.isConnected, previous)).toBe(
    true,
  )
  expect(documents).toEqual([])
  expect(errors).toEqual([])
})

test("reloading an empty child restores one root tab and closing it does not delete the session tree", async ({
  page,
  sdk,
  sessions,
  gotoSession,
}) => {
  const [root, child, grandchild, other] = sessions
  await gotoSession(root.id)
  const a = await owner(page, root)
  const tabs = page.getByRole("tablist", { name: "Session tabs", exact: true })
  await navigate(page, child)
  // Empty controlled children have no timeline or editable composer to wait for.
  await expect(a.panel.locator(sessionControlNoticeSelector)).toContainText(`Controlled by ${root.title}.`)
  await expect(a.panel.locator(promptSelector)).toHaveCount(0)
  await expect(tabs.getByRole("tab")).toHaveText([root.title])
  await expect(a.tab).toHaveAttribute("aria-controls", a.controls)

  await page.reload()
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(child.id)
  await expect(tabs.getByRole("tab")).toHaveText([root.title])
  await expect(a.tab).toHaveAttribute("id", a.id)
  await expect(a.tab).toHaveAttribute("aria-controls", a.controls)
  await expect(a.tab).toHaveAttribute("aria-selected", "true")
  await expect(page.locator(VIEWS)).toHaveCount(1)
  await expect(a.panel.locator(sessionControlNoticeSelector)).toContainText(`Controlled by ${root.title}.`)
  await expect(a.panel.locator(promptSelector)).toHaveCount(0)

  await open(page, other)
  const b = await owner(page, other)
  const node = await b.panel.elementHandle()
  await a.tab.click()
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(child.id)
  await expect(a.panel.locator(sessionControlNoticeSelector)).toContainText(`Controlled by ${root.title}.`)
  await expect(tabs.getByRole("tab")).toHaveText([root.title, other.title])
  await tabs.getByRole("button", { name: `Close ${root.title}`, exact: true }).click()

  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(other.id)
  await expect(tabs.getByRole("tab")).toHaveText([other.title])
  await expect(a.tab).toHaveCount(0)
  await expect(a.panel).toHaveCount(0)
  await expect(page.locator(VIEWS)).toHaveCount(1)
  await expect(b.tab).toHaveAttribute("aria-controls", b.controls)
  await expect(b.tab).toHaveAttribute("aria-selected", "true")
  await expect(b.panel.locator(promptSelector)).toBeVisible()
  expect(await b.panel.evaluate((current, original) => current === original && current.isConnected, node)).toBe(true)
  for (const session of sessions) {
    const stored = await sdk.session.get({ sessionID: session.id }).then((result) => result.data)
    expect(stored?.id).toBe(session.id)
    expect(stored?.title).toBe(session.title)
    expect(stored?.parentID).toBe(session.parentID)
    expect(stored?.time.archived).toBeUndefined()
  }
  const messages = await sdk.session.messages({ sessionID: root.id }).then((result) => result.data)
  expect(
    messages?.flatMap((message) => message.parts).some((part) => part.type === "text" && part.text === MESSAGE),
  ).toBe(true)
  for (const session of [child, grandchild]) {
    expect(await sdk.session.messages({ sessionID: session.id }).then((result) => result.data)).toEqual([])
  }

  await page.reload()
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(other.id)
  await expect(tabs.getByRole("tab")).toHaveText([other.title])
  await expect(b.panel.locator(promptSelector)).toBeVisible()
})
