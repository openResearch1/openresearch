import path from "node:path"

import { describe, expect, test } from "bun:test"

import { Agent } from "../../src/agent/agent"
import { Flag } from "../../src/flag/flag"
import { Identifier } from "../../src/id/id"
import { Instance } from "../../src/project/instance"
import type { Provider } from "../../src/provider/provider"
import { ExperimentTable, ResearchProjectTable } from "../../src/research/research.sql"
import { Session } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { Database, eq } from "../../src/storage/db"
import { tmpdir } from "../fixture/fixture"

const model: Provider.Model = {
  id: "test",
  providerID: "test",
  api: { id: "test", url: "https://example.invalid", npm: "@ai-sdk/openai" },
  name: "Test",
  capabilities: {
    temperature: true,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 4096, output: 1024 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
}

async function fixture(fn: (session: Session.Info) => Promise<void>) {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      expect(Flag.OPENCODE_EXPERIMENTAL_PLAN_MODE).toBe(false)
      const session = await Session.create({})
      try {
        await fn(session)
      } finally {
        await Session.remove(session.id)
        Database.use((db) =>
          db.delete(ResearchProjectTable).where(eq(ResearchProjectTable.project_id, Instance.project.id)).run(),
        )
      }
    },
  })
}

function bind(session: Session.Info, plan: string | null = null) {
  const research = crypto.randomUUID()
  const id = crypto.randomUUID()
  Database.use((db) => {
    db.insert(ResearchProjectTable).values({ research_project_id: research, project_id: Instance.project.id }).run()
    db.insert(ExperimentTable)
      .values({
        exp_id: id,
        research_project_id: research,
        exp_name: "reminders",
        exp_session_id: session.id,
        exp_plan_path: plan,
        code_path: Instance.directory,
      })
      .run()
  })
  return id
}

async function user(session: Session.Info, agent: string) {
  const info = await Session.updateMessage({
    id: Identifier.ascending("message"),
    sessionID: session.id,
    role: "user",
    time: { created: Date.now() },
    agent,
    model: { providerID: model.providerID, modelID: model.id },
  })
  await Session.updatePart({
    id: Identifier.ascending("part"),
    sessionID: session.id,
    messageID: info.id,
    type: "text",
    text: `User request ${info.id}`,
  })
  return info.id
}

async function insert(session: Session.Info, name: string) {
  const agent = await Agent.get(name)
  if (!agent) throw new Error(`Missing agent: ${name}`)
  return SessionPrompt.insertReminders({
    session,
    agent,
    messages: await Session.messages({ sessionID: session.id }),
  })
}

function reminders(message: MessageV2.WithParts) {
  return message.parts.filter(
    (part): part is MessageV2.TextPart =>
      part.type === "text" && part.synthetic === true && !!part.metadata?.modeReminder,
  )
}

describe("default mode reminders", () => {
  test.each(["plan", "build", "experiment"])(
    "persists %s on every new user and is idempotent after reload",
    async (name) => {
      await fixture(async (session) => {
        if (name === "experiment") bind(session)
        for (const round of [1, 2]) {
          const id = await user(session, name)
          const messages = await insert(session, name)
          const latest = messages.at(-1)!
          expect(latest.info.id).toBe(id)
          expect(reminders(latest)).toHaveLength(1)
          expect(reminders(latest)[0]).toMatchObject({
            sessionID: session.id,
            messageID: id,
            synthetic: true,
            metadata: { modeReminder: name },
          })
          expect(reminders(latest)[0].text.toLowerCase()).toContain(name)
          const stored = await Session.messages({ sessionID: session.id })
          expect(stored).toEqual(messages)
          expect(stored.flatMap(reminders)).toHaveLength(round)
          const bytes = JSON.stringify(stored)
          expect(JSON.stringify(await insert(session, name))).toBe(bytes)
          expect(JSON.stringify(await Session.messages({ sessionID: session.id }))).toBe(bytes)
        }
      })
    },
  )

  test.each(["build", "experiment"])(
    "preserves earlier plan user bytes and model content when switching to %s",
    async (name) => {
      await fixture(async (session) => {
        if (name === "experiment") bind(session, path.join(Instance.directory, "plan.md"))
        await user(session, "plan")
        await insert(session, "plan")
        const initial = await Session.messages({ sessionID: session.id })
        const bytes = JSON.stringify(initial[0])
        const converted = await MessageV2.toModelMessages(initial, model)
        const assistant = await Session.updateMessage({
          id: Identifier.ascending("message"),
          sessionID: session.id,
          role: "assistant",
          parentID: initial[0].info.id,
          time: { created: Date.now(), completed: Date.now() },
          agent: "plan",
          mode: "plan",
          modelID: model.id,
          providerID: model.providerID,
          path: { cwd: Instance.directory, root: Instance.directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          finish: "stop",
        })
        await Session.updatePart({
          id: Identifier.ascending("part"),
          sessionID: session.id,
          messageID: assistant.id,
          type: "text",
          text: "The proposed plan.",
        })
        for (const mode of ["plan", name, name]) {
          await user(session, mode)
          await insert(session, mode)
          const stored = await Session.messages({ sessionID: session.id })
          expect(JSON.stringify(stored[0])).toBe(bytes)
          expect((await MessageV2.toModelMessages(stored, model))[0]).toEqual(converted[0])
          expect(reminders(stored.at(-1)!)).toHaveLength(1)
          expect(reminders(stored.at(-1)!)[0].metadata?.modeReminder).toBe(mode)
        }
      })
    },
  )

  test.each([null, "plans/original.md"])(
    "experiment plan uses symbolic configuration for %s without expanding paths",
    async (configured) => {
      await fixture(async (session) => {
        const plan = configured ? path.join(Instance.directory, configured) : null
        const experiment = bind(session, plan)
        await user(session, "plan")
        await insert(session, "plan")
        const initial = await Session.messages({ sessionID: session.id })
        const text = reminders(initial[0])[0].text
        expect(text).toContain("Experiment Plan")
        if (plan) {
          expect(text).toContain("exp_plan_path")
          expect(text).not.toContain(plan)
        }
        if (!plan) expect(text).toMatch(/no .*plan.*(configured|set)|no configured.*plan/i)
        expect(text).not.toContain(Instance.directory)
        const bytes = JSON.stringify(initial)
        const changed = path.join(Instance.directory, "plans", "changed.md")
        Database.use((db) =>
          db
            .update(ExperimentTable)
            .set({ exp_plan_path: changed })
            .where(eq(ExperimentTable.exp_id, experiment))
            .run(),
        )
        expect(JSON.stringify(await insert(session, "plan"))).toBe(bytes)
        expect(JSON.stringify(await Session.messages({ sessionID: session.id }))).toBe(bytes)
        await user(session, "plan")
        const next = await insert(session, "plan")
        expect(JSON.stringify(next[0])).toBe(JSON.stringify(initial[0]))
        expect(reminders(next[1])).toHaveLength(1)
        expect(reminders(next[1])[0].text).toContain("exp_plan_path")
        expect(reminders(next[1])[0].text).not.toContain(changed)
        if (plan) expect(reminders(next[1])[0].text).toBe(text)
      })
    },
  )

  test.each(["plan", "build", "experiment"])(
    "deduplicates existing %s metadata regardless of reminder text",
    async (name) => {
      await fixture(async (session) => {
        if (name === "experiment") bind(session)
        const id = await user(session, name)
        await Session.updatePart({
          id: Identifier.ascending("part"),
          sessionID: session.id,
          messageID: id,
          type: "text",
          text: "A reminder from an earlier version with /old/plan.md",
          synthetic: true,
          metadata: { modeReminder: name },
        })
        const bytes = JSON.stringify(await Session.messages({ sessionID: session.id }))
        expect(JSON.stringify(await insert(session, name))).toBe(bytes)
        expect(JSON.stringify(await Session.messages({ sessionID: session.id }))).toBe(bytes)
      })
    },
  )

  test("does not add an experiment reminder without a bound experiment", async () => {
    await fixture(async (session) => {
      await user(session, "experiment")
      const bytes = JSON.stringify(await Session.messages({ sessionID: session.id }))
      expect(JSON.stringify(await insert(session, "experiment"))).toBe(bytes)
      expect(JSON.stringify(await Session.messages({ sessionID: session.id }))).toBe(bytes)
    })
  })
})
