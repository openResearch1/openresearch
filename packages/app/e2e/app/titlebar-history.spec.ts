import { test, expect } from "../fixtures"
import { defocus, withSession } from "../actions"
import { promptSelector } from "../selectors"
import { modKey } from "../utils"

const composer = `[data-session-view][data-active="true"] ${promptSelector}`
const overview = '[data-page="project-sessions"]'

test("titlebar back/forward navigates between sessions", async ({ page, slug, sdk, gotoSession }) => {
  await page.setViewportSize({ width: 1400, height: 800 })

  const stamp = Date.now()

  await withSession(sdk, `e2e titlebar history 1 ${stamp}`, async (one) => {
    await withSession(sdk, `e2e titlebar history 2 ${stamp}`, async (two) => {
      await gotoSession(one.id)

      await page.locator('[data-action="project-sessions"]').click()
      await expect(page.locator(overview)).toBeVisible()
      await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))

      const link = page.locator(overview).locator(`[data-session-id="${two.id}"] a[href]`)
      await expect(link).toBeVisible()
      await link.click()

      await expect(page).toHaveURL(new RegExp(`/${slug}/session/${two.id}(?:\\?|#|$)`))
      await expect(page.locator(composer)).toBeVisible()

      const back = page.getByRole("button", { name: "Navigate back", exact: true })
      const forward = page.getByRole("button", { name: "Navigate forward", exact: true })

      await expect(back).toBeVisible()
      await expect(back).toBeEnabled()
      await back.click()

      await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))
      await expect(page.locator(overview)).toBeVisible()
      await back.click()
      await expect(page).toHaveURL(new RegExp(`/${slug}/session/${one.id}(?:\\?|#|$)`))
      await expect(page.locator(composer)).toBeVisible()

      await expect(forward).toBeVisible()
      await expect(forward).toBeEnabled()
      await forward.click()

      await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))
      await expect(page.locator(overview)).toBeVisible()
      await forward.click()
      await expect(page).toHaveURL(new RegExp(`/${slug}/session/${two.id}(?:\\?|#|$)`))
      await expect(page.locator(composer)).toBeVisible()
    })
  })
})

test("titlebar forward is cleared after branching history from project sessions", async ({
  page,
  slug,
  sdk,
  gotoSession,
}) => {
  await page.setViewportSize({ width: 1400, height: 800 })

  const stamp = Date.now()

  await withSession(sdk, `e2e titlebar history a ${stamp}`, async (a) => {
    await withSession(sdk, `e2e titlebar history b ${stamp}`, async (b) => {
      await withSession(sdk, `e2e titlebar history c ${stamp}`, async (c) => {
        await gotoSession(a.id)

        await page.locator('[data-action="project-sessions"]').click()
        await expect(page.locator(overview)).toBeVisible()

        const second = page.locator(overview).locator(`[data-session-id="${b.id}"] a[href]`)
        await expect(second).toBeVisible()
        await second.click()

        await expect(page).toHaveURL(new RegExp(`/${slug}/session/${b.id}(?:\\?|#|$)`))
        await expect(page.locator(composer)).toBeVisible()

        const back = page.getByRole("button", { name: "Navigate back", exact: true })
        const forward = page.getByRole("button", { name: "Navigate forward", exact: true })

        await expect(back).toBeVisible()
        await expect(back).toBeEnabled()
        await back.click()

        await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))
        await expect(page.locator(overview)).toBeVisible()
        await expect(forward).toBeEnabled()

        const third = page.locator(overview).locator(`[data-session-id="${c.id}"] a[href]`)
        await expect(third).toBeVisible()
        await third.click()

        await expect(page).toHaveURL(new RegExp(`/${slug}/session/${c.id}(?:\\?|#|$)`))
        await expect(page.locator(composer)).toBeVisible()

        await expect(forward).toBeVisible()
        await expect(forward).toBeDisabled()
      })
    })
  })
})

test("keyboard shortcuts navigate titlebar history", async ({ page, slug, sdk, gotoSession }) => {
  await page.setViewportSize({ width: 1400, height: 800 })

  const stamp = Date.now()

  await withSession(sdk, `e2e titlebar shortcuts 1 ${stamp}`, async (one) => {
    await withSession(sdk, `e2e titlebar shortcuts 2 ${stamp}`, async (two) => {
      await gotoSession(one.id)

      await page.locator('[data-action="project-sessions"]').click()
      await expect(page.locator(overview)).toBeVisible()

      const link = page.locator(overview).locator(`[data-session-id="${two.id}"] a[href]`)
      await expect(link).toBeVisible()
      await link.click()

      await expect(page).toHaveURL(new RegExp(`/${slug}/session/${two.id}(?:\\?|#|$)`))
      await expect(page.locator(composer)).toBeVisible()

      await defocus(page)
      await page.keyboard.press(`${modKey}+[`)

      await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))
      await expect(page.locator(overview)).toBeVisible()
      await defocus(page)
      await page.keyboard.press(`${modKey}+[`)
      await expect(page).toHaveURL(new RegExp(`/${slug}/session/${one.id}(?:\\?|#|$)`))
      await expect(page.locator(composer)).toBeVisible()

      await defocus(page)
      await page.keyboard.press(`${modKey}+]`)

      await expect(page).toHaveURL(new RegExp(`/${slug}/sessions$`))
      await expect(page.locator(overview)).toBeVisible()
      await defocus(page)
      await page.keyboard.press(`${modKey}+]`)
      await expect(page).toHaveURL(new RegExp(`/${slug}/session/${two.id}(?:\\?|#|$)`))
      await expect(page.locator(composer)).toBeVisible()
    })
  })
})
