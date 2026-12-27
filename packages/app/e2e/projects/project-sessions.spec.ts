import { execFileSync } from "node:child_process"
import { writeFile } from "node:fs/promises"
import path from "node:path"

import type { Page } from "@playwright/test"

import { closeDialog, seedProjects, sessionIDFromUrl, withSession } from "../actions"
import { test, expect } from "../fixtures"
import { promptSelector } from "../selectors"
import { createSdk, dirSlug, modKey, sessionPath } from "../utils"

const overview = '[data-page="project-sessions"]'
const header = '[data-component="web-titlebar"]'

test.beforeEach(async ({ page }) => {
  // Browsing and creating unsent tabs must never start a model turn.
  await page.route(/\/session\/[^/]+\/(message|prompt_async|command|shell)(?:\?|$)/, async (route) => {
    if (route.request().method() !== "POST") return route.continue()
    await route.abort()
    throw new Error(`Unexpected model-triggering request: ${route.request().url()}`)
  })
})

async function geometry(page: Page) {
  await expect(page.locator(header)).toHaveCount(1)
  await expect(page.locator('[data-component^="sidebar-nav"], [data-action="project-switch"]')).toHaveCount(0)
  await expect(page.getByRole("navigation", { name: "Projects and sessions", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: /toggle sidebar/i })).toHaveCount(0)
  await expect
    .configure({ soft: true })
    .poll(
      () =>
        page.locator(header).evaluate((node) => {
          const bounds = node.getBoundingClientRect()
          const main = document.querySelector("main")!.getBoundingClientRect()
          const tabs = node.querySelector('[data-component="session-tabs"]')!.getBoundingClientRect()
          return {
            height: bounds.height,
            y: bounds.y,
            x: main.x,
            width: main.width,
            top: main.y,
            row: tabs.top >= bounds.top && tabs.bottom <= bounds.bottom,
            overflow: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - window.innerWidth,
          }
        }),
      { timeout: 2_000, message: "the web shell has no sidebar offset or second header row" },
    )
    .toEqual({ height: 40, y: 0, x: 0, width: page.viewportSize()!.width, top: 40, row: true, overflow: 0 })
  expect(await page.evaluate(() => window.scrollX)).toBe(0)
}

test("root and project sessions use one full-width header on desktop and narrow mobile", async ({
  page,
  sdk,
  directory,
  slug,
}, info) => {
  await seedProjects(page, { directory })
  await withSession(sdk, `e2e overview layout ${crypto.randomUUID()}`, async (session) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto("/")
    await expect(page.locator(overview)).toBeVisible()
    await expect.poll(() => new URL(page.url()).pathname).toBe("/")
    await geometry(page)
    await expect(page.locator(overview).getByRole("searchbox", { name: "Search sessions", exact: true })).toBeVisible()
    const project = page.locator(overview).locator(`[data-action="project-select"][data-project="${slug}"]`)
    await expect(project).toContainText("E2E Project")
    await project.click()
    await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))
    await expect(project).toHaveAttribute("aria-current", "page")
    const link = page.locator(overview).locator(`[data-session-id="${session.id}"] a[href]`)
    await expect(link).toHaveText(session.title)
    await expect(link).toHaveAttribute("href", sessionPath(directory, session.id))

    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 })
      await geometry(page)
      for (const name of ["Settings", "Help", "Open project"]) {
        await expect(page.locator(overview).getByRole("button", { name, exact: true })).toBeInViewport()
      }
      await info.attach(`project-sessions-${width}`, {
        body: await page.screenshot({ path: info.outputPath(`project-sessions-${width}.png`) }),
        contentType: "image/png",
      })
      await link.click()
      await expect.poll(() => sessionIDFromUrl(page.url())).toBe(session.id)
      await expect(page.locator('[data-session-view][data-active="true"]').locator(promptSelector)).toBeVisible()
      await geometry(page)
      await info.attach(`project-session-${width}`, {
        body: await page.screenshot({ path: info.outputPath(`project-session-${width}.png`) }),
        contentType: "image/png",
      })
      await page.locator('[data-action="project-sessions"]').click()
      await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))
      await expect(project).toHaveAttribute("aria-current", "page")
      await expect(link).toBeVisible()
    }

    // A direct overview URL must also survive a cold load without turning into a session route.
    await page.reload()
    await expect(page.locator(overview)).toBeVisible()
    await expect(project).toHaveAttribute("aria-current", "page")
    await expect(page.locator(header).locator('[data-action="project-sessions"]')).toHaveAccessibleName(
      "Project sessions",
    )
  })
})

test("ordinary project sessions list and search beyond five and one hundred records", async ({ page, withProject }) => {
  await withProject(async (project) => {
    const sdk = createSdk(project.directory)
    const requests: string[] = []
    page.on("request", (request) => {
      if (request.method() === "GET" && /\/session\/[^/]+\/message$/.test(new URL(request.url()).pathname)) {
        requests.push(request.url())
      }
    })
    const sessions = await Promise.all(
      Array.from({ length: 107 }, async (_, index) => {
        const session = await sdk.session
          .create({ title: `e2e ordinary ${String(index).padStart(3, "0")}` })
          .then((result) => result.data!)
        project.trackSession(session.id)
        return session
      }),
    )
    // Cold-load so SSE-created records cannot conceal a truncated metadata request.
    await page.goto(`/${project.slug}/sessions`)
    const panel = page.locator(overview)
    const rows = panel.locator("[data-session-id]")
    await expect(rows).toHaveCount(100)
    await expect(panel.getByText("Conversations (107)", { exact: true })).toBeVisible()
    const more = panel.getByRole("button", { name: "Load more", exact: true })
    await expect(more).toHaveAttribute("data-source", "cache")
    await more.click()
    await expect(rows).toHaveCount(sessions.length)
    await expect(panel.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0)
    expect(
      (await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-session-id")))).sort(),
    ).toEqual(sessions.map((session) => session.id).sort())
    const oldest = sessions.toSorted((a, b) => a.time.updated - b.time.updated)[0]
    const search = panel.getByRole("searchbox", { name: "Search sessions", exact: true })
    await page.keyboard.press(`${modKey}+p`)
    await expect(search).toBeFocused()
    await search.fill(`  ${oldest.title.toUpperCase()}  `)
    await expect(rows).toHaveCount(1)
    await expect(rows.locator("a[href]")).toHaveText(oldest.title)
    await search.press("Escape")
    await expect(search).toHaveValue("")
    // Changing the query resets the rendered page, not the searchable metadata.
    await expect(rows).toHaveCount(100)
    await expect(more).toHaveAttribute("data-source", "cache")
    await search.fill("no matching session exists")
    await expect(rows).toHaveCount(0)
    await expect(panel.getByText("No matching sessions", { exact: true })).toBeVisible()
    await panel.getByRole("button", { name: "Clear search", exact: true }).click()
    await expect(search).toBeFocused()
    await expect(rows).toHaveCount(100)
    await expect(panel.getByText("Conversations (107)", { exact: true })).toBeVisible()
    expect(requests, "overview listing and search fetch metadata, never messages").toEqual([])
    await search.fill(oldest.title)
    await rows.locator("a[href]").click()
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(oldest.id)
    await expect(page.locator('[data-session-view][data-active="true"]').locator(promptSelector)).toBeVisible()
  })
})

test("research overview groups real controllers, conversations, atoms and experiments without model turns", async ({
  page,
  withProject,
}) => {
  await withProject(async (project) => {
    const directory = path.join(project.directory, "research")
    const paper = path.join(project.directory, "fixture.pdf")
    // Project creation only copies this local article; no article analysis or agent run is requested.
    await writeFile(paper, "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")
    project.trackDirectory(directory)
    const research = await createSdk(project.directory)
      .research.project.create({ name: "E2E research", targetPath: directory, papers: [paper] })
      .then((result) => result.data!)
    const sdk = createSdk(directory)
    const controller = await sdk.research.controller.session
      .create({ researchProjectId: research.research_project_id })
      .then((result) => result.data!)
    project.trackSession(controller.session_id, directory)
    await sdk.session.update({ sessionID: controller.session_id, title: "E2E controller" })
    const conversation = await sdk.session.create({ title: "E2E conversation" }).then((result) => result.data!)
    project.trackSession(conversation.id, directory)
    const atom = await sdk.research.atom
      .create({ researchProjectId: research.research_project_id, name: "E2E verification", type: "verification" })
      .then((result) => result.data!)
    const session = await sdk.research.atom.session.create({ atomId: atom.atom_id }).then((result) => result.data!)
    project.trackSession(session.session_id, directory)
    const experiment = await sdk.research.experiment
      .create({
        atomId: atom.atom_id,
        expName: "E2E experiment",
        codePath: project.directory,
        baselineBranch: execFileSync("git", ["branch", "--show-current"], {
          cwd: project.directory,
          encoding: "utf8",
        }).trim(),
        expectedHeadSha: execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: project.directory,
          encoding: "utf8",
        }).trim(),
      })
      .then((result) => result.data!)
    project.trackSession(experiment.session_id, directory)
    const tree = await sdk.research.project
      .sessionTree({ researchProjectId: research.research_project_id })
      .then((result) => result.data!)
    expect(tree.controllerSessionIds).toContain(controller.session_id)
    expect(tree.atomSessionIds).toContain(session.session_id)
    expect(tree.expSessionIds).toContain(experiment.session_id)

    await page.goto(`/${dirSlug(directory)}/sessions`)
    const panel = page.locator(overview)
    await expect(panel.locator(`[data-action="project-select"][data-project="${dirSlug(directory)}"]`)).toHaveAttribute(
      "aria-current",
      "page",
    )
    await expect(panel.getByText("Controllers (1)", { exact: true })).toBeVisible()
    await expect(panel.getByText("Conversations (1)", { exact: true })).toBeVisible()
    await expect(panel.getByRole("button", { name: "Atoms (1)", exact: true })).toHaveAttribute("aria-expanded", "true")
    await panel.getByRole("button", { name: atom.atom_name, exact: true }).click()
    const ids = [controller.session_id, conversation.id, session.session_id, experiment.session_id]
    for (const id of ids) {
      await expect(panel.locator(`[data-session-id="${id}"] a[href]`)).toBeVisible()
      await expect(panel.locator(`[data-session-id="${id}"] a[href]`)).toHaveAttribute(
        "href",
        sessionPath(directory, id),
      )
      expect(await sdk.session.messages({ sessionID: id }).then((result) => result.data)).toEqual([])
    }
    await expect(panel.locator("[data-session-id]")).toHaveCount(4)
    const search = panel.getByRole("searchbox", { name: "Search sessions", exact: true })
    await search.fill("e2e experiment")
    await expect(panel.locator("[data-session-id]")).toHaveCount(1)
    await expect(panel.getByRole("button", { name: atom.atom_name, exact: true })).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    await expect(panel.locator(`[data-session-id="${experiment.session_id}"] a[href]`)).toBeVisible()
    await search.fill("E2E controller")
    await expect(panel.locator("[data-session-id]")).toHaveCount(1)
    await expect(panel.locator(`[data-session-id="${controller.session_id}"] a[href]`)).toBeVisible()
    await search.fill("e2e conversation")
    await panel.locator(`[data-session-id="${conversation.id}"] a[href]`).click()
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(conversation.id)
    expect(
      Object.values(await sdk.session.status().then((result) => result.data!)).every(
        (status) => status.type === "idle",
      ),
    ).toBe(true)
  })
})

test("new tab uses the selected overview project instead of the last tab from another project", async ({
  page,
  sdk,
  directory,
  slug,
  withProject,
}) => {
  await withSession(sdk, "E2E other project tab", async (session) => {
    await withProject(
      async (project) => {
        await page.goto(sessionPath(directory, session.id))
        const tabs = page.getByRole("tablist", { name: "Session tabs", exact: true })
        const other = tabs.getByRole("tab", { name: session.title, exact: true })
        await expect(other).toHaveAttribute("aria-selected", "true")
        await page.locator('[data-action="project-sessions"]').click()
        await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))
        const panel = page.locator(overview)
        const search = panel.getByRole("searchbox", { name: "Search sessions", exact: true })
        await search.fill("other project query")
        await panel.locator(`[data-action="project-select"][data-project="${project.slug}"]`).click()
        await expect(page).toHaveURL(new RegExp(`/${project.slug}/sessions$`))
        await expect(search).toHaveValue("")
        await expect(panel.getByText("No sessions yet", { exact: true })).toBeVisible()
        await expect(other).toHaveAttribute("aria-selected", "false")
        await page.locator(header).getByRole("button", { name: "New session tab", exact: true }).click()
        await expect.poll(() => new URL(page.url()).pathname).toBe(`/${project.slug}/session`)
        const active = page.locator('[data-session-view][data-active="true"]')
        await expect(active.locator(promptSelector)).toBeVisible()
        await active.locator(promptSelector).fill("Unsent in the selected project")
        await expect(tabs.getByRole("tab", { selected: true })).toHaveCount(1)
        await other.click()
        await expect.poll(() => new URL(page.url()).pathname).toBe(`/${slug}/session/${session.id}`)
        await expect(active.locator(promptSelector)).toHaveText("")
        expect(
          await createSdk(project.directory)
            .session.list()
            .then((result) => result.data),
        ).toEqual([])
      },
      { extra: [directory] },
    )
  })
})

test("overview settings, help and open project remain accessible on desktop and mobile", async ({
  page,
  directory,
}) => {
  await seedProjects(page, { directory })
  // Fulfill the help destination locally so opening it never contacts the public site.
  await page
    .context()
    .route("https://opencode.ai/desktop-feedback", (route) =>
      route.fulfill({ contentType: "text/html", body: "E2E help destination" }),
    )
  await page.goto(`/${dirSlug(directory)}/sessions`)
  const panel = page.locator(overview)
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    await panel.getByRole("button", { name: "Settings", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole("tab", { name: "General", exact: true })).toBeVisible()
    await closeDialog(page, dialog)
    await panel.getByRole("button", { name: "Open project", exact: true }).click()
    await expect(page.getByRole("dialog", { name: "Open project", exact: true })).toBeVisible()
    await expect(dialog.getByRole("textbox")).toBeVisible()
    await closeDialog(page, dialog)
    const popup = page.waitForEvent("popup")
    await panel.getByRole("button", { name: "Help", exact: true }).click()
    const help = await popup
    await expect(help).toHaveURL("https://opencode.ai/desktop-feedback")
    await help.close()
    await expect(panel).toBeVisible()
  }
})
