import type { Locator, Page, Request } from "@playwright/test"

import { cleanupSession, sessionIDFromUrl } from "../actions"
import { test as base, expect } from "../fixtures"
import { promptSelector } from "../selectors"
import { sessionPath } from "../utils"

const MESSAGE = process.env.OPENCODE_E2E_MESSAGE ?? "Seeded for UI e2e"
const VIEWS = "[data-session-view]"

const test = base.extend<{ sessions: { id: string; title: string }[] }>({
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

    const sessions: { id: string; title: string }[] = []
    try {
      // Copy the local runner's real stored message without invoking any prompt or model API.
      for (const name of ["A", "B"]) {
        const session = await sdk.session.fork({ sessionID: seed.id }).then((result) => result.data)
        if (!session) throw new Error("Session fork did not return a session")
        const title = `e2e tabs ${name} ${session.id}`
        sessions.push({ id: session.id, title })
        await sdk.session.update({ sessionID: session.id, title })
      }
      await use(sessions)
    } finally {
      await Promise.all(sessions.map((session) => cleanupSession({ sdk, sessionID: session.id })))
    }
  },
})

async function open(page: Page, session: { id: string; title: string }) {
  await page.locator('[data-action="project-sessions"]').click()
  const overview = page.locator('[data-page="project-sessions"]')
  await expect(overview).toBeVisible()
  const link = overview.locator(`[data-session-id="${session.id}"] a[href]`)
  await expect(link).toHaveText(session.title)
  await link.click()
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(session.id)
}

async function view(page: Page, session: { id: string; title: string }) {
  const tab = page.getByRole("tablist", { name: "Session tabs", exact: true }).getByRole("tab", {
    name: session.title,
    exact: true,
  })
  await expect(tab).toHaveAttribute("aria-selected", "true")
  await expect(tab).toHaveAttribute("aria-controls", /^session-view-/)
  const root = page.locator(`${VIEWS}[id="${await tab.getAttribute("aria-controls")}"]`)
  const composer = root.locator(promptSelector)
  const timeline = root.locator("[data-session-timeline]")
  await expect(composer).toBeVisible()
  await expect(timeline.getByRole("log")).toContainText(MESSAGE)
  return { tab, root, composer, timeline }
}

async function retain(root: Locator) {
  const nodes = await Promise.all(
    [root, root.locator(promptSelector), root.locator("[data-session-timeline]")].map(async (locator) => {
      await expect(locator).toBeVisible()
      return { locator, node: await locator.elementHandle() }
    }),
  )
  // A matching selector or restored draft alone would also pass after a remount.
  return async () => {
    for (const entry of nodes) {
      expect(
        await entry.locator.evaluate((current, original) => current === original && current.isConnected, entry.node),
        `retained node must stay connected and identical: ${entry.locator}`,
      ).toBe(true)
    }
  }
}

type Frame = {
  time: number
  top: number
  offset: number
  y: number
  height: number
  content: number
  visible: boolean
  detached: number
  loading: number
}

async function frames(root: Locator, tab?: Locator) {
  // Arm before clicking: waiting for visibility first would miss a one-frame jump.
  const recording = await root.evaluateHandle((root) => {
    const viewport = root.querySelector<HTMLElement>('[data-session-timeline] [data-reverse="true"]')
    const message = root.querySelector<HTMLElement>('[data-message-id] [data-slot="user-message-text"]')
    const page = Array.from(root.children).find((node) => viewport && node.contains(viewport))
    if (!viewport || !message || !page) throw new Error("Missing session scroll geometry")
    const samples: Frame[] = []
    const start = performance.now()
    const events = { detached: 0, loading: 0 }
    // Suspense can detach and reinsert the same page entirely between RAFs.
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        events.detached += Array.from(record.removedNodes).filter((node) => node.contains(page)).length
        events.loading += Array.from(record.addedNodes).filter(
          (node) =>
            node instanceof Element &&
            (node.matches('[data-component="app-loading"]') || node.querySelector('[data-component="app-loading"]')),
        ).length
      }
    })
    observer.observe(root, { childList: true, subtree: true })
    observer.observe(root.parentElement!, { childList: true })
    let first: number | undefined
    return {
      stop: () => observer.disconnect(),
      done: new Promise<Frame[]>((resolve, reject) => {
        const sample = (time: number) => {
          const visible =
            root.getAttribute("data-active") === "true" &&
            viewport.clientHeight > 0 &&
            getComputedStyle(message).visibility === "visible"
          if (visible || first !== undefined) {
            first ??= time
            const bounds = viewport.getBoundingClientRect()
            samples.push({
              time: time - first,
              top: viewport.scrollTop,
              offset: message.getBoundingClientRect().top - bounds.top,
              y: bounds.top,
              height: viewport.clientHeight,
              content: viewport.scrollHeight,
              visible,
              ...events,
            })
            if (time - first >= 600) return resolve(samples)
          }
          if (time - start > 5_000) return reject(new Error("Session did not become visible while recording RAFs"))
          requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
      }),
    }
  })
  try {
    if (tab) await tab.click()
    return await recording.evaluate((recording) => recording.done)
  } finally {
    await recording.evaluate((recording) => recording.stop())
    await recording.dispose()
  }
}

function stable(samples: Frame[], expected = samples[0]) {
  expect(samples.length, "sample every visible RAF, not only the final position").toBeGreaterThan(10)
  expect(samples[0].time).toBe(0)
  expect(samples.at(-1)!.time).toBeGreaterThanOrEqual(600)
  expect(samples.at(-1)!.detached, "hot activation must never detach the retained session page").toBe(0)
  expect(samples.at(-1)!.loading, "hot activation must never insert the session-level loading fallback").toBe(0)
  expect(
    samples.every((sample) => sample.visible),
    "the hot view stays visible throughout activation",
  ).toBe(true)
  for (const key of ["top", "offset", "y", "height", "content"] as const) {
    expect(
      Math.max(...samples.map((sample) => Math.abs(sample[key] - expected[key]))),
      `${key} must stay within 1px of ${expected[key]} on every RAF: ${JSON.stringify(samples.map((sample) => [Math.round(sample.time), sample[key]]))}`,
    ).toBeLessThanOrEqual(1)
  }
}

for (const hash of [false, true]) {
  test(`hot session tabs do not slide at bottom or in history${hash ? " with a stale saved message hash" : ""}`, async ({
    page,
    sdk,
    sessions,
    gotoSession,
  }, info) => {
    const text = [MESSAGE, ...Array.from({ length: 100 }, (_, index) => `Settled history line ${index + 1}`)].join("\n")
    for (const session of sessions) {
      const messages = await sdk.session.messages({ sessionID: session.id }).then((result) => result.data)
      const part = messages?.flatMap((message) => message.parts).find((part) => part.type === "text")
      if (!part || part.type !== "text") throw new Error("Missing seeded text part")
      // Persist long content before mounting; no streaming, model calls or mocked geometry.
      await sdk.part.update({
        sessionID: session.id,
        messageID: part.messageID,
        partID: part.id,
        part: { ...part, text },
      })
    }

    await gotoSession(sessions[0].id)
    const a = await view(page, sessions[0])
    await open(page, sessions[1])
    const b = await view(page, sessions[1])
    const viewport = b.timeline.getByRole("region")
    await expect(b.timeline.locator('[data-slot="user-message-text"]')).toHaveText(text)
    await expect.poll(() => viewport.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeGreaterThan(1_000)
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    // Let initial rendering/resize observers settle before choosing either saved position.
    await expect
      .poll(async () => {
        const samples = await frames(b.root)
        return (
          Math.max(...samples.map((sample) => sample.content)) - Math.min(...samples.map((sample) => sample.content))
        )
      })
      .toBeLessThanOrEqual(1)

    const anchor = await b.timeline.locator("[data-message-anchor]").getAttribute("data-message-anchor")
    expect(anchor).toBeTruthy()
    if (hash) {
      await page.evaluate((anchor) => {
        const link = document.createElement("a")
        link.href = `#${anchor}`
        document.body.append(link)
        link.click()
        link.remove()
      }, anchor)
      await expect.poll(() => new URL(page.url()).hash).toBe(`#${anchor}`)
      await expect.poll(() => viewport.evaluate((node) => node.scrollTop)).toBeLessThan(-1_000)
      stable(await frames(b.root))
      // The public hash must resolve inside the view, never through the outer router's native ID lookup.
      expect(await page.evaluate((anchor) => document.getElementById(anchor!), anchor)).toBeNull()
    }

    await viewport.hover()
    await page.mouse.wheel(0, hash ? 400 : -400)
    await expect.poll(() => viewport.evaluate((node) => node.scrollTop)).toBeLessThan(-100)
    const history = await frames(b.root)
    stable(history)
    if (hash) {
      expect(new URL(page.url()).hash).toBe(`#${anchor}`)
      expect(history[0].offset, "the saved position must be away from the hash anchor").toBeLessThan(-100)
    }
    const second = await retain(b.root)

    await a.tab.click()
    await expect(a.composer).toBeVisible()
    await expect(a.timeline.locator('[data-slot="user-message-text"]')).toHaveText(text)
    const bottom = await frames(a.root)
    stable(bottom)
    expect(Math.abs(bottom[0].top), "A starts pinned to the column-reverse bottom").toBeLessThanOrEqual(1)
    expect(bottom[0].content - bottom[0].height).toBeGreaterThan(1_000)
    const first = await retain(a.root)

    const recordings: { current: typeof a; samples: Frame[] }[] = []
    for (const current of [b, a, b, a]) {
      const name = current === a ? "bottom" : "history"
      await expect(current.root).toBeHidden()
      const samples = await frames(current.root, current.tab)
      await info.attach(`${name}-${hash ? "hash" : "plain"}-frames`, {
        body: JSON.stringify({ expected: (current === a ? bottom : history)[0], samples }, null, 2),
        contentType: "application/json",
      })
      recordings.push({ current, samples })
      await expect.poll(() => sessionIDFromUrl(page.url())).toBe(sessions[current === a ? 0 : 1].id)
      expect(new URL(page.url()).hash).toBe(current === b && hash ? `#${anchor}` : "")
      await first()
      await second()
      await expect(page.locator(VIEWS)).toHaveCount(2)
    }
    for (const recording of recordings.toReversed()) {
      stable(recording.samples, (recording.current === a ? bottom : history)[0])
    }
  })
}

test("parent and subagent navigation stays in one root tab", async ({
  page,
  sdk,
  directory,
  sessions,
  gotoSession,
}) => {
  const child = await sdk.session
    .create({ parentID: sessions[0].id, title: `e2e subagent ${sessions[0].id}` })
    .then((result) => result.data)
  if (!child) throw new Error("Child session creation did not return a session")
  try {
    const messages = await sdk.session.messages({ sessionID: sessions[0].id }).then((result) => result.data)
    const message = messages?.find((message) => message.info.role === "user")
    if (message?.info.role !== "user") throw new Error("Missing seeded user message")
    // noReply stores a real message for the breadcrumb UI without starting an agent/model turn.
    await sdk.session.prompt({
      sessionID: child.id,
      agent: message.info.agent,
      model: message.info.model,
      noReply: true,
      parts: [{ type: "text", text: MESSAGE }],
    })

    await gotoSession(sessions[0].id)
    const a = await view(page, sessions[0])
    const root = await a.root.elementHandle()
    await open(page, sessions[1])
    const b = await view(page, sessions[1])
    await b.composer.fill("unrelated root draft")
    const retained = await retain(b.root)
    await a.tab.click()
    const tabs = page.getByRole("tablist", { name: "Session tabs", exact: true })
    const documents: string[] = []
    page.on("request", (request) => {
      if (request.resourceType() === "document") documents.push(request.url())
    })

    // Exercise the outer router's real anchor handling, not a page reload or a provider mock.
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
    await expect(a.root.getByRole("heading", { name: child.title, exact: true })).toBeVisible()
    await expect(a.tab).toHaveAttribute("aria-selected", "true")
    await expect(tabs.getByRole("tab")).toHaveText(sessions.map((session) => session.title))
    await expect(page.locator(VIEWS)).toHaveCount(2)
    expect(await a.root.evaluate((node, original) => node === original, root)).toBe(true)

    await b.tab.click()
    await expect(b.composer).toHaveText("unrelated root draft")
    await retained()
    await a.tab.click()
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(child.id)
    await a.root.getByRole("navigation", { name: "parent session", exact: true }).getByRole("link").click()
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(sessions[0].id)
    await expect(a.root.getByRole("heading", { name: sessions[0].title, exact: true })).toBeVisible()
    await expect(a.tab).toHaveAttribute("aria-selected", "true")
    await expect(tabs.getByRole("tab")).toHaveText(sessions.map((session) => session.title))
    await expect(page.locator(VIEWS)).toHaveCount(2)
    expect(await a.root.evaluate((node, original) => node === original, root)).toBe(true)
    await retained()
    expect(documents).toEqual([])
  } finally {
    await cleanupSession({ sdk, sessionID: child.id })
  }
})

test("session tabs keep the same roots, composers and timelines with independent drafts", async ({
  page,
  sessions,
  gotoSession,
}, info) => {
  const pending = new Set<Request>()
  const metadata = new Set<Request>()
  const requests: string[] = []
  page.on("request", (request) => {
    if (request.method() !== "GET") return
    const path = new URL(request.url()).pathname
    if (path === "/session" || path.startsWith("/research/project/")) metadata.add(request)
    if (!sessions.some((session) => path === `/session/${session.id}/message`)) return
    requests.push(request.url())
    pending.add(request)
  })
  const finish = (request: Request) => {
    pending.delete(request)
    metadata.delete(request)
  }
  page.on("requestfinished", finish)
  page.on("requestfailed", finish)
  const settle = async () => {
    await expect
      .poll(
        async () => {
          const count = requests.length
          // Drain the initial RAF/timer refresh as well as any in-flight response handlers.
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
          )
          return pending.size === 0 && metadata.size === 0 && requests.length === count
        },
        { message: "session messages and overview metadata settle across two animation frames" },
      )
      .toBe(true)
  }

  await gotoSession(sessions[0].id)
  const a = await view(page, sessions[0])
  await a.composer.fill("draft A")
  const first = await retain(a.root)
  await settle()
  const documents: string[] = []
  page.on("request", (request) => {
    if (request.resourceType() === "document") documents.push(request.url())
  })

  await open(page, sessions[1])
  const b = await view(page, sessions[1])
  await expect(b.composer).toHaveText("")
  await b.composer.fill("draft B")
  const second = await retain(b.root)
  await settle()
  for (const session of sessions) {
    expect(requests.some((url) => new URL(url).pathname === `/session/${session.id}/message`)).toBe(true)
  }
  const loaded = requests.length

  for (const current of [a, b, a, b]) {
    const other = current === a ? b : a
    await page.locator('[data-action="project-sessions"]').click()
    const overview = page.locator('[data-page="project-sessions"]')
    await expect(overview).toBeVisible()
    for (const session of sessions) {
      await expect(overview.locator(`[data-session-id="${session.id}"] a[href]`)).toHaveText(session.title)
    }
    await expect(page.locator(`${VIEWS}[data-active="true"]`)).toHaveCount(0)
    for (const retained of [a, b]) {
      await expect(retained.root).toBeHidden()
      await expect(retained.root).toHaveJSProperty("inert", true)
      await expect(retained.tab).toHaveAttribute("aria-selected", "false")
    }
    await settle()
    expect(requests.slice(loaded), "the overview must not refetch hot session messages").toEqual([])
    // Check while hidden, after panel metadata settles, so a remount on return cannot conceal lost DOM.
    await first()
    await second()
    await current.tab.click()
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(sessions[current === a ? 0 : 1].id)
    await expect(current.tab).toHaveAttribute("aria-selected", "true")
    await expect(current.root).toBeVisible()
    await expect(current.root).toHaveJSProperty("inert", false)
    await expect(other.tab).toHaveAttribute("aria-selected", "false")
    await expect(other.root).toBeHidden()
    await expect(other.root).toHaveAttribute("aria-hidden", "true")
    await expect(other.root).toHaveJSProperty("inert", true)
    await settle()
    expect(requests.slice(loaded), "overview to hot tab activation must not refetch A or B messages").toEqual([])
    await first()
    await second()
    await expect(a.composer).toHaveText("draft A")
    await expect(b.composer).toHaveText("draft B")
    await expect(page.locator(VIEWS)).toHaveCount(2)
    await expect(page.locator(`${VIEWS}[data-active="true"]`)).toHaveCount(1)
    await settle()
    expect(requests.slice(loaded), "hot tab activation must not refetch A or B messages").toEqual([])
  }

  await b.composer.fill("revised draft B")
  await a.tab.click()
  await expect(a.composer).toBeVisible()
  await expect(a.composer).toHaveText("draft A")
  await expect(b.composer).toHaveText("revised draft B")
  await first()
  await second()
  await settle()
  expect(requests.slice(loaded), "hot tab activation must not refetch A or B messages").toEqual([])
  expect(documents).toEqual([])
  await info.attach("session-tabs-desktop", { body: await page.screenshot(), contentType: "image/png" })
})

test("session tabs restore after reload and closing a background tab does not delete its session", async ({
  page,
  sdk,
  sessions,
  gotoSession,
}) => {
  await gotoSession(sessions[0].id)
  const a = await view(page, sessions[0])
  await a.composer.fill("persisted draft A")
  await open(page, sessions[1])
  const b = await view(page, sessions[1])
  await b.composer.fill("persisted draft B")
  const tabs = page.getByRole("tablist", { name: "Session tabs", exact: true })
  await expect(tabs.getByRole("tab")).toHaveText(sessions.map((session) => session.title))

  await page.reload()
  await expect(tabs.getByRole("tab")).toHaveText(sessions.map((session) => session.title))
  await expect.poll(() => sessionIDFromUrl(page.url())).toBe(sessions[1].id)
  await expect(b.tab).toHaveAttribute("aria-selected", "true")
  await expect(b.composer).toHaveText("persisted draft B")
  await a.tab.click()
  await expect(a.composer).toBeVisible()
  await expect(a.composer).toHaveText("persisted draft A")
  await b.tab.click()
  const retained = await retain(b.root)
  const href = page.url()

  await tabs.getByRole("button", { name: `Close ${sessions[0].title}`, exact: true }).click()
  await expect(a.tab).toHaveCount(0)
  await expect(a.root).toHaveCount(0)
  await expect(tabs.getByRole("tab")).toHaveText([sessions[1].title])
  await expect(page).toHaveURL(href)
  await expect(b.tab).toHaveAttribute("aria-selected", "true")
  await expect(b.composer).toHaveText("persisted draft B")
  await retained()
  for (const session of sessions) {
    const stored = await sdk.session.get({ sessionID: session.id }).then((result) => result.data)
    expect(stored?.id).toBe(session.id)
    expect(stored?.time.archived).toBeUndefined()
    const messages = await sdk.session.messages({ sessionID: session.id }).then((result) => result.data)
    expect(
      messages?.flatMap((message) => message.parts).some((part) => part.type === "text" && part.text === MESSAGE),
    ).toBe(true)
  }

  await page.reload()
  await expect(tabs.getByRole("tab")).toHaveText([sessions[1].title])
  await expect(b.composer).toBeVisible()
  await open(page, sessions[0])
  const reopened = await view(page, sessions[0])
  await expect(reopened.composer).toHaveText("persisted draft A")
  await expect(tabs.getByRole("tab")).toHaveCount(2)
})

test("session tabs retain at most six views and scroll without horizontal mobile body overflow", async ({
  page,
  sessions,
  gotoSession,
}) => {
  await gotoSession(sessions[0].id)
  const a = await view(page, sessions[0])
  await a.composer.fill("draft survives eviction")
  const original = await a.root.elementHandle()
  await open(page, sessions[1])
  const b = await view(page, sessions[1])
  const tabs = page.getByRole("tablist", { name: "Session tabs", exact: true })
  const bar = page.locator('[data-component="session-tabs"]')

  // Five unsent draft tabs plus the two real sessions exercise the six-view LRU limit.
  for (const count of [3, 4, 5, 6, 7]) {
    await bar.getByRole("button", { name: "New session tab", exact: true }).click()
    await expect(tabs.getByRole("tab")).toHaveCount(count)
    await expect(page.locator(VIEWS)).toHaveCount(Math.min(count, 6))
    await expect(page.locator(`${VIEWS}[data-active="true"]`).locator(promptSelector)).toBeVisible()
  }
  await expect(a.root).toHaveCount(0)
  await expect(a.tab).toBeVisible()
  expect(await original?.evaluate((node) => node.isConnected)).toBe(false)

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 })
    await expect.poll(() => tabs.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true)
    for (const tab of [tabs.getByRole("tab").last(), a.tab]) {
      await tab.click()
      await expect(tab).toHaveAttribute("aria-selected", "true")
      await expect(tab).toBeInViewport()
      await expect(page.locator(`${VIEWS}[data-active="true"]`).locator(promptSelector)).toBeVisible()
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) -
              document.documentElement.clientWidth,
          ),
        )
        .toBeLessThanOrEqual(1)
      expect(await page.evaluate(() => window.scrollX)).toBe(0)
    }
  }
  await expect(a.composer).toHaveText("draft survives eviction")
  await expect(a.timeline.getByRole("log")).toContainText(MESSAGE)
  expect(await a.root.evaluate((node, previous) => node === previous, original)).toBe(false)
  await expect(b.root).toHaveCount(0)
  await expect(tabs.getByRole("tab")).toHaveCount(7)
  await expect(page.locator(VIEWS)).toHaveCount(6)
})
