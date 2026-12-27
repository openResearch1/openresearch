import { generateKeyPairSync } from "node:crypto"
import { constants, type Stats } from "node:fs"
import fs, { type FileHandle } from "node:fs/promises"
import path from "node:path"

import { describe, expect, test } from "bun:test"
import type { Attributes, Connection, FileEntry } from "ssh2"

import { tmpdir } from "../fixture/fixture"

const native = process.env.OPENCODE_SYNC_TEST_NATIVE ?? process.platform
const platform = process.env.OPENCODE_SYNC_TEST_PLATFORM
// Only isolated children change platform, before loading SSH and sync modules.
if (platform) {
  if (platform !== "win32" && platform !== "linux") throw new Error(`Invalid test platform: ${platform}`)
  if (native === "win32" && platform !== "win32")
    throw new Error("Unix platform emulation requires a Unix host filesystem")
  Object.defineProperty(process, "platform", { value: platform })
}
const { Server } = await import("ssh2")
const { sync } = await import("../../src/research/windows/sync")

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })

const links = await (async () => {
  const available = { file: true, dir: true, junction: true, movable: true }
  if (process.env.OPENCODE_SYNC_TEST_NO_SYMLINKS === "1") {
    console.warn("Symlink fixtures disabled by OPENCODE_SYNC_TEST_NO_SYMLINKS; ordinary SFTP tests remain enabled")
    return { file: false, dir: false, junction: false, movable: false }
  }
  await using tmp = await tmpdir()
  await fs.writeFile(path.join(tmp.path, "file"), "target")
  await fs.mkdir(path.join(tmp.path, "dir"))
  for (const type of ["file", "dir", "junction"] as const) {
    const target = type === "junction" ? path.join(tmp.path, "dir") : type
    await fs.symlink(target, path.join(tmp.path, `${type}-link`), type).catch((err: NodeJS.ErrnoException) => {
      if (native !== "win32" || !["EPERM", "EACCES", "ENOTSUP"].includes(err.code ?? "")) throw err
      available[type] = false
      console.warn(
        `Skipping ${type} symlink fixtures: ${err.code}; Windows Developer Mode or link-creation privileges are required`,
      )
    })
  }
  await fs.mkdir(path.join(tmp.path, "open"))
  const handle = await fs.open(path.join(tmp.path, "open", "file"), "w")
  try {
    await fs.rename(path.join(tmp.path, "open"), path.join(tmp.path, "moved")).catch((err: NodeJS.ErrnoException) => {
      if (native !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(err.code ?? "")) throw err
      available.movable = false
      console.warn(
        `Skipping in-flight directory replacement fixture: ${err.code}; host must allow renaming a directory containing an open file`,
      )
    })
  } finally {
    await handle.close()
  }
  return available
})()

// A real SSH transport and SFTP callback server backed by real files. Only the
// protocol endpoint injects faults; the production sync/client are not mocked.
async function fixture(
  opts: {
    atomic?: boolean
    latency?: number
    mkdir?: number
    before?: (op: string, file: string, target?: string) => Promise<"stall" | void>
  } = {},
) {
  const tmp = await tmpdir()
  const local = path.join(tmp.path, "local")
  const root = path.join(tmp.path, "remote")
  const home = path.join(root, "home", "test")
  const remote = path.join(home, "project")
  await Promise.all([fs.mkdir(local), fs.mkdir(remote, { recursive: true })])
  const clients = new Set<Connection>()
  const handles = new Map<string, { file: FileHandle; name: string } | { entries: FileEntry[]; sent: boolean }>()
  const log: { op: string; file: string; target?: string }[] = []
  const state = { chunk: 0, sessions: 0, active: 0, peak: 0 }
  const active = new Map<string, number>()
  const peak = new Map<string, number>()
  const modes = new Map<string, number>()
  const updates: { file: string; attrs: Partial<Attributes> }[] = []

  // Remote Unix permissions belong to the SFTP model, not to NTFS chmod.
  // Sizes, entry types, timestamps, streams, and links still use real files.
  function attrs(file: string, stat: Stats) {
    return {
      mode:
        (stat.mode & 0o170000) |
        (modes.get(file) ?? (stat.isDirectory() ? 0o755 : stat.isSymbolicLink() ? 0o777 : 0o644)),
      uid: stat.uid,
      gid: stat.gid,
      size: stat.size,
      atime: Math.floor(stat.atimeMs / 1000),
      mtime: Math.floor(stat.mtimeMs / 1000),
    }
  }

  function physical(file: string) {
    return path.join(root, path.posix.resolve("/home/test", file).slice(1))
  }

  function virtual(file: string) {
    return `/${path.relative(root, file).split(path.sep).join("/")}`
  }

  async function readlink(file: string) {
    const target = await fs.readlink(file)
    if (path.isAbsolute(target)) return virtual(target)
    return native === "win32" ? target.replace(/\\/g, "/") : target
  }

  async function rename(from: string, to: string) {
    await fs.rename(from, to)
    const entries = [...modes]
    for (const file of modes.keys()) {
      if (file === to || file.startsWith(to + path.sep)) modes.delete(file)
    }
    for (const [file, mode] of entries) {
      if (file !== from && !file.startsWith(from + path.sep)) continue
      modes.delete(file)
      modes.set(to + file.slice(from.length), mode)
    }
  }

  const server = new Server({ hostKeys: [key] }, (client) => {
    ;(client as Connection & { setNoDelay(value: boolean): void }).setNoDelay(true)
    clients.add(client)
    client.on("error", () => {})
    client.once("close", () => clients.delete(client))
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "test" && ctx.password === "secret") return ctx.accept()
      ctx.reject(["password"])
    })
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept()
        session.on("sftp", (accept) => {
          state.sessions++
          const sftp = accept()
          sftp.on("error", () => {})
          // ssh2.Server advertises no SFTP extensions. Add the VERSION field on
          // the server wire so tests exercise actual OpenSSH extended requests.
          if (opts.atomic !== false) {
            const protocol = (
              sftp as unknown as {
                _protocol: { channelData(channel: number, data: Buffer): void }
              }
            )._protocol
            const send = protocol.channelData.bind(protocol)
            protocol.channelData = (channel, data) => {
              if (data.length !== 9 || data[4] !== 2) return send(channel, data)
              const extension = Buffer.from("posix-rename@openssh.com")
              const packet = Buffer.alloc(9 + 4 + extension.length + 4 + 1)
              data.copy(packet)
              packet.writeUInt32BE(packet.length - 4, 0)
              packet.writeUInt32BE(extension.length, 9)
              extension.copy(packet, 13)
              packet.writeUInt32BE(1, 13 + extension.length)
              packet[packet.length - 1] = 49
              send(channel, packet)
            }
          }

          function run(id: number, op: string, file: string, task: () => Promise<void>, target?: string) {
            log.push({ op, file, target })
            state.peak = Math.max(state.peak, ++state.active)
            active.set(op, (active.get(op) ?? 0) + 1)
            peak.set(op, Math.max(peak.get(op) ?? 0, active.get(op)!))
            void (async () => {
              if (opts.latency) await Bun.sleep(opts.latency)
              if ((await opts.before?.(op, file, target)) === "stall") return
              await task()
            })()
              .catch((err: NodeJS.ErrnoException) => {
                sftp.status(id, err.code === "ENOENT" ? 2 : err.code === "EACCES" ? 3 : 4, err.message)
              })
              .finally(() => {
                state.active--
                active.set(op, active.get(op)! - 1)
              })
          }

          sftp.on("REALPATH", (id, file) =>
            run(id, "REALPATH", file, async () => {
              sftp.name(id, [
                {
                  filename: virtual(await fs.realpath(physical(file))),
                  longname: "",
                  attrs: attrs(physical(file), await fs.lstat(physical(file))),
                },
              ])
            }),
          )
          sftp.on("LSTAT", (id, file) =>
            run(id, "LSTAT", file, async () => {
              sftp.attrs(id, attrs(physical(file), await fs.lstat(physical(file))))
            }),
          )
          sftp.on("STAT", (id, file) =>
            run(id, "STAT", file, async () => {
              sftp.attrs(id, attrs(await fs.realpath(physical(file)), await fs.stat(physical(file))))
            }),
          )
          sftp.on("MKDIR", (id, file, stat) =>
            run(id, "MKDIR", file, async () => {
              await fs.mkdir(physical(file), { mode: stat.mode })
              modes.set(physical(file), (opts.mkdir ?? stat.mode ?? 0o755) & 0o7777)
              sftp.status(id, 0)
            }),
          )
          sftp.on("OPEN", (id, file, flags, stat) =>
            run(id, "OPEN", file, async () => {
              const mode =
                (flags & 2 ? constants.O_WRONLY : constants.O_RDONLY) |
                (flags & 8 ? constants.O_CREAT : 0) |
                (flags & 16 ? constants.O_TRUNC : 0) |
                (flags & 32 ? constants.O_EXCL : 0)
              const handle = Buffer.from(`${state.sessions}:${id}`)
              handles.set(handle.toString(), { file: await fs.open(physical(file), mode, stat.mode), name: file })
              if (flags & 8) modes.set(physical(file), (stat.mode ?? 0o644) & 0o7777)
              sftp.handle(id, handle)
            }),
          )
          sftp.on("WRITE", (id, handle, offset, data) => {
            const entry = handles.get(handle.toString())
            if (!entry || !("file" in entry)) return sftp.status(id, 4)
            state.chunk = Math.max(state.chunk, data.length)
            run(id, "WRITE", entry.name, async () => {
              await entry.file.write(data, 0, data.length, offset)
              sftp.status(id, 0)
            })
          })
          sftp.on("FSTAT", (id, handle) =>
            run(id, "FSTAT", "", async () => {
              const entry = handles.get(handle.toString())
              if (!entry || !("file" in entry)) return void sftp.status(id, 4)
              sftp.attrs(id, attrs(physical(entry.name), await entry.file.stat()))
            }),
          )
          sftp.on("FSETSTAT", (id, handle, stat) =>
            run(id, "FSETSTAT", "", async () => {
              const entry = handles.get(handle.toString())
              if (!entry || !("file" in entry)) return void sftp.status(id, 4)
              updates.push({ file: entry.name, attrs: { ...stat } })
              if (stat.mode !== undefined) modes.set(physical(entry.name), stat.mode & 0o7777)
              if (stat.atime !== undefined && stat.mtime !== undefined) await entry.file.utimes(stat.atime, stat.mtime)
              sftp.status(id, 0)
            }),
          )
          sftp.on("CLOSE", (id, handle) =>
            run(id, "CLOSE", "", async () => {
              const entry = handles.get(handle.toString())
              handles.delete(handle.toString())
              if (entry && "file" in entry) await entry.file.close()
              sftp.status(id, 0)
            }),
          )
          sftp.on("SETSTAT", (id, file, stat: Attributes) =>
            run(id, "SETSTAT", file, async () => {
              updates.push({ file, attrs: { ...stat } })
              if (stat.mode !== undefined) modes.set(physical(file), stat.mode & 0o7777)
              if (stat.atime !== undefined && stat.mtime !== undefined)
                await fs.utimes(physical(file), stat.atime, stat.mtime)
              sftp.status(id, 0)
            }),
          )
          sftp.on("OPENDIR", (id, file) =>
            run(id, "OPENDIR", file, async () => {
              const entries = await Promise.all(
                (await fs.readdir(physical(file))).map(async (name) => ({
                  filename: name,
                  longname: name,
                  attrs: attrs(path.join(physical(file), name), await fs.lstat(path.join(physical(file), name))),
                })),
              )
              const handle = Buffer.from(`${state.sessions}:${id}`)
              handles.set(handle.toString(), { entries, sent: false })
              sftp.handle(id, handle)
            }),
          )
          sftp.on("READDIR", (id, handle) => {
            const entry = handles.get(handle.toString())
            if (!entry || !("entries" in entry)) return sftp.status(id, 4)
            if (entry.sent || !entry.entries.length) return sftp.status(id, 1)
            entry.sent = true
            sftp.name(id, entry.entries)
          })
          sftp.on("REMOVE", (id, file) =>
            run(id, "REMOVE", file, async () => {
              await fs.unlink(physical(file))
              modes.delete(physical(file))
              sftp.status(id, 0)
            }),
          )
          sftp.on("RMDIR", (id, file) =>
            run(id, "RMDIR", file, async () => {
              await fs.rmdir(physical(file))
              modes.delete(physical(file))
              sftp.status(id, 0)
            }),
          )
          sftp.on("READLINK", (id, file) =>
            run(id, "READLINK", file, async () => {
              const target = await readlink(physical(file))
              sftp.name(id, [
                {
                  filename: target,
                  longname: "",
                  attrs: attrs(physical(file), await fs.lstat(physical(file))),
                },
              ])
            }),
          )
          sftp.on("SYMLINK", (id, link, target) =>
            run(
              id,
              "SYMLINK",
              link,
              async () => {
                const destination = target.startsWith("/") ? physical(target) : target
                // Windows needs the target kind. Directory-link fixtures seed the
                // target first; nonexistent/dangling targets here are file links.
                const directory = await fs.stat(path.resolve(path.dirname(physical(link)), destination)).then(
                  (stat) => stat.isDirectory(),
                  (err: NodeJS.ErrnoException) => {
                    if (err.code === "ENOENT") return false
                    throw err
                  },
                )
                await fs.symlink(destination, physical(link), directory ? "dir" : "file")
                sftp.status(id, 0)
              },
              target,
            ),
          )
          sftp.on("RENAME", (id, from, to) =>
            run(
              id,
              "RENAME",
              from,
              async () => {
                // SFTP v3 RENAME must not replace an existing destination.
                const exists = await fs.lstat(physical(to)).then(
                  () => true,
                  (err) => {
                    if (err.code === "ENOENT") return false
                    throw err
                  },
                )
                if (exists) return void sftp.status(id, 4, "Destination exists")
                await rename(physical(from), physical(to))
                sftp.status(id, 0)
              },
              to,
            ),
          )
          sftp.on("EXTENDED", (id, name, data) => {
            if (name !== "posix-rename@openssh.com") return sftp.status(id, 8)
            const length = data.readUInt32BE(0)
            const from = data.subarray(4, 4 + length).toString()
            const size = data.readUInt32BE(4 + length)
            const to = data.subarray(8 + length, 8 + length + size).toString()
            run(
              id,
              "POSIX_RENAME",
              from,
              async () => {
                await rename(physical(from), physical(to))
                sftp.status(id, 0)
              },
              to,
            )
          })
        })
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing fixture TCP address")
  return {
    local,
    root,
    home,
    remote,
    clients,
    log,
    state,
    peak,
    modes,
    updates,
    readlink,
    handles,
    stat: async (file: string) => attrs(file, await fs.lstat(file)),
    input: {
      server: {
        mode: "direct" as const,
        address: "127.0.0.1",
        port: address.port,
        user: "test",
        password: "secret",
      },
      codePath: local,
      remoteCodePath: "~/project",
      timeout: 10_000,
    },
    async [Symbol.asyncDispose]() {
      clients.forEach((client) => (client as Connection & { _sock: import("node:net").Socket })._sock.destroy())
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await Promise.all(
        [...handles.values()].map((entry) => ("file" in entry ? entry.file.close() : Promise.resolve())),
      )
      await tmp[Symbol.asyncDispose]()
    },
  }
}

async function write(file: string, text: string | Uint8Array) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

describe("research.windows-sync", () => {
  test("ordinary SFTP uploads request Unix file and directory metadata on every host", async () => {
    await using fx = await fixture()
    await write(path.join(fx.local, "nested", "file"), "contents")
    if (native !== "win32") {
      await fs.chmod(path.join(fx.local, "nested"), 0o755)
      await fs.chmod(path.join(fx.local, "nested", "file"), 0o644)
    }
    await fs.utimes(path.join(fx.local, "nested", "file"), 1_700_000_000, 1_700_000_001)
    await fs.utimes(path.join(fx.local, "nested"), 1_700_000_002, 1_700_000_003)
    const result = await sync(fx.input)
    expect(result.ok, result.output).toBe(true)
    expect(result.stats).toMatchObject({ uploaded: 1, bytes: 8, directories: 2 })
    expect(await fs.readFile(path.join(fx.remote, "nested", "file"), "utf8")).toBe("contents")
    expect(fx.updates.some((item) => item.attrs.mode === 0o644 && item.attrs.mtime === 1_700_000_001)).toBe(true)
    expect(fx.updates).toContainEqual({
      file: "/home/test/project/nested",
      attrs: { mode: 0o755, atime: 1_700_000_002, mtime: 1_700_000_003 },
    })
    expect((await fx.stat(path.join(fx.remote, "nested", "file"))).mode & 0o777).toBe(0o644)
    expect((await fx.stat(path.join(fx.remote, "nested"))).mode & 0o777).toBe(0o755)
  })

  if (!platform || platform === "win32") {
    test("streams recursively, preserves metadata, and skips size/mtime matches without requiring symlinks", async () => {
      await using fx = await fixture()
      await write(path.join(fx.local, "nested", "run.sh"), "#!/bin/sh\nexit 0\n")
      await write(path.join(fx.local, "empty"), "")
      await write(path.join(fx.local, "large"), Buffer.alloc(512 * 1024, 97))
      if (native !== "win32") await fs.chmod(path.join(fx.local, "nested", "run.sh"), 0o751)
      await fs.utimes(path.join(fx.local, "nested", "run.sh"), 1_700_000_000, 1_700_000_001.75)
      await fs.utimes(path.join(fx.local, "nested"), 1_700_000_002, 1_700_000_003)
      const first = await sync(fx.input)
      expect(first.ok, first.output).toBe(true)
      expect(first.remoteCodePath).toBe("/home/test/project")
      expect(first.server).toBe(`test@127.0.0.1:${fx.input.server.port}`)
      expect(first.stats).toEqual({ uploaded: 3, skipped: 0, deleted: 0, bytes: 512 * 1024 + 17, directories: 2 })
      expect((await fx.stat(path.join(fx.remote, "nested", "run.sh"))).mode & 0o777).toBe(
        process.platform === "win32" ? 0o644 : 0o751,
      )
      expect((await fs.stat(path.join(fx.remote, "nested", "run.sh"))).mtimeMs).toBe(1_700_000_001_000)
      expect((await fs.stat(path.join(fx.remote, "nested"))).mtimeMs).toBe(1_700_000_003_000)
      expect((await fs.stat(path.join(fx.remote, "empty"))).size).toBe(0)
      expect(await fs.readFile(path.join(fx.remote, "large"))).toEqual(Buffer.alloc(512 * 1024, 97))
      expect(fx.state.chunk).toBeLessThanOrEqual(64 * 1024)
      expect(fx.log.some((item) => item.op === "POSIX_RENAME")).toBe(true)
      const second = await sync(fx.input)
      expect(second.ok, second.output).toBe(true)
      expect(second.stats).toMatchObject({ uploaded: 0, skipped: 3, bytes: 0 })
      await write(path.join(fx.local, "nested", "run.sh"), "changed but same!\n")
      await fs.utimes(path.join(fx.local, "nested", "run.sh"), 1_700_000_005, 1_700_000_005)
      const third = await sync(fx.input)
      expect(third.ok, third.output).toBe(true)
      expect(third.stats.uploaded).toBe(1)
      expect(await fs.readFile(path.join(fx.remote, "nested", "run.sh"), "utf8")).toBe("changed but same!\n")
    }, 30_000)

    test.skipIf(!links.file || !links.dir)(
      "preserves directory and dangling symlinks (requires file and directory link privileges)",
      async () => {
        await using fx = await fixture()
        await fs.mkdir(path.join(fx.local, "nested"))
        await fs.mkdir(path.join(fx.remote, "nested"))
        await fs.symlink("nested", path.join(fx.local, "link"), "dir")
        await fs.symlink("missing", path.join(fx.local, "dangling"), "file")
        const result = await sync(fx.input)
        expect(result.ok, result.output).toBe(true)
        expect(result.stats.uploaded).toBe(2)
        expect(await fx.readlink(path.join(fx.remote, "link"))).toBe("nested")
        expect(await fx.readlink(path.join(fx.remote, "dangling"))).toBe("missing")
        const again = await sync(fx.input)
        expect(again.ok, again.output).toBe(true)
        expect(again.stats).toMatchObject({ uploaded: 0, skipped: 2 })
      },
    )

    test("matches all excludes by basename at every depth, including during delete", async () => {
      await using fx = await fixture()
      for (const base of ["", "nested"]) {
        for (const name of [
          ".git",
          ".gitignore",
          ".gitattributes",
          ".gitmodules",
          ".DS_Store",
          "__pycache__",
          "cache.pyc",
        ]) {
          await write(path.join(fx.local, base, name, "local"), "excluded")
          await write(path.join(fx.remote, base, name, "remote"), "protected")
        }
      }
      await write(path.join(fx.local, "keep.py"), "keep")
      await write(path.join(fx.remote, "orphan", "deep", ".gitignore"), "protected")
      await write(path.join(fx.remote, "orphan", "deep", "stale"), "delete")
      await write(path.join(fx.remote, "orphan", "cached.pyc"), "protected")
      await write(path.join(fx.remote, "stale"), "delete")
      const first = await sync(fx.input)
      expect(first.ok, first.output).toBe(true)
      expect(await fs.readFile(path.join(fx.remote, "stale"), "utf8")).toBe("delete")
      const result = await sync({ ...fx.input, delete: true })
      expect(result.ok, result.output).toBe(true)
      expect(result.stats.deleted).toBe(2)
      for (const base of ["", "nested"]) {
        for (const name of [
          ".git",
          ".gitignore",
          ".gitattributes",
          ".gitmodules",
          ".DS_Store",
          "__pycache__",
          "cache.pyc",
        ]) {
          expect(await fs.readdir(path.join(fx.remote, base, name))).toEqual(["remote"])
        }
      }
      expect(await fs.readdir(path.join(fx.remote, "orphan", "deep"))).toEqual([".gitignore"])
      expect(await fs.readFile(path.join(fx.remote, "orphan", "cached.pyc"), "utf8")).toBe("protected")
    }, 30_000)

    test.each([true, false])(
      `replaces ${links.dir ? "file/directory/link" : "file/directory (directory links unavailable)"} types without traversing symlink targets (atomic=%s)`,
      async (atomic) => {
        await using fx = await fixture({ atomic })
        await write(path.join(fx.home, "outside", "sentinel"), "untouched")
        const types = links.dir ? ["file", "directory", "link"] : ["file", "directory"]
        for (const from of types) {
          for (const to of types) {
            if (from === to) continue
            const name = `${from}-${to}`
            if (from === "file") await write(path.join(fx.remote, name), "old")
            if (from === "directory") await write(path.join(fx.remote, name, "old"), "old")
            if (from === "link") await fs.symlink(path.join("..", "outside"), path.join(fx.remote, name), "dir")
            if (to === "file") await write(path.join(fx.local, name), "new")
            if (to === "directory") await write(path.join(fx.local, name, "new"), "new")
            if (to === "link") await fs.symlink(path.join("..", "outside"), path.join(fx.local, name), "dir")
          }
        }
        if (links.dir) await fs.symlink(path.join("..", "outside"), path.join(fx.remote, "stale-link"), "dir")
        const result = await sync({ ...fx.input, delete: true })
        expect(result.ok, result.output).toBe(true)
        for (const from of types) {
          for (const to of types) {
            if (from === to) continue
            const file = path.join(fx.remote, `${from}-${to}`)
            if (to === "file") expect(await fs.readFile(file, "utf8")).toBe("new")
            if (to === "directory") expect(await fs.readdir(file)).toEqual(["new"])
            if (to === "link") expect(await fx.readlink(file)).toBe("../outside")
          }
        }
        expect(await fs.readdir(path.join(fx.home, "outside"))).toEqual(["sentinel"])
        expect((await fs.readdir(fx.remote)).some((name) => name.startsWith(".opencode-sync-"))).toBe(false)
        expect(fx.log.some((item) => item.op === "OPENDIR" && item.file.includes("stale-link"))).toBe(false)
      },
      30_000,
    )

    test.each([true, false])(
      "publishes deep staging trees before parent moves and applies logical metadata (atomic=%s)",
      async (atomic) => {
        await using fx = await fixture({ atomic })
        await write(path.join(fx.remote, "tree"), "old tree file")
        await write(path.join(fx.remote, "stay", "branch"), "old branch file")
        await write(path.join(fx.remote, "stay", "file", "old"), "old directory contents")
        await write(path.join(fx.local, "tree", "deep", "more", "run"), "executable")
        await write(path.join(fx.local, "tree", "peer"), "peer")
        await write(path.join(fx.local, "stay", "branch", "deep", "new"), "new branch contents")
        await write(path.join(fx.local, "stay", "file"), "new file contents")
        await fs.mkdir(path.join(fx.local, "tree", "deep", "empty"))
        if (links.file)
          await fs.symlink(path.join("..", "..", "peer"), path.join(fx.local, "tree", "deep", "more", "link"), "file")
        if (native !== "win32") {
          await fs.chmod(path.join(fx.local, "tree", "deep", "more", "run"), 0o751)
          await fs.chmod(path.join(fx.local, "tree", "deep", "more"), 0o750)
        }
        await fs.utimes(path.join(fx.local, "tree", "deep", "more"), 1_700_000_000, 1_700_000_001)
        const result = await sync({ ...fx.input, delete: true })
        expect(result.ok, result.output).toBe(true)
        expect(await fs.readFile(path.join(fx.remote, "tree", "deep", "more", "run"), "utf8")).toBe("executable")
        expect(await fs.readFile(path.join(fx.remote, "stay", "branch", "deep", "new"), "utf8")).toBe(
          "new branch contents",
        )
        expect(await fs.readFile(path.join(fx.remote, "stay", "file"), "utf8")).toBe("new file contents")
        expect(await fs.readdir(path.join(fx.remote, "tree", "deep", "empty"))).toEqual([])
        if (links.file)
          expect(await fx.readlink(path.join(fx.remote, "tree", "deep", "more", "link"))).toBe("../../peer")
        expect((await fx.stat(path.join(fx.remote, "tree", "deep", "more", "run"))).mode & 0o777).toBe(
          process.platform === "win32" ? 0o644 : 0o751,
        )
        expect((await fx.stat(path.join(fx.remote, "tree", "deep", "more"))).mode & 0o777).toBe(
          process.platform === "win32" ? 0o755 : 0o750,
        )
        expect((await fs.stat(path.join(fx.remote, "tree", "deep", "more"))).mtimeMs).toBe(1_700_000_001_000)
        expect(
          (await fs.readdir(fx.remote, { recursive: true })).some((name) =>
            path.basename(name).startsWith(".opencode-sync-"),
          ),
        ).toBe(false)
        const parent = fx.log.findIndex((item) => item.target === "/home/test/project/tree")
        expect(parent).toBeGreaterThan(fx.log.findIndex((item) => item.target?.endsWith("/deep/more/run")))
        expect(
          fx.log.findIndex((item) => item.op === "SETSTAT" && item.file === "/home/test/project/tree/deep/more"),
        ).toBeGreaterThan(parent)
        const again = await sync({ ...fx.input, delete: true })
        expect(again.ok, again.output).toBe(true)
        expect(again.stats).toMatchObject({ uploaded: 0, skipped: links.file ? 5 : 4, bytes: 0, deleted: 0 })
      },
      30_000,
    )

    test.each([false, true])(
      "refuses directory replacement with nested excluded descendants (delete=%s)",
      async (prune) => {
        await using fx = await fixture()
        await write(path.join(fx.local, "collision"), "replacement")
        await write(path.join(fx.remote, "collision", "deep", ".git", "config"), "protected")
        await write(path.join(fx.remote, "stale"), "retain")
        const result = await sync({ ...fx.input, delete: prune })
        expect(result.ok).toBe(false)
        expect(result.output).toContain("excluded descendants")
        expect(await fs.readFile(path.join(fx.remote, "collision", "deep", ".git", "config"), "utf8")).toBe("protected")
        expect(await fs.readFile(path.join(fx.remote, "stale"), "utf8")).toBe("retain")
      },
    )

    test("rejects symlink roots and ancestors, traversal components, root and home deletes", async () => {
      await using fx = await fixture()
      if (links.dir) await fs.symlink("project", path.join(fx.home, "alias"), "dir")
      await write(path.join(fx.home, "root-file"), "keep")
      for (const dest of [
        ...(links.dir ? ["~/alias", "~/alias/child"] : []),
        "~/alias/../project",
        "~/root-file",
        "/",
        "~",
        "/home/test/",
        "/home",
      ]) {
        const result = await sync({ ...fx.input, remoteCodePath: dest, delete: true })
        expect(result.ok, dest).toBe(false)
        expect(result.stats.deleted).toBe(0)
      }
      expect(fx.log.some((item) => ["REMOVE", "RMDIR", "OPEN", "MKDIR"].includes(item.op))).toBe(false)
    })

    test("reports missing atomic extension and keeps the old file throughout upload", async () => {
      const old = { file: "" }
      await using fx = await fixture({
        atomic: false,
        before: async (op) => {
          if (op === "WRITE") expect(await fs.readFile(old.file, "utf8")).toBe("old")
        },
      })
      old.file = path.join(fx.remote, "file")
      await write(old.file, "old")
      await write(path.join(fx.local, "file"), "replacement")
      const result = await sync(fx.input)
      expect(result.ok, result.output).toBe(true)
      expect(result.output).toContain("lacks posix-rename@openssh.com")
      expect(await fs.readFile(old.file, "utf8")).toBe("replacement")
      expect(await fs.readdir(fx.remote)).toEqual(["file"])
      expect(fx.log.findIndex((item) => item.op === "REMOVE")).toBeGreaterThan(
        fx.log.findIndex((item) => item.op === "WRITE"),
      )
    })

    test.each(["file", "directory"])(
      "rolls back a failed fallback %s publication without pruning stale files",
      async (type) => {
        let failed = false
        await using fx = await fixture({
          atomic: false,
          before: async (op, file, target) => {
            if (op !== "RENAME" || !file.includes(".opencode-sync-") || !target?.endsWith("/file")) return
            if (
              !failed &&
              (await fs.lstat(path.join(fx.remote, "file")).then(
                () => false,
                () => true,
              ))
            ) {
              failed = true
              throw new Error("Injected publication failure")
            }
          },
        })
        await write(path.join(fx.remote, "file"), "old")
        await write(path.join(fx.remote, "stale"), "keep")
        await write(path.join(fx.local, "file", ...(type === "directory" ? ["deep", "new"] : [])), "new contents")
        const result = await sync({ ...fx.input, delete: true })
        expect(result.ok).toBe(false)
        expect(result.output).toContain("Injected publication failure")
        expect(await fs.readFile(path.join(fx.remote, "file"), "utf8")).toBe("old")
        expect((await fs.readdir(fx.remote)).sort()).toEqual(["file", "stale"])
      },
    )

    test.each([false, true])(
      "failed uploads publish nothing and never delete old entries (type changes=%s)",
      async (changes) => {
        let writes = 0
        await using fx = await fixture({
          before: async (op) => {
            if (op === "WRITE" && ++writes === 2) throw new Error("Injected write failure")
          },
        })
        await write(path.join(fx.local, "a"), "new a contents")
        await write(path.join(fx.local, "b", ...(changes ? ["deep", "file"] : [])), "new b contents")
        await write(path.join(fx.remote, "a", ...(changes ? ["deep", "file"] : [])), "old a")
        await write(path.join(fx.remote, "b"), "old b")
        await write(path.join(fx.remote, "stale"), "keep")
        const result = await sync({ ...fx.input, delete: true })
        expect(result.ok).toBe(false)
        expect(result.output).toContain("Injected write failure")
        expect(await fs.readFile(path.join(fx.remote, "a", ...(changes ? ["deep", "file"] : [])), "utf8")).toBe("old a")
        expect(await fs.readFile(path.join(fx.remote, "b"), "utf8")).toBe("old b")
        expect((await fs.readdir(fx.remote)).sort()).toEqual(["a", "b", "stale"])
        expect(fx.log.some((item) => item.op.endsWith("RENAME"))).toBe(false)
        expect(result.stats.deleted).toBe(0)
      },
    )

    for (const type of ["file", "directory", "link"]) {
      test.skipIf(type === "link" && !links.file)(
        `failed ${type} staging creation never removes an existing temp-name collision${type === "link" ? " (requires file symlinks)" : ""}`,
        async () => {
          let collision = ""
          await using fx = await fixture({
            before: async (op, file) => {
              if (collision || op !== (type === "file" ? "OPEN" : type === "directory" ? "MKDIR" : "SYMLINK")) return
              collision = file
              await write(path.join(fx.root, file.slice(1)), "unrelated existing data")
            },
          })
          await write(path.join(fx.remote, "file"), "old")
          await write(path.join(fx.remote, "stale"), "keep")
          if (type === "file") await write(path.join(fx.local, "file"), "replacement")
          if (type === "directory") await fs.mkdir(path.join(fx.local, "file"))
          if (type === "link") await fs.symlink("missing", path.join(fx.local, "file"), "file")
          const result = await sync({ ...fx.input, delete: true })
          expect(result.ok).toBe(false)
          expect(collision).not.toBe("")
          expect(await fs.readFile(path.join(fx.root, collision.slice(1)), "utf8")).toBe("unrelated existing data")
          expect(await fs.readFile(path.join(fx.remote, "file"), "utf8")).toBe("old")
          expect(await fs.readFile(path.join(fx.remote, "stale"), "utf8")).toBe("keep")
          expect(fx.log.some((item) => item.op === "REMOVE" || item.op === "RMDIR")).toBe(false)
          expect(result.stats.deleted).toBe(0)
        },
      )
    }

    test.skipIf(!links.file)(
      "does not prune a directory that replaced a kept symlink during sync (requires file symlinks)",
      async () => {
        let changed = false
        await using fx = await fixture({
          before: async (op, file) => {
            if (op !== "OPENDIR" || file !== "/home/test/project" || changed) return
            changed = true
            await fs.unlink(path.join(fx.remote, "link"))
            await write(path.join(fx.remote, "link", "sentinel"), "unrelated data")
          },
        })
        await fs.symlink("missing", path.join(fx.local, "link"), "file")
        await fs.symlink("missing", path.join(fx.remote, "link"), "file")
        const result = await sync({ ...fx.input, delete: true })
        expect(result.ok).toBe(false)
        expect(result.output).toContain("Remote entry changed before pruning")
        expect(await fs.readFile(path.join(fx.remote, "link", "sentinel"), "utf8")).toBe("unrelated data")
        expect(fx.log.some((item) => item.op === "REMOVE" || item.op === "RMDIR")).toBe(false)
        expect(result.stats.deleted).toBe(0)
      },
    )

    test("detects local size changes during streaming before publishing or deleting", async () => {
      let changed = false
      await using fx = await fixture({
        before: async (op) => {
          if (op !== "WRITE" || changed) return
          changed = true
          await fs.appendFile(path.join(fx.local, "file"), "changed")
        },
      })
      await write(path.join(fx.local, "file"), Buffer.alloc(128 * 1024, 97))
      await write(path.join(fx.remote, "file"), "old")
      await write(path.join(fx.remote, "stale"), "keep")
      const result = await sync({ ...fx.input, delete: true })
      expect(result.ok).toBe(false)
      expect(result.output).toContain("Source changed")
      expect(await fs.readFile(path.join(fx.remote, "file"), "utf8")).toBe("old")
      expect((await fs.readdir(fx.remote)).sort()).toEqual(["file", "stale"])
    })

    test.each(["abort", "timeout"])(
      "%s tears down a stalled SFTP connection without deleting",
      async (mode) => {
        const controller = new AbortController()
        await using fx = await fixture({
          before: async (op) => {
            if (op !== "WRITE") return
            if (mode === "abort") controller.abort(new Error("Requested cancellation"))
            return "stall"
          },
        })
        await write(path.join(fx.local, "file"), "new contents")
        await write(path.join(fx.remote, "file"), "old")
        await write(path.join(fx.remote, "stale"), "keep")
        const result = await sync({ ...fx.input, delete: true, timeout: 1500, signal: controller.signal })
        expect(result.ok).toBe(false)
        expect(result.output).toContain(mode === "abort" ? "Requested cancellation" : "timed out")
        expect(await fs.readFile(path.join(fx.remote, "file"), "utf8")).toBe("old")
        expect(await fs.readFile(path.join(fx.remote, "stale"), "utf8")).toBe("keep")
        for (let i = 0; i < 50 && fx.clients.size; i++) await Bun.sleep(10)
        expect(fx.clients.size).toBe(0)
        expect(fx.log.some((item) => ["REMOVE", "RMDIR", "RENAME", "POSIX_RENAME"].includes(item.op))).toBe(false)
      },
      10_000,
    )

    test("already-aborted sync does not open a connection", async () => {
      await using fx = await fixture()
      const result = await sync({ ...fx.input, signal: AbortSignal.abort(new Error("Already cancelled")) })
      expect(result.ok).toBe(false)
      expect(result.output).toContain("Already cancelled")
      expect(fx.state.sessions).toBe(0)
    })

    test("checks remote upload size even when the server acknowledges every write", async () => {
      await using fx = await fixture({
        before: async (op, file) => {
          if (op !== "LSTAT" || !path.posix.basename(file).startsWith(".opencode-sync-")) return
          await fs.truncate(path.join(fx.root, file.slice(1)), 1)
        },
      })
      await write(path.join(fx.local, "file"), "replacement")
      await write(path.join(fx.remote, "file"), "old")
      await write(path.join(fx.remote, "stale"), "keep")
      const result = await sync({ ...fx.input, delete: true })
      expect(result.ok).toBe(false)
      expect(result.output).toContain("Incomplete SFTP upload")
      expect(await fs.readFile(path.join(fx.remote, "file"), "utf8")).toBe("old")
      expect((await fs.readdir(fx.remote)).sort()).toEqual(["file", "stale"])
    })

    test("waits for CLOSE acknowledgement and never publishes or prunes on a delayed close failure", async () => {
      let failed = false
      await using fx = await fixture({
        before: async (op) => {
          if (op !== "CLOSE" || failed) return
          failed = true
          // Model a failed CLOSE acknowledgement after the OS handle closes;
          // the fixture must not depend on Unix unlink-of-open-file semantics.
          for (const [id, entry] of fx.handles) {
            if (!("file" in entry)) continue
            fx.handles.delete(id)
            await entry.file.close()
          }
          await Bun.sleep(30)
          throw new Error("Injected close failure")
        },
      })
      await write(path.join(fx.local, "file"), "replacement")
      await write(path.join(fx.remote, "file"), "old")
      await write(path.join(fx.remote, "stale"), "keep")
      const result = await sync({ ...fx.input, delete: true })
      expect(result.ok).toBe(false)
      expect(result.output).toContain("Injected close failure")
      expect(await fs.readFile(path.join(fx.remote, "file"), "utf8")).toBe("old")
      expect((await fs.readdir(fx.remote)).sort()).toEqual(["file", "stale"])
      expect(fx.log.some((item) => item.op.endsWith("RENAME"))).toBe(false)
    })

    test.skipIf(!links.dir || !links.movable)(
      "rechecks remote ancestors after a long upload (requires directory symlinks and rename-open-directory support)",
      async () => {
        let changed = false
        await using fx = await fixture({
          before: async (op) => {
            if (op !== "WRITE" || changed) return
            changed = true
            await fs.rename(path.join(fx.remote, "nested"), path.join(fx.home, "moved"))
            await fs.symlink(path.join("..", "outside"), path.join(fx.remote, "nested"), "dir")
          },
        })
        await write(path.join(fx.local, "nested", "file"), "replacement")
        await write(path.join(fx.remote, "nested", "file"), "old")
        await write(path.join(fx.home, "outside", "sentinel"), "untouched")
        await write(path.join(fx.remote, "stale"), "keep")
        const result = await sync({ ...fx.input, delete: true })
        expect(result.ok).toBe(false)
        expect(result.output).toContain("symlink directory")
        expect(await fs.readFile(path.join(fx.home, "moved", "file"), "utf8")).toBe("old")
        expect(await fs.readdir(path.join(fx.home, "outside"))).toEqual(["sentinel"])
        expect(await fs.readFile(path.join(fx.remote, "stale"), "utf8")).toBe("keep")
        expect(fx.log.some((item) => item.op === "SETSTAT" || item.op.endsWith("RENAME"))).toBe(false)
      },
    )

    test("creates missing home-relative roots and validates their realpath", async () => {
      await using fx = await fixture()
      await write(path.join(fx.local, "file"), "contents")
      const result = await sync({ ...fx.input, remoteCodePath: "~/new/deep/project" })
      expect(result.ok, result.output).toBe(true)
      expect(result.remoteCodePath).toBe("/home/test/new/deep/project")
      expect(await fs.readFile(path.join(fx.home, "new", "deep", "project", "file"), "utf8")).toBe("contents")
      expect(fx.log.some((item) => item.op === "REALPATH" && item.file === result.remoteCodePath)).toBe(true)
    })
  }

  describe.skipIf(!platform)("platform-isolated", () => {
    test.skipIf(platform !== "win32").each([false, true])(
      "Windows retains server-imposed mkdir permissions after final metadata (replacement=%s)",
      async (replacement) => {
        await using fx = await fixture({ mkdir: 0o2700 })
        await write(path.join(fx.local, "nested", "file"), "contents")
        if (replacement) await write(path.join(fx.remote, "nested"), "old file")
        await fs.utimes(path.join(fx.local, "nested"), 1_700_000_002, 1_700_000_003)
        const result = await sync(fx.input)
        expect(result.ok, result.output).toBe(true)
        expect(await fs.readFile(path.join(fx.remote, "nested", "file"), "utf8")).toBe("contents")
        expect((await fx.stat(path.join(fx.remote, "nested"))).mode & 0o7777).toBe(0o2700)
        expect(fx.updates).toContainEqual({
          file: "/home/test/project/nested",
          attrs: { mode: 0o2700, atime: 1_700_000_002, mtime: 1_700_000_003 },
        })
        expect((await fs.stat(path.join(fx.remote, "nested"))).mtimeMs).toBe(1_700_000_003_000)
      },
    )

    test.skipIf(platform !== "win32")(
      "Windows retains remote executable permissions and uses conservative defaults for new entries",
      async () => {
        await using fx = await fixture()
        const content = Buffer.alloc(128 * 1024, 97)
        await write(path.join(fx.local, "run"), content)
        await write(path.join(fx.local, "nested", "new"), "new")
        await write(path.join(fx.remote, "run"), "old")
        await fs.chmod(path.join(fx.local, "run"), 0o666)
        fx.modes.set(path.join(fx.remote, "run"), 0o751)
        fx.modes.set(fx.remote, 0o750)
        await fs.utimes(path.join(fx.local, "run"), 1_700_000_000, 1_700_000_001.75)
        const result = await sync(fx.input)
        expect(result.ok, result.output).toBe(true)
        expect(result.stats.bytes).toBe(content.length + 3)
        expect((await fs.stat(path.join(fx.remote, "run"))).mtimeMs).toBe(1_700_000_001_000)
        const skipped = await sync(fx.input)
        expect(skipped.ok, skipped.output).toBe(true)
        expect(skipped.stats).toMatchObject({ uploaded: 0, skipped: 2, bytes: 0 })
        content[0] = 98
        await write(path.join(fx.local, "run"), content)
        await fs.utimes(path.join(fx.local, "run"), 1_700_000_003, 1_700_000_003.25)
        const changed = await sync(fx.input)
        expect(changed.ok, changed.output).toBe(true)
        expect(changed.stats).toMatchObject({ uploaded: 1, skipped: 1, bytes: content.length })
        expect((await fx.stat(path.join(fx.remote, "run"))).mode & 0o777).toBe(0o751)
        expect((await fx.stat(path.join(fx.remote, "nested", "new"))).mode & 0o777).toBe(0o644)
        expect((await fx.stat(path.join(fx.remote, "nested"))).mode & 0o777).toBe(0o755)
        expect((await fx.stat(fx.remote)).mode & 0o777).toBe(0o750)
        expect(fx.updates.some((item) => item.attrs.mode === 0o751 && item.attrs.mtime === 1_700_000_003)).toBe(true)
        expect((await fs.stat(path.join(fx.remote, "run"))).mtimeMs).toBe(1_700_000_003_000)
        expect(await fs.readFile(path.join(fx.remote, "run"))).toEqual(content)
      },
    )

    test.skipIf(!links.file)(
      "relative symlink separators follow the local platform (requires file symlinks)",
      async () => {
        await using fx = await fixture()
        await write(path.join(fx.local, "nested", "file"), "POSIX target")
        if (platform === "linux") await write(path.join(fx.local, "nested\\file"), "literal backslash target")
        await fs.symlink("nested\\file", path.join(fx.local, "link"), "file")
        await fs.symlink("..\\nested\\file", path.join(fx.local, "nested", "link"), "file")
        const result = await sync(fx.input)
        expect(result.ok, result.output).toBe(true)
        expect(
          fx.log
            .filter((item) => item.op === "SYMLINK")
            .map((item) => item.target)
            .sort(),
        ).toEqual(platform === "win32" ? ["../nested/file", "nested/file"] : ["..\\nested\\file", "nested\\file"])
        expect(await fx.readlink(path.join(fx.remote, "link"))).toBe(
          platform === "win32" ? "nested/file" : "nested\\file",
        )
        expect(await fx.readlink(path.join(fx.remote, "nested", "link"))).toBe(
          platform === "win32" ? "../nested/file" : "..\\nested\\file",
        )
        expect(await fs.readFile(path.join(fx.remote, "link"), "utf8")).toBe(
          platform === "win32" ? "POSIX target" : "literal backslash target",
        )
        const again = await sync(fx.input)
        expect(again.ok, again.output).toBe(true)
        expect(again.stats).toMatchObject({ uploaded: 0, skipped: result.stats.uploaded, bytes: 0 })
      },
    )

    for (const target of [
      "C:\\code\\file",
      "C:/code/file",
      "C:file",
      "\\\\server\\share\\file",
      "\\\\?\\C:\\code",
      "\\??\\C:\\code",
      "\\code\\file",
      "/code/file",
    ]) {
      // These raw NT/drive-relative strings need a Unix host to store verbatim.
      const literal = target === "C:file" || target === "\\??\\C:\\code"
      test.skipIf(platform !== "win32" || !links.file || (native === "win32" && literal))(
        `rejects unmappable Windows symlink target ${target} (requires ${literal ? "Unix literal" : "file"} symlinks)`,
        async () => {
          await using fx = await fixture()
          await fs.symlink(target, path.join(fx.local, "link"), "file")
          await write(path.join(fx.local, "file"), "new contents")
          await write(path.join(fx.remote, "link"), "old")
          await write(path.join(fx.remote, "stale"), "keep")
          const result = await sync({ ...fx.input, delete: true })
          expect(result.ok).toBe(false)
          expect(result.output).toContain("Cannot map Windows symlink target to POSIX")
          expect(result.output).toContain(await fs.readlink(path.join(fx.local, "link")))
          expect(result.stats.deleted).toBe(0)
          expect(await fs.readFile(path.join(fx.remote, "link"), "utf8")).toBe("old")
          expect((await fs.readdir(fx.remote)).sort()).toEqual(["link", "stale"])
          expect(fx.log.some((item) => item.op.endsWith("RENAME") || item.op === "SYMLINK")).toBe(false)
        },
      )
    }

    test.skipIf(platform !== "win32" || !links.junction)(
      "rejects a real absolute directory junction before publication (requires junction support)",
      async () => {
        await using fx = await fixture()
        await fs.mkdir(path.join(fx.local, "target"))
        await fs.symlink(path.join(fx.local, "target"), path.join(fx.local, "link"), "junction")
        await write(path.join(fx.remote, "link"), "old")
        const result = await sync(fx.input)
        expect(result.ok).toBe(false)
        expect(result.output).toContain("Cannot map Windows symlink target to POSIX")
        expect(await fs.readFile(path.join(fx.remote, "link"), "utf8")).toBe("old")
        expect(fx.log.some((item) => item.op.endsWith("RENAME") || item.op === "SYMLINK")).toBe(false)
      },
    )
  })

  if (!platform || platform === "win32") {
    for (const value of platform ? [] : ["win32", "linux"]) {
      test.skipIf(native === "win32" && value !== "win32")(
        `${value} links and metadata in a fresh process`,
        async () => {
          const child = Bun.spawn([process.execPath, "test", import.meta.path], {
            env: { ...process.env, OPENCODE_SYNC_TEST_PLATFORM: value, OPENCODE_SYNC_TEST_NATIVE: native },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 45_000,
          })
          const [code, output, errors] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ])
          expect({ code, failures: code ? output + errors : "" }).toEqual({ code: 0, failures: "" })
        },
        50_000,
      )
    }
    test("bounds latency-overlapped uploads and skipped-file metadata globally across deep sibling trees", async () => {
      const uploading = Promise.withResolvers<void>()
      const setting = Promise.withResolvers<void>()
      let writes = 0
      let settings = 0
      let skipped = false
      await using fx = await fixture({
        latency: 2,
        before: async (op) => {
          // Barriers prove actual overlap without asserting elapsed wall time.
          if (op === "WRITE" && ++writes <= 4) {
            if (writes === 4) uploading.resolve()
            await uploading.promise
          }
          if (skipped && op === "SETSTAT" && ++settings <= 4) {
            if (settings === 4) setting.resolve()
            await setting.promise
          }
        },
      })
      const content = Buffer.alloc(128 * 1024, 97)
      for (const branch of ["a", "b", "c", "d", "e", "f"]) {
        for (let i = 0; i < 4; i++)
          await write(path.join(fx.local, branch, "one", "two", "three", `file-${i}`), content)
        await fs.utimes(path.join(fx.local, branch, "one", "two", "three"), 1_700_000_000, 1_700_000_001)
      }
      const result = await sync(fx.input)
      expect(result.ok, result.output).toBe(true)
      expect(result.stats).toMatchObject({ uploaded: 24, bytes: 24 * content.length })
      expect(fx.peak.get("WRITE")).toBe(4)
      expect(fx.peak.get("POSIX_RENAME")).toBeGreaterThan(1)
      expect(fx.state.peak).toBe(4)
      expect(fx.state.active).toBe(0)
      skipped = true
      fx.state.peak = 0
      fx.peak.clear()
      const again = await sync(fx.input)
      expect(again.ok, again.output).toBe(true)
      expect(again.stats).toMatchObject({ uploaded: 0, skipped: 24, bytes: 0 })
      expect(fx.peak.get("WRITE")).toBeUndefined()
      expect(fx.peak.get("SETSTAT")).toBe(4)
      expect(fx.peak.get("LSTAT")).toBe(4)
      expect(fx.state.peak).toBe(4)
      expect(fx.state.active).toBe(0)
      expect((await fs.stat(path.join(fx.remote, "a", "one", "two", "three"))).mtimeMs).toBe(1_700_000_001_000)
      expect(await fs.readFile(path.join(fx.remote, "f", "one", "two", "three", "file-3"))).toEqual(content)
    }, 30_000)

    test("drains active upload workers after failure before cleanup or teardown and stops queued work", async () => {
      const barrier = Promise.withResolvers<void>()
      let writes = 0
      let writing = 0
      let overlap = false
      await using fx = await fixture({
        latency: 1,
        before: async (op) => {
          if (op === "REMOVE" || op === "RMDIR") overlap ||= writing > 0
          if (op !== "WRITE") return
          const index = ++writes
          writing++
          if (index === 1) {
            for (const client of fx.clients)
              client.once("close", () => {
                overlap ||= writing > 0
              })
          }
          try {
            if (writes === 4) barrier.resolve()
            await barrier.promise
            if (index === 1) throw new Error("Injected concurrent write failure")
            await Bun.sleep(100)
          } finally {
            writing--
          }
        },
      })
      for (const name of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
        await write(path.join(fx.local, name), `replacement ${name}`)
        await write(path.join(fx.remote, name), `old ${name}`)
      }
      await write(path.join(fx.remote, "stale"), "keep")
      const result = await sync({ ...fx.input, delete: true })
      expect(result.ok).toBe(false)
      expect(result.output).toContain("Injected concurrent write failure")
      expect(writes).toBe(4)
      expect(writing).toBe(0)
      expect(overlap).toBe(false)
      expect(fx.state.active).toBe(0)
      expect(result.stats.deleted).toBe(0)
      expect(fx.log.some((item) => item.op.endsWith("RENAME"))).toBe(false)
      for (const name of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
        expect(await fs.readFile(path.join(fx.remote, name), "utf8")).toBe(`old ${name}`)
      }
      expect((await fs.readdir(fx.remote)).sort()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "stale"])
    })
  }
})
