import { afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { createRenderEffect, createRoot } from "solid-js"
import { createStore } from "solid-js/store"

import { createOpencodeClient } from "@opencode-ai/sdk/v2/client"

// Isolate context stubs and exercise the actual hook and SDK with Solid's browser runtime.
if (!process.env.OPENCODE_TEST_SESSION_RESEARCH) {
  test("session research browser regressions", async () => {
    const child = Bun.spawn([process.execPath, "--conditions=browser", "test", import.meta.path], {
      cwd: new URL("../../..", import.meta.url).pathname,
      env: { ...process.env, OPENCODE_TEST_SESSION_RESEARCH: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, output: code ? stdout + stderr : "" }).toEqual({ code: 0, output: "" })
  })
}

if (process.env.OPENCODE_TEST_SESSION_RESEARCH) {
  const [store, setStore] = createStore({ project: [{ id: "project" }] })
  const cleanup: VoidFunction[] = []
  const requests: string[] = []
  let directory: string
  let client: ReturnType<typeof createOpencodeClient>
  let response: () => Response
  let research: typeof import("./session-research")

  beforeAll(async () => {
    mock.module("@/context/sdk", () => ({ useSDK: () => ({ directory, client }) }))
    mock.module("@/context/sync", () => ({
      useSync: () => ({
        get project() {
          return store.project[0]
        },
      }),
    }))
    research = await import("./session-research")
  })

  beforeEach(() => {
    directory = `/research/${crypto.randomUUID()}`
    setStore("project", [{ id: "project" }])
    requests.length = 0
    response = () => Response.json({ name: "NotFoundError" }, { status: 404 })
    client = createOpencodeClient({
      baseUrl: "http://opencode.test",
      directory,
      throwOnError: true,
      fetch: (async (request: Request) => {
        const path = new URL(request.url).pathname
        requests.push(path)
        if (path.startsWith("/research/project/")) return response()
        if (path === "/research/session/session/atom") return Response.json({ atom: null })
        if (path === "/research/experiment/session/session") return Response.json(null)
        throw new Error(`Unexpected request: ${path}`)
      }) as typeof fetch,
    })
  })

  afterEach(() => {
    cleanup
      .splice(0)
      .reverse()
      .forEach((dispose) => dispose())
  })

  function mount() {
    return createRoot((dispose) => {
      cleanup.push(dispose)
      const value = research.useSessionResearch(() => "session")
      const seen: boolean[] = []
      createRenderEffect(() => seen.push(value.ready()))
      return { value, seen }
    })
  }

  test("isolates snapshots by directory", () => {
    const value = { project: null, atom: null, experiment: null }
    research.primeSessionResearch({ directory, sessionID: "session", projectID: "project", value })

    expect(research.getSessionResearch(directory, "session", "project")).toBe(value)
    expect(research.getSessionResearch(`${directory}/other`, "session", "project")).toBeUndefined()
  })

  test("caches an ordinary project 404 as null and stays ready when its record is replaced", async () => {
    const ctx = mount()
    expect(ctx.value.ready()).toBe(false)
    await Bun.sleep(0)
    expect(ctx.value.ready()).toBe(true)
    expect(ctx.value.error()).toBeUndefined()
    expect(ctx.value.project()).toBeNull()
    expect(ctx.value.kind()).toBeUndefined()
    const snapshot = research.getSessionResearch(directory, "session", "project")
    expect(snapshot).toEqual({ project: null, atom: null, experiment: null })
    expect(requests).toEqual([
      "/research/project/by-project/project",
      "/research/session/session/atom",
      "/research/experiment/session/session",
    ])

    const previous = store.project[0]
    ctx.seen.length = 0
    setStore("project", [{ id: "project" }])
    expect(store.project[0]).not.toBe(previous)
    expect(ctx.value.ready()).toBe(true)
    await Bun.sleep(0)
    expect(ctx.seen).not.toContain(false)
    expect(research.getSessionResearch(directory, "session", "project")).toBe(snapshot)
    expect(mount().value.ready()).toBe(true)
    await Bun.sleep(0)
    expect(requests).toHaveLength(3)
  })

  test("hydrates again when the project ID actually changes", async () => {
    const ctx = mount()
    await Bun.sleep(0)
    expect(ctx.value.ready()).toBe(true)
    setStore("project", [{ id: "other" }])
    expect(ctx.value.ready()).toBe(false)
    await Bun.sleep(0)
    expect(ctx.value.ready()).toBe(true)
    expect(ctx.value.error()).toBeUndefined()
    expect(requests).toHaveLength(6)
    expect(requests).toContain("/research/project/by-project/other")
    expect(research.getSessionResearch(directory, "session", "other")).toEqual({
      project: null,
      atom: null,
      experiment: null,
    })
  })

  for (const failure of ["server", "transport"] as const) {
    test(`retains ${failure} errors without retrying on same-ID record replacement`, async () => {
      const error = failure === "transport" ? new Error("Connection failed") : { name: "ServerError" }
      response = () => {
        if (failure === "transport") throw error
        return Response.json(error, { status: 500 })
      }
      const ctx = mount()
      await Bun.sleep(0)
      expect(ctx.value.ready()).toBe(true)
      expect(ctx.value.error()).toEqual(error)
      expect(research.getSessionResearch(directory, "session", "project")).toBeUndefined()
      expect(requests).toHaveLength(3)

      ctx.seen.length = 0
      setStore("project", [{ id: "project" }])
      expect(ctx.value.ready()).toBe(true)
      await Bun.sleep(0)
      expect(ctx.seen).not.toContain(false)
      expect(ctx.value.error()).toEqual(error)
      expect(requests).toHaveLength(3)

      response = () => Response.json({ name: "NotFoundError" }, { status: 404 })
      await ctx.value.refresh()
      expect(ctx.value.error()).toBeUndefined()
      expect(research.getSessionResearch(directory, "session", "project")).toEqual({
        project: null,
        atom: null,
        experiment: null,
      })
      expect(requests).toHaveLength(6)
    })
  }
}
