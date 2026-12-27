import { randomUUID } from "node:crypto"
import { constants, type Stats as Local } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

import type { FileEntryWithStats, InputAttributes, SFTPWrapper, Stats } from "ssh2"

import { remoteServerLabel, type RemoteServerConfig } from "../remote-server"
import { connect } from "./client"

const excludes = new Set([".git", ".gitignore", ".gitattributes", ".gitmodules", ".DS_Store", "__pycache__"])

function excluded(name: string) {
  return excludes.has(name) || name.endsWith(".pyc")
}

function kind(stat: Local | Stats) {
  if (stat.isSymbolicLink()) return "link"
  if (stat.isDirectory()) return "directory"
  if (stat.isFile()) return "file"
  throw new Error("Unsupported filesystem entry type")
}

function unchanged(a: Local, b: Local) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  )
}

function unsupported(err: unknown) {
  return (
    (err as { code?: number } | null)?.code === 8 ||
    (err instanceof Error && err.message === "Server does not support this extended request")
  )
}

async function each<T>(items: T[], run: (item: T) => Promise<void>) {
  const iterator = items.values()
  let stopped = false
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (!stopped) {
        const next = iterator.next()
        if (next.done) return
        try {
          await run(next.value)
        } catch (err) {
          stopped = true
          throw err
        }
      }
    }),
  )
  // Do not clean up staging paths or close the connection while another worker
  // is still using them. Stop scheduling on error, but drain started operations.
  const error = results.find((result) => result.status === "rejected")
  if (error?.status === "rejected") throw error.reason
}

function levels<T extends { file: string }>(items: T[]) {
  return [...Map.groupBy(items, (item) => item.file.split("/").length)]
    .sort(([a], [b]) => b - a)
    .map(([, items]) => items)
}

/**
 * SFTP paths are POSIX paths, even on Windows. Four concurrent streams bound memory
 * by stream buffers plus entry metadata, not file sizes. Stats count staged
 * files/links, skipped files/links, pruned entries, bytes, and visited directories
 * (including the root); a failed result can contain partial transfer stats.
 */
export async function sync(input: {
  server: RemoteServerConfig
  codePath: string
  remoteCodePath: string
  delete?: boolean
  timeout?: number
  signal?: AbortSignal
}) {
  const stats = { uploaded: 0, skipped: 0, deleted: 0, bytes: 0, directories: 0 }
  const notes = new Set<string>()
  const controller = new AbortController()
  const signal = controller.signal
  const abort = () => controller.abort(input.signal?.reason ?? new Error("Sync aborted"))
  input.signal?.addEventListener("abort", abort, { once: true })
  if (input.signal?.aborted) abort()
  const timer = setTimeout(() => controller.abort(new Error("SFTP sync timed out")), input.timeout ?? 600_000)
  const temps = new Map<string, boolean>()
  const backups = new Set<string>()
  let connection: Awaited<ReturnType<typeof connect>> | undefined
  let sftp: SFTPWrapper | undefined
  let dest = input.remoteCodePath.trim()
  let atomic = true

  // Each request races cancellation: not every server replies to pending requests on close.
  function request<T>(run: (done: (err: Error | undefined | null, value: T) => void) => void) {
    signal.throwIfAborted()
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(signal.reason)
      signal.addEventListener("abort", stop, { once: true })
      try {
        run((err, value) => {
          signal.removeEventListener("abort", stop)
          if (signal.aborted) return reject(signal.reason)
          if (err) return reject(err)
          resolve(value)
        })
      } catch (err) {
        signal.removeEventListener("abort", stop)
        reject(err)
      }
    })
  }

  function action(run: (done: (err?: Error | null) => void) => void) {
    return request<void>((done) => run((err) => done(err, undefined)))
  }

  async function lstat(file: string) {
    return request<Stats>((done) => sftp!.lstat(file, done)).catch((err) => {
      if (err?.code === 2) return undefined
      throw err
    })
  }

  // SFTP v3 has no openat/O_NOFOLLOW directory operations. Recheck the entire
  // ancestor chain before traversal/mutation; a hostile concurrent rename can
  // still race these checks, so the destination must not be attacker-writable.
  async function directory(dir: string, create = false) {
    let current = "/"
    for (const name of dir.split("/").filter(Boolean)) {
      current = path.posix.join(current, name)
      const stat = await lstat(current)
      if (!stat && create) {
        await action((done) => sftp!.mkdir(current, { mode: 0o755 }, done))
        continue
      }
      if (!stat?.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Refusing non-directory or symlink directory: ${current}`)
      }
    }
  }

  async function entries(dir: string) {
    await directory(dir)
    const list = await request<FileEntryWithStats[]>((done) => sftp!.readdir(dir, done))
    return list.filter((entry) => {
      if (entry.filename === "." || entry.filename === "..") return false
      if (!entry.filename || /[\0/]/.test(entry.filename)) throw new Error(`Invalid SFTP filename in ${dir}`)
      return true
    })
  }

  async function protectedTree(file: string): Promise<boolean> {
    await directory(path.posix.dirname(file))
    const stat = await lstat(file)
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return false
    for (const entry of await entries(file)) {
      if (excluded(entry.filename) || (await protectedTree(path.posix.join(file, entry.filename)))) return true
    }
    return false
  }

  async function remove(file: string, count: boolean): Promise<boolean> {
    await directory(path.posix.dirname(file))
    const stat = await lstat(file)
    if (!stat) return true
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      let empty = true
      for (const entry of await entries(file)) {
        if (excluded(entry.filename)) {
          empty = false
          continue
        }
        if (!(await remove(path.posix.join(file, entry.filename), count))) empty = false
      }
      if (!empty) return false
      await directory(file)
      await action((done) => sftp!.rmdir(file, done))
    } else {
      await directory(path.posix.dirname(file))
      await action((done) => sftp!.unlink(file, done))
    }
    if (count) stats.deleted++
    return true
  }

  function temporary(file: string) {
    return path.posix.join(path.posix.dirname(file), `.opencode-sync-${randomUUID()}`)
  }

  async function rename(from: string, to: string, replace: boolean) {
    await directory(path.posix.dirname(from))
    if (path.posix.dirname(to) !== path.posix.dirname(from)) await directory(path.posix.dirname(to))
    if (replace) {
      if (!atomic) return false
      try {
        await action((done) => sftp!.ext_openssh_rename(from, to, done))
        return true
      } catch (err) {
        if (!unsupported(err)) throw err
        atomic = false
        notes.add("Server lacks posix-rename@openssh.com; replacement uses non-atomic backup/rename with rollback.")
        return false
      }
    }
    await action((done) => sftp!.rename(from, to, done))
    return true
  }

  const disconnect = () => {
    connection?.client.destroy()
    connection?.close()
  }
  const failed = (err: Error) => controller.abort(err)
  const closed = () => controller.abort(new Error("SSH connection closed during sync"))
  signal.addEventListener("abort", disconnect, { once: true })

  try {
    signal.throwIfAborted()
    const local = path.resolve(input.codePath)
    if (!(await fs.lstat(local)).isDirectory()) throw new Error(`Code path is not a directory: ${local}`)
    if (!dest || dest.includes("\0")) throw new Error("Remote code path must be non-empty and contain no NUL bytes")
    connection = await connect(input.server, { signal, timeout: input.timeout })
    signal.throwIfAborted()
    connection.client.on("error", failed)
    connection.client.on("close", closed)
    sftp = await request<SFTPWrapper>((done) => connection!.client.sftp(done))
    sftp.on("error", failed)
    sftp.on("close", closed)
    const home = await request<string>((done) => sftp!.realpath(".", done))
    if (!home.startsWith("/")) throw new Error("SFTP home realpath must be absolute")
    if (dest === "~") dest = home
    if (dest.startsWith("~/")) dest = path.posix.join(home, dest.slice(2))
    if (!dest.startsWith("/") || input.remoteCodePath.trim().split("/").includes("..")) {
      throw new Error("Remote code path must be absolute or home-relative, without '..' components")
    }
    dest = path.posix.normalize(dest).replace(/\/+$/, "") || "/"
    if (dest === "/" || (input.delete && (dest === path.posix.normalize(home) || home.startsWith(`${dest}/`)))) {
      throw new Error("Refusing unsafe sync/delete target: filesystem root, user's home, or its ancestor")
    }
    await directory(dest, true)
    if ((await request<string>((done) => sftp!.realpath(dest, done))) !== dest) {
      throw new Error(`Remote root realpath differs from requested path: ${dest}`)
    }

    const pending: { temp: string; file: string; before?: Stats; type: ReturnType<typeof kind> }[] = []
    const sources: { file: string; stat: Local }[] = []
    const metadata: { file: string; attrs: InputAttributes; type: ReturnType<typeof kind> }[] = []
    const keep = new Map<string, ReturnType<typeof kind>>()
    const work = [{ source: local, file: dest, logical: dest }]

    function attrs(stat: Local, before?: Stats) {
      // Windows stat does not expose Unix executable bits. Preserve existing
      // remote permissions; new entries use conservative defaults, not Git/shell.
      return {
        mode:
          process.platform === "win32"
            ? before
              ? before.mode & 0o7777
              : stat.isDirectory()
                ? 0o755
                : 0o644
            : stat.mode & 0o7777,
        atime: Math.floor(stat.atimeMs / 1000),
        mtime: Math.floor(stat.mtimeMs / 1000),
      }
    }

    async function stage(source: string, file: string, logical: string): Promise<void> {
      signal.throwIfAborted()
      const stat = await fs.lstat(source)
      const type = kind(stat)
      sources.push({ file: source, stat })
      keep.set(logical, type)
      await directory(path.posix.dirname(file))
      const before = await lstat(file)
      const same = before && kind(before) === type
      if (before?.isDirectory() && type !== "directory" && (await protectedTree(file))) {
        throw new Error(`Cannot replace directory containing excluded descendants: ${file}`)
      }

      if (type === "directory") {
        stats.directories++
        const temp = before && !same ? temporary(file) : file
        if (!same) {
          if (temp !== file) temps.set(temp, false)
          await action((done) => sftp!.mkdir(temp, { mode: 0o755 }, done))
          if (temp !== file) temps.set(temp, true)
        }
        for (const name of (await fs.readdir(source)).sort()) {
          if (excluded(name)) continue
          work.push({
            source: path.join(source, name),
            file: path.posix.join(temp, name),
            logical: path.posix.join(logical, name),
          })
        }
        // Publication runs deepest-first, after the entire work queue drains.
        // Metadata uses logical paths, valid only after all parent moves finish.
        if (temp !== file) pending.push({ temp, file, before, type })
        // Preserve the server's umask and inherited setgid bit for new Windows directories.
        metadata.push({ file: logical, attrs: attrs(stat, same ? before : await lstat(temp)), type })
        return
      }

      if (type === "link") {
        const link = await fs.readlink(source)
        if (process.platform === "win32" && path.win32.parse(link).root) {
          throw new Error(`Cannot map Windows symlink target to POSIX: ${source} -> ${link}`)
        }
        const target = process.platform === "win32" ? link.replace(/\\/g, "/") : link
        if (same && (await request<string>((done) => sftp!.readlink(file, done))) === target) {
          stats.skipped++
          return
        }
        // SETSTAT follows links in SFTP v3, so never use it on a symlink.
        notes.add("Symlinks are preserved without following them; SFTP v3 cannot preserve their permissions/times.")
        const temp = temporary(file)
        temps.set(temp, false)
        await directory(path.posix.dirname(temp))
        await action((done) => sftp!.symlink(target, temp, done))
        temps.set(temp, true)
        pending.push({ temp, file, before, type })
        stats.uploaded++
        return
      }

      // Incremental at file granularity: changed files stream in full, not rsync block deltas.
      if (same && before.size === stat.size && before.mtime === Math.floor(stat.mtimeMs / 1000)) {
        stats.skipped++
        metadata.push({ file: logical, attrs: attrs(stat, before), type })
        return
      }
      const temp = temporary(file)
      temps.set(temp, false)
      const handle = await fs.open(
        source,
        constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
      )
      try {
        if (!unchanged(stat, await handle.stat())) throw new Error(`Source changed before upload: ${source}`)
        let bytes = 0
        await directory(path.posix.dirname(temp))
        const output = sftp!.createWriteStream(temp, { flags: "wx", mode: 0o600 })
        output.once("open", () => temps.set(temp, true))
        // ssh2 emits finish before the SFTP CLOSE acknowledgement. Wait for
        // close as well, or a delayed close failure could arrive after publish.
        const closed = request<void>((done) => {
          output.once("close", () => done(null, undefined))
          output.once("error", (err: Error) => done(err, undefined))
        })
        const results = await Promise.allSettled([
          pipeline(
            handle.createReadStream({ autoClose: false, end: Math.max(0, stat.size - 1) }),
            new Transform({
              transform(chunk, _, done) {
                bytes += chunk.length
                done(null, chunk)
              },
            }),
            output,
            { signal },
          ),
          closed,
        ])
        const error = results.find((result) => result.status === "rejected")
        if (error?.status === "rejected") throw error.reason
        if (bytes !== stat.size || !unchanged(stat, await handle.stat()) || !unchanged(stat, await fs.lstat(source))) {
          throw new Error(`Source changed during upload: ${source}`)
        }
        stats.bytes += bytes
      } finally {
        await handle.close()
      }
      await directory(path.posix.dirname(temp))
      const uploaded = await lstat(temp)
      if (!uploaded?.isFile() || uploaded.size !== stat.size) throw new Error(`Incomplete SFTP upload: ${file}`)
      await action((done) => sftp!.setstat(temp, attrs(stat, same ? before : undefined), done))
      pending.push({ temp, file, before, type })
      stats.uploaded++
    }

    // Breadth-first batches keep the global bound at four even with deep trees;
    // recursive sibling pools would multiply the number of active uploads.
    while (work.length) await each(work.splice(0), (job) => stage(job.source, job.file, job.logical))
    // Revalidate the complete source snapshot before any replacement or pruning.
    for (const source of sources) {
      signal.throwIfAborted()
      if (!unchanged(source.stat, await fs.lstat(source.file)))
        throw new Error(`Source changed during sync: ${source.file}`)
    }

    for (const group of levels(pending)) {
      await each(group, async (job) => {
        await directory(path.posix.dirname(job.file))
        const current = await lstat(job.file)
        if (
          Boolean(current) !== Boolean(job.before) ||
          (current &&
            job.before &&
            (current.mode !== job.before.mode ||
              current.size !== job.before.size ||
              current.mtime !== job.before.mtime))
        ) {
          throw new Error(`Remote entry changed during sync: ${job.file}`)
        }
        if (current?.isDirectory() && (await protectedTree(job.file))) {
          throw new Error(`Cannot replace directory containing excluded descendants: ${job.file}`)
        }
        if (!current || (!current.isDirectory() && job.type !== "directory")) {
          if ((await rename(job.temp, job.file, true)) || (!current && (await rename(job.temp, job.file, false)))) {
            temps.delete(job.temp)
            return
          }
        }
        notes.add(
          "Some replacements require a non-atomic backup/rename; old entries are retained until publication succeeds.",
        )
        const backup = temporary(job.file)
        // Cancellation can lose the reply after the server has moved the entry.
        backups.add(backup)
        await rename(job.file, backup, false)
        try {
          await rename(job.temp, job.file, false)
          temps.delete(job.temp)
        } catch (err) {
          if (!signal.aborted) {
            await rename(backup, job.file, false).then(
              () => backups.delete(backup),
              () => notes.add(`Rollback failed; previous entry retained at ${backup}`),
            )
          }
          throw err
        }
      })
    }

    async function prune(dir: string): Promise<void> {
      for (const entry of await entries(dir)) {
        if (excluded(entry.filename)) continue
        const file = path.posix.join(dir, entry.filename)
        if (!keep.has(file)) {
          await remove(file, true)
          continue
        }
        const stat = await lstat(file)
        if (!stat || kind(stat) !== keep.get(file)) throw new Error(`Remote entry changed before pruning: ${file}`)
        if (stat.isDirectory()) await prune(file)
      }
    }

    // No stale entries or backups are deleted until ALL uploads and publications succeed.
    for (const backup of backups) {
      if (await remove(backup, false)) backups.delete(backup)
      else throw new Error(`Excluded descendants appeared in replacement backup: ${backup}`)
    }
    if (input.delete) await prune(dest)
    // Children precede parents, so directory mtimes survive mkdir/rename/delete.
    for (const group of levels(metadata)) {
      await each(group, async (item) => {
        await directory(path.posix.dirname(item.file))
        const stat = await lstat(item.file)
        if (!stat || kind(stat) !== item.type)
          throw new Error(`Remote entry changed before setting metadata: ${item.file}`)
        await action((done) => sftp!.setstat(item.file, item.attrs, done))
      })
    }
    return {
      ok: true,
      code: 0,
      output: [
        ...notes,
        `Uploaded ${stats.uploaded}, skipped ${stats.skipped}, deleted ${stats.deleted}, bytes ${stats.bytes}.`,
      ].join("\n"),
      remoteCodePath: dest,
      server: remoteServerLabel(input.server),
      stats,
    }
  } catch (err) {
    if (sftp && !signal.aborted) {
      // Only remove confirmed creations. A failed exclusive OPEN/MKDIR/SYMLINK
      // can mean the randomly named path already belonged to someone else.
      for (const [temp, created] of [...temps].reverse()) {
        if (!created) continue
        await remove(temp, false).then(
          (removed) => removed && temps.delete(temp),
          () => undefined,
        )
      }
    }
    if (temps.size) notes.add(`Unpublished staging entries may remain: ${[...temps.keys()].join(", ")}`)
    if (backups.size) notes.add(`Previous entries may be retained at: ${[...backups].join(", ")}`)
    const error = signal.aborted ? signal.reason : err
    return {
      ok: false,
      code: 1,
      output: [error instanceof Error ? error.message : String(error), ...notes].join("\n"),
      remoteCodePath: dest,
      server: remoteServerLabel(input.server),
      stats,
    }
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener("abort", abort)
    signal.removeEventListener("abort", disconnect)
    connection?.client.removeListener("close", closed)
    sftp?.removeListener("close", closed)
    disconnect()
  }
}
