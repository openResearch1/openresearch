import path from "path"

import { expect, test } from "bun:test"

import { Bus } from "../../src/bus"
import { Identifier } from "../../src/id/id"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionCompaction } from "../../src/session/compaction"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionSummary } from "../../src/session/summary"
import { Snapshot } from "../../src/snapshot"
import { tmpdir } from "../fixture/fixture"

const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

async function message(sessionID: string, created: number, parentID?: string) {
  const base = { sessionID, id: Identifier.ascending("message"), time: { created }, agent: "build" }
  const model = { providerID: "test", modelID: "test" }
  if (!parentID) return Session.updateMessage({ ...base, role: "user", model })
  return Session.updateMessage({
    ...base,
    ...model,
    parentID,
    role: "assistant",
    mode: "build",
    path: { cwd: Instance.directory, root: Instance.directory },
    cost: 0,
    tokens,
  })
}

test("history cursor is stable across timestamp ties and concurrent inserts and deletes", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await Session.create({})
      const rows = await Promise.all(Array.from({ length: 104 }, (_, i) => message(session.id, i % 2)))
      const expected = rows
        .sort((a, b) => b.time.created - a.time.created || (a.id < b.id ? 1 : -1))
        .map((m) => m.id)
      const recent = await Session.messages({ sessionID: session.id, limit: 51 })
      expect(recent.map((m) => m.info.id)).toEqual(expected.slice(0, 51).reverse())

      const seen = []
      for await (const row of MessageV2.stream(session.id)) {
        seen.push(row.info.id)
        if (seen.length === 50) await message(session.id, 2)
        if (seen.length === 100) await Session.removeMessage({ sessionID: session.id, messageID: row.info.id })
      }
      expect(seen).toEqual(expected)
    },
  })
})

test("summary reuses unchanged snapshots, separates interleaved turns and rebuilds after removal", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const { id: sessionID } = await Session.create({})
      const first = await message(sessionID, 1)
      const next = await message(sessionID, 2)
      const before = await Snapshot.track()
      await Bun.write(path.join(tmp.path, "one.txt"), "one\n")
      const after = await Snapshot.track()
      expect(after).not.toEqual(before)
      async function step(parent: string, time: number, from?: string, to?: string) {
        const { id: messageID } = await message(sessionID, time, parent)
        await Session.updatePart({
          id: Identifier.ascending("part"),
          sessionID,
          messageID,
          type: "step-start",
          snapshot: from,
        })
        await Session.updatePart({
          id: Identifier.ascending("part"),
          sessionID,
          messageID,
          type: "step-finish",
          snapshot: to,
          reason: "stop",
          cost: 0,
          tokens,
        })
        return messageID
      }
      const files = async (id: string) => {
        const { info } = await MessageV2.get({ sessionID, messageID: id })
        return info.role === "user" && info.summary?.diffs.map((diff) => diff.file)
      }
      let events = 0
      const off = Bus.subscribe(Session.Event.Diff, () => events++)
      try {
        const changed = await step(first.id, 3, before, after)
        const summarize = (messageID: string) => SessionSummary.summarize({ sessionID, messageID })
        await Promise.all([summarize(first.id), summarize(first.id)])
        expect(await files(first.id)).toEqual(["one.txt"])
        await step(next.id, 4, after, after)
        await summarize(next.id)
        expect(await files(next.id)).toEqual([])
        expect((await Session.diff(sessionID)).map((diff) => diff.file)).toEqual(["one.txt"])
        expect(events).toBe(1)

        await step(first.id, 5, after, after)
        await summarize(first.id)
        expect(await files(first.id)).toEqual(["one.txt"])
        await Session.removeMessage({ sessionID, messageID: changed })
        await summarize(first.id)
        expect(await files(first.id)).toEqual([])
        expect(await Session.diff(sessionID)).toEqual([])
        expect(events).toBe(2)
      } finally {
        off()
      }
    },
  })
})

test("prune streams backwards across pages and stops at the previous compacted tool", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const { id: sessionID } = await Session.create({})
      const user = await message(sessionID, 1)
      const { id: messageID } = await message(sessionID, 2, user.id)
      async function tool(name: string, size: number, compacted?: number) {
        const id = Identifier.ascending("part")
        await Session.updatePart({
          id,
          sessionID,
          messageID,
          type: "tool",
          tool: name,
          callID: id,
          state: {
            status: "completed",
            input: {},
            title: name,
            output: "x".repeat(size),
            metadata: {},
            time: { start: 1, end: 2, compacted },
          },
        })
      }
      await tool("older", 100)
      await tool("boundary", 100, 3)
      await tool("prunable", 84_000)
      await tool("skill", 100)
      await tool("protected", 160_000)
      await message(sessionID, 3)
      const latest = await message(sessionID, 4)
      for (let i = 0; i < 50; i++) await message(sessionID, 5 + i, latest.id)
      await SessionCompaction.prune({ sessionID })
      const parts = await MessageV2.parts(messageID)
      const times = parts.map((p) => p.type === "tool" && p.state.status === "completed" && p.state.time.compacted)
      expect(times).toEqual([undefined, 3, expect.any(Number), undefined, undefined])
    },
  })
})
