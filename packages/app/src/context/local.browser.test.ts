import { mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { createComponent, For, Show, type ParentProps } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { isServer, render } from "solid-js/web"

import type { Agent, Config, Model, ProviderListResponse, Session } from "@opencode-ai/sdk/v2/client"
import { base64Encode } from "@opencode-ai/util/encode"

import { syncSessionModel } from "../pages/session/session-model-helpers"
import { sessionTabHref, type SessionTab } from "../utils/session-tabs"

const root = process.env.OPENCODE_TEST_LOCAL_ROOT ?? path.resolve(import.meta.dir, "../..")
const dependencies = new Map(
  Object.entries({
    "global-sdk": "useGlobalSDK",
    "global-sync": "useGlobalSync",
    language: "useLanguage",
    layout: "useLayout",
    platform: "usePlatform",
    sdk: "useSDK",
    server: "useServer",
    sync: "useSync",
  }).map(([name, value]) => [path.join(root, "src/context", `${name}.tsx`), value]),
)

// Run compiled Solid DOM providers in a child process so fixture hooks cannot leak into other suites.
if (!process.env.OPENCODE_TEST_LOCAL_ROOT) {
  test("LocalProvider and ModelsProvider browser-runtime integration", async () => {
    // A second Bun.build in the same test process corrupts its resolver cache.
    if (!process.env.OPENCODE_TEST_LOCAL_BUILD) {
      const child = Bun.spawn(
        [process.execPath, "test", "--preload", path.join(root, "happydom.ts"), import.meta.path],
        {
          cwd: root,
          env: { ...process.env, OPENCODE_TEST_LOCAL_BUILD: "1" },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(code, stdout + stderr).toBe(0)
      return
    }
    const dir = await mkdtemp(path.join(tmpdir(), "local-"))
    try {
      await symlink(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction")
      const plugin = import.meta.resolve("vite-plugin-solid")
      const babel = await import(Bun.resolveSync("@babel/core", plugin))
      const build = await Bun.build({
        entrypoints: [import.meta.path],
        outdir: dir,
        target: "bun",
        conditions: ["browser"],
        // Bun currently bundles Zod with broken namespace references.
        external: ["zod"],
        sourcemap: "inline",
        plugins: [
          {
            name: "local-browser-tests",
            setup(build) {
              build.onResolve({ filter: /^(?:\.|@\/)/ }, (args) => {
                const resolved = Bun.resolveSync(args.path, path.dirname(args.importer))
                if (dependencies.has(resolved)) return { path: resolved, namespace: "local-mock" }
              })
              build.onLoad({ filter: /.*/, namespace: "local-mock" }, (args) => ({
                contents: `export function ${dependencies.get(args.path)} (...args) {
                return globalThis[Symbol.for("local-mocks")].get(${JSON.stringify(args.path)})(...args)
              }`,
                loader: "js",
              }))
              build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
                contents: (
                  await babel.transformAsync(await Bun.file(args.path).text(), {
                    filename: args.path,
                    babelrc: false,
                    configFile: false,
                    presets: [
                      [Bun.resolveSync("babel-preset-solid", plugin), { generate: "dom", hydratable: false }],
                      Bun.resolveSync("@babel/preset-typescript", plugin),
                    ],
                  })
                ).code,
                loader: "js",
              }))
            },
          },
        ],
      })
      expect(build.success, build.logs.join("\n")).toBe(true)
      const child = Bun.spawn(
        [
          process.execPath,
          "--conditions=browser",
          "test",
          "--preload",
          path.join(root, "happydom.ts"),
          build.outputs[0].path,
        ],
        {
          cwd: root,
          env: { ...process.env, OPENCODE_TEST_LOCAL_ROOT: root },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(code, stdout + stderr).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
}

if (process.env.OPENCODE_TEST_LOCAL_ROOT) {
  const { Route, Router, useNavigate } = await import("@solidjs/router")
  let local: typeof import("./local")
  let models: typeof import("./models")
  let tabs: typeof import("./session-tabs")
  let view: typeof import("./session-view")
  const cleanup: VoidFunction[] = []
  const directory = "/work/project"
  const href = (id: string) => `/${base64Encode(directory)}/session/${id}`
  const one = { providerID: "fixture", modelID: "one" }
  const two = { providerID: "fixture", modelID: "two" }
  const config = { key: "" }
  const storage = () => `opencode.global.dat:session-tabs.v1:${config.key}`
  const fixture = {
    agent: [
      { name: "build", mode: "primary", permission: [], options: {} },
      { name: "plan", mode: "primary", model: one, variant: "high", permission: [], options: {} },
      { name: "review", mode: "primary", permission: [], options: {} },
      { name: "child", mode: "subagent", permission: [], options: {} },
    ] satisfies Agent[],
    config: {} as Config,
    provider: {
      all: [
        {
          id: "fixture",
          name: "Fixture",
          source: "config",
          env: [],
          models: Object.fromEntries(
            ["one", "two"].map((id) => [
              id,
              {
                id,
                providerID: "fixture",
                name: id,
                api: { id, url: "http://fixture.invalid", npm: "fixture" },
                capabilities: {
                  temperature: true,
                  reasoning: true,
                  attachment: false,
                  toolcall: true,
                  input: { text: true, audio: false, image: false, video: false, pdf: false },
                  output: { text: true, audio: false, image: false, video: false, pdf: false },
                  interleaved: false,
                },
                cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
                limit: { context: 1000, output: 100 },
                status: "active",
                options: {},
                headers: {},
                release_date: "2025-01-01",
                variants: { low: {}, high: {} },
              } satisfies Model,
            ]),
          ),
        },
      ],
      connected: ["fixture"],
      default: { fixture: "one" },
    } satisfies ProviderListResponse,
    session: ["a", "b", "c", "child", "grand", "promoted"].map(
      (id): Session => ({
        id,
        directory,
        parentID: id === "child" ? "a" : id === "grand" ? "child" : undefined,
        title: id,
        slug: id,
        projectID: "project",
        version: "1",
        time: { created: 1, updated: 1 },
      }),
    ),
  }
  const [data, set] = createStore(structuredClone(fixture))

  beforeAll(async () => {
    ;(window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("http://localhost")
    Reflect.set(
      globalThis,
      Symbol.for("local-mocks"),
      new Map(
        Object.entries({
          "global-sdk": () => ({
            event: { listen: () => () => {} },
            client: { session: { get: () => Promise.reject(new Error("Unexpected session request")) } },
          }),
          "global-sync": () => ({ data, child: () => [data, set], peek: () => data }),
          language: () => ({ t: () => "New session" }),
          layout: () => ({ projects: { list: () => [{ worktree: directory }] }, tabs: () => ({ all: () => [] }) }),
          platform: () => ({ platform: "web" }),
          sdk: () => ({ directory }),
          server: () => ({
            get key() {
              return config.key
            },
          }),
          sync: () => ({ data }),
        }).map(([name, value]) => [path.join(root, "src/context", `${name}.tsx`), value]),
      ),
    )
    local = await import("./local")
    models = await import("./models")
    tabs = await import("./session-tabs")
    view = await import("./session-view")
  })

  beforeEach(() => {
    config.key = crypto.randomUUID()
    set(reconcile(structuredClone(fixture)))
    localStorage.setItem(
      "opencode.global.dat:model",
      JSON.stringify({
        user: [],
        recent: [],
        variant: { "fixture/one": "low", "fixture/two": "high" },
        fast: false,
      }),
    )
  })

  afterEach(() => {
    cleanup
      .splice(0)
      .reverse()
      .forEach((dispose) => dispose())
  })

  async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  async function mount(url = href("a"), scoped = true) {
    expect(isServer).toBe(false)
    window.history.replaceState(null, "", `http://localhost${url}`)
    const host = document.createElement("main")
    document.body.append(host)
    cleanup.push(() => host.remove())
    const locals = new Map<string, ReturnType<typeof local.useLocal>>()
    const context = {} as {
      tabs: NonNullable<ReturnType<typeof tabs.useSessionTabs>>
      models: ReturnType<typeof models.useModels>
      navigate: ReturnType<typeof useNavigate>
    }
    const [state, update] = createStore({ mounted: true })
    const probe = (id: string) =>
      createComponent(local.LocalProvider, {
        get children() {
          locals.set(id, local.useLocal())
          return null
        },
      })
    const dispose = render(
      () =>
        createComponent(Router, {
          root: (props: ParentProps) => {
            context.navigate = useNavigate()
            return createComponent(models.ModelsProvider, {
              get children() {
                context.models = models.useModels()
                return createComponent(tabs.SessionTabsProvider, {
                  get children() {
                    context.tabs = tabs.useSessionTabs()!
                    return [
                      createComponent(Show, {
                        keyed: true,
                        get when() {
                          return state.mounted
                        },
                        get children() {
                          if (!scoped) return probe("legacy")
                          return createComponent(For, {
                            get each() {
                              return context.tabs.all()
                            },
                            children: (tab: SessionTab) =>
                              createComponent(view.SessionViewProvider, {
                                value: {
                                  id: tab.id,
                                  active: () => context.tabs.active() === tab.id,
                                  promote: (href) => context.tabs.promote(tab.id, href),
                                },
                                get children() {
                                  return probe(tab.id)
                                },
                              }),
                          })
                        },
                      }),
                      props.children,
                    ]
                  },
                })
              },
            })
          },
          get children() {
            return createComponent(Route, { path: "*", component: () => null })
          },
        }),
      host,
    )
    cleanup.push(dispose)
    await flush()
    expect(context.models.ready()).toBe(true)
    return {
      ...context,
      dispose,
      current: () => locals.get(scoped ? context.tabs.active()! : "legacy")!,
      async go(href: string) {
        context.navigate(href)
        await flush()
      },
      async select(id: string) {
        context.tabs.select(id)
        await flush()
      },
      async remount() {
        update("mounted", false)
        await flush()
        update("mounted", true)
        await flush()
      },
    }
  }

  describe("tab-local model selection", () => {
    test("variant changes and cycling in B leave A and global preferences unchanged", async () => {
      const app = await mount()
      const a = app.current()
      const id = app.tabs.active()!
      expect(a.model.variant.current()).toBe("low")
      expect(a.model.initialized()).toBe(false)
      await app.go(href("b"))
      const b = app.current()
      b.model.variant.set("high")
      expect(b.model.initialized()).toBe(true)
      expect(b.model.variant.current()).toBe("high")
      expect(a.model.variant.current()).toBe("low")
      expect(a.model.initialized()).toBe(false)
      b.model.variant.cycle()
      expect(b.model.variant.selected()).toBeUndefined()
      expect(app.tabs.selection(app.tabs.active()!)?.variant).toHaveProperty("fixture/one", null)
      expect(app.models.variant.get(one)).toBe("low")
      await app.select(id)
      expect(app.current()).toBe(a)
      expect(a.model.variant.current()).toBe("low")
    })

    test.each(["set", "move"])(
      "agent.%s applies its configured variant only to B even on A's model",
      async (action) => {
        const app = await mount()
        const a = app.current()
        await app.go(href("b"))
        const b = app.current()
        if (action === "set") b.agent.set("plan")
        if (action === "move") {
          b.agent.set("build")
          b.agent.move(1)
        }
        expect(b.agent.current()?.name).toBe("plan")
        expect(b.model.current()?.id).toBe("one")
        expect(b.model.variant.current()).toBe("high")
        expect(a.agent.current()?.name).toBe("build")
        expect(a.model.current()?.id).toBe("one")
        expect(a.model.variant.current()).toBe("low")
        expect(app.models.variant.get(one)).toBe("low")
        expect(JSON.parse(localStorage.getItem("opencode.global.dat:model")!).variant["fixture/one"]).toBe("low")
      },
    )

    test("a missing agent model cannot apply its variant to the fallback or another tab", async () => {
      set("agent", data.agent.length, {
        name: "missing",
        mode: "primary",
        model: { providerID: "fixture", modelID: "missing" },
        variant: "high",
        permission: [],
        options: {},
      })
      const app = await mount()
      const a = app.current()
      const id = app.tabs.active()!
      await app.go(href("b"))
      const b = app.current()
      await app.select(id)
      expect(a.model.current()?.id).toBe("one")
      expect(a.model.variant.current()).toBe("low")
      a.agent.set("missing")
      expect(a.agent.current()?.name).toBe("missing")
      expect(a.model.current()?.id).toBe("one")
      expect(a.model.variant.configured()).toBeUndefined()
      expect(a.model.variant.selected()).toBe("low")
      expect(a.model.variant.current()).toBe("low")
      expect(app.tabs.selection(id)?.variant).toEqual({ "fixture/one": "low" })
      expect(b.agent.current()?.name).toBe("build")
      expect(b.model.current()?.id).toBe("one")
      expect(b.model.variant.current()).toBe("low")
      expect(app.models.variant.get(one)).toBe("low")
    })

    test("recent model changes in B do not change A's fallback snapshot, but seed a new tab", async () => {
      const app = await mount()
      const a = app.current()
      const id = app.tabs.active()!
      expect(app.tabs.selection(id)).toMatchObject({ model: { build: one }, initialized: false })
      await app.go(href("b"))
      app.current().model.set(two, { recent: true })
      expect(app.current().model.current()?.id).toBe("two")
      expect(app.models.recent.list()).toEqual([two])
      expect(a.model.current()?.id).toBe("one")
      expect(a.model.initialized()).toBe(false)
      await app.go(href("c"))
      expect(app.current().model.current()?.id).toBe("two")
      expect(app.current().model.initialized()).toBe(false)
      await app.select(id)
      expect(app.current()).toBe(a)
      expect(a.model.current()?.id).toBe("one")
    })

    test("explicit Default persists as null and ignores later shared preferences after a full reload", async () => {
      const app = await mount()
      const id = app.tabs.active()!
      app.current().model.variant.set(undefined)
      app.models.variant.set(one, "high")
      expect(app.current().model.variant.selected()).toBeUndefined()
      expect(app.current().model.variant.current()).toBeUndefined()
      expect(app.tabs.selection(id)?.variant).toHaveProperty("fixture/one", null)
      expect(JSON.parse(localStorage.getItem(storage())!).all[0].selection.variant["fixture/one"]).toBeNull()
      app.dispose()
      const restored = await mount()
      expect(restored.tabs.active()).toBe(id)
      expect(restored.models.variant.get(one)).toBe("high")
      expect(restored.current().model.variant.current()).toBeUndefined()
      expect(restored.current().model.initialized()).toBe(true)
      restored.models.variant.set(one, "low")
      expect(restored.current().model.variant.current()).toBeUndefined()
    })

    test("Default still resolves the configured agent variant only for its configured model", async () => {
      const app = await mount()
      const a = app.current()
      a.agent.set("plan")
      a.model.variant.set(undefined)
      app.models.variant.set(one, "low")
      expect(a.model.variant.selected()).toBeUndefined()
      expect(a.model.variant.configured()).toBe("high")
      expect(a.model.variant.current()).toBe("high")
      expect(app.tabs.selection(app.tabs.active()!)?.variant).toHaveProperty("fixture/one", null)
      await app.remount()
      expect(app.current().model.variant.selected()).toBeUndefined()
      expect(app.current().model.variant.current()).toBe("high")
      app.current().model.set(two)
      app.current().model.variant.set(undefined)
      expect(app.current().model.variant.configured()).toBeUndefined()
      expect(app.current().model.variant.current()).toBeUndefined()
    })

    test("each model remembers its own variant and each agent remembers its model within the tab", async () => {
      const app = await mount()
      const a = app.current()
      a.model.variant.set("high")
      a.model.set(two)
      a.model.variant.set("low")
      a.model.set(one)
      expect(a.model.variant.current()).toBe("high")
      a.model.set(two)
      expect(a.model.variant.current()).toBe("low")
      a.agent.set("review")
      a.model.set(one)
      a.agent.set("build")
      expect(a.model.current()?.id).toBe("two")
      expect(a.model.variant.current()).toBe("low")
      expect(app.tabs.selection(app.tabs.active()!)).toMatchObject({
        agent: "build",
        model: { build: two, review: one },
        variant: { "fixture/one": "high", "fixture/two": "low" },
      })
      a.agent.set("review")
      expect(a.model.current()?.id).toBe("one")
      expect(a.model.variant.current()).toBe("high")
      expect(app.models.variant.get(two)).toBe("high")
    })

    test("root and descendants share the same top-tab selection without affecting another root", async () => {
      const app = await mount()
      const a = app.current()
      const id = app.tabs.active()!
      a.model.set(two)
      a.model.variant.set("low")
      await app.go(href("b"))
      const b = app.current()
      for (const session of ["child", "grand", "a"]) {
        await app.go(href(session))
        expect(app.tabs.active()).toBe(id)
        expect(app.current()).toBe(a)
        expect(a.model.current()?.id).toBe("two")
        expect(a.model.variant.current()).toBe("low")
        if (session === "child") {
          a.agent.set("review")
          a.model.set(two)
        }
      }
      expect(a.agent.current()?.name).toBe("review")
      expect(b.agent.current()?.name).toBe("build")
      expect(b.model.current()?.id).toBe("one")
      expect(b.model.variant.current()).toBe("low")
      expect(app.tabs.all()).toHaveLength(2)
    })

    test("draft promotion and Local-only remount restore selection by stable tab ID without submit transfer", async () => {
      const app = await mount(sessionTabHref(directory, "unsent"))
      const id = app.tabs.active()!
      const a = app.current()
      a.agent.set("review")
      a.model.set(two)
      a.model.variant.set("low")
      const saved = JSON.stringify(app.tabs.selection(id))
      app.tabs.promote(id, href("promoted"))
      await flush()
      expect(app.tabs.active()).toBe(id)
      expect(app.current()).toBe(a)
      expect(app.tabs.all()[0]).toMatchObject({ id, session: "promoted" })
      expect(app.tabs.all()[0].draft).toBeUndefined()
      expect(JSON.stringify(app.tabs.selection(id))).toBe(saved)
      app.models.recent.push(one)
      app.models.variant.set(two, "high")
      await app.remount()
      expect(app.current()).not.toBe(a)
      expect(app.tabs.active()).toBe(id)
      expect(app.current().agent.current()?.name).toBe("review")
      expect(app.current().model.current()?.id).toBe("two")
      expect(app.current().model.variant.current()).toBe("low")
      expect(app.current().model.initialized()).toBe(true)
      expect(JSON.stringify(app.tabs.selection(id))).toBe(saved)
    })

    test("history helper initializes the real local selection while leaving other tabs and globals unchanged", async () => {
      const app = await mount()
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      expect(b.model.initialized()).toBe(false)
      // The page owns the initialized guard; the helper only applies the chosen message.
      syncSessionModel(b, {
        id: "message",
        sessionID: "b",
        role: "user",
        time: { created: 1 },
        agent: "review",
        model: two,
        variant: "low",
      })
      expect(b.agent.current()?.name).toBe("review")
      expect(b.model.current()?.id).toBe("two")
      expect(b.model.variant.current()).toBe("low")
      expect(b.model.initialized()).toBe(true)
      expect(a.model.current()?.id).toBe("one")
      expect(a.model.initialized()).toBe(false)
      expect(app.models.recent.list()).toEqual([])
      expect(app.models.variant.get(two)).toBe("high")
    })

    test("without a SessionView, recents and variants retain their legacy shared behavior", async () => {
      const app = await mount(href("a"), false)
      const a = app.current()
      expect(a.model.current()?.id).toBe("one")
      app.models.recent.push(two)
      expect(a.model.current()?.id).toBe("two")
      a.model.variant.set("low")
      expect(app.models.variant.get(two)).toBe("low")
      app.models.variant.set(two, "high")
      expect(a.model.variant.current()).toBe("high")
      a.agent.set("plan")
      expect(app.models.variant.get(one)).toBe("high")
      a.model.variant.set(undefined)
      expect(app.models.variant.get(one)).toBeUndefined()
      expect(a.model.variant.current()).toBe("high")
      a.model.set(two)
      expect(a.model.initialized()).toBe(false)
      expect(app.tabs.selection(app.tabs.active()!)).toBeUndefined()
      await app.remount()
      expect(app.current().agent.current()?.name).toBe("build")
      expect(app.current().model.current()?.id).toBe("two")
      expect(app.current().model.variant.current()).toBe("high")
    })
  })
}
