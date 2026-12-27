#!/usr/bin/env bun
import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import fs from "node:fs/promises"
import type { Socket } from "node:net"
import os from "node:os"
import path from "node:path"

declare const OPENCODE_SSH_SMOKE: boolean

// Local portability checks exercise the library, not Windows routing. CI must be native.
assert(
  process.platform === "win32" || (!process.env.CI && process.argv.includes("--allow-non-windows")),
  "Run on native Windows, or use --allow-non-windows locally for a library-only check",
)
if (typeof OPENCODE_SSH_SMOKE === "undefined") {
  assert(!process.argv.includes("--compiled"), "--compiled is reserved for the built executable")
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-windows-ssh-"))
  try {
    const exe = path.join(dir, process.platform === "win32" ? "smoke.exe" : "smoke")
    const build = await Bun.build({
      entrypoints: [import.meta.path],
      conditions: ["browser"],
      tsconfig: path.resolve(import.meta.dir, "../tsconfig.json"),
      define: { OPENCODE_SSH_SMOKE: "true" },
      plugins: [
        {
          name: "no-native-ssh-dependencies",
          setup(build) {
            build.onResolve({ filter: /^(cpu-features|bun-pty)$|\.node$/ }, (args) => {
              throw new Error(`Standalone SSH must not depend on ${args.path}`)
            })
          },
        },
      ],
      compile: {
        outfile: exe,
        autoloadBunfig: false,
        autoloadDotenv: false,
        autoloadTsconfig: true,
        autoloadPackageJson: true,
        execArgv: ["--use-system-ca", "--"],
      },
    })
    assert(build.success, build.logs.map(String).join("\n"))
    const child = Bun.spawn([exe, "--compiled", ...process.argv.slice(2)], {
      cwd: dir,
      env: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        CI: process.env.CI,
        PATH: "",
        NODE_PATH: "",
        HOME: dir,
        USERPROFILE: dir,
        OPENCODE_TEST_HOME: dir,
        TEMP: dir,
        TMP: dir,
      },
      stdout: "pipe",
      stderr: "inherit",
      timeout: 60_000,
    })
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()])
    assert.equal(code, 0, "Standalone SSH executable failed or timed out")
    assert.match(output, /Windows SSH standalone smoke passed/)
    console.log(output.trim())
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
} else {
  assert(process.argv.includes("--compiled"))
  assert.equal(process.env.PATH, "")
  assert.deepEqual(await fs.readdir(process.cwd()), [path.basename(process.execPath)])
  for (const command of ["ssh", "sshpass", "rsync", "bash"]) assert.equal(Bun.which(command), null)
  const [{ Server }, { connect, exec }, { shell }, { sync }] = await Promise.all([
    import("ssh2"),
    import("../src/research/windows/client"),
    import("../src/research/windows/shell"),
    import("../src/research/windows/sync"),
  ])
  // Disable real identities/agents; the password and generated host key stay in memory.
  await Bun.write(
    ".ssh/config",
    "Host *\n  IdentityAgent none\n  IdentityFile none\n  PreferredAuthentications password\n",
  )
  await fs.mkdir("empty")
  const sockets = new Set<Socket>()
  const attrs = { mode: 0o40755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 }
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })
  const server = new Server({ hostKeys: [key] }, (client) => {
    const socket = Reflect.get(client, "_sock") as Socket
    sockets.add(socket)
    socket.once("end", () => socket.destroy())
    socket.once("close", () => sockets.delete(socket))
    client.on("error", () => {})
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "smoke" && ctx.password === "loopback-only") return ctx.accept()
      ctx.reject(["password"])
    })
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept()
        session.on("exec", (accept, _reject, info) => {
          const channel = accept()
          channel.write(info.command)
          channel.stderr.write(" stderr")
          channel.exit(7)
          channel.end()
        })
        session.on("pty", (accept, _reject, info) => {
          assert.equal(info.term, "xterm-256color")
          accept?.()
        })
        session.on("shell", (accept) => {
          const channel = accept()
          channel.once("data", (data: Buffer) => {
            channel.write(data)
            channel.exit(7)
            channel.end()
          })
        })
        // An empty-directory sync needs only these SFTP v3 requests; file transfers live in windows-sync.test.ts.
        session.on("sftp", (accept) => {
          const sftp = accept()
          sftp.on("REALPATH", (id, file) =>
            sftp.name(id, [{ filename: file === "." ? "/home/smoke" : file, longname: "", attrs }]),
          )
          sftp.on("LSTAT", (id, file) => {
            assert.equal(file, "/smoke")
            sftp.attrs(id, attrs)
          })
          sftp.on("SETSTAT", (id, file) => {
            assert.equal(file, "/smoke")
            sftp.status(id, 0)
          })
        })
      })
    })
  })
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
    const address = server.address()
    assert(address && typeof address !== "string")
    const cfg = {
      mode: "direct" as const,
      address: "127.0.0.1",
      port: address.port,
      user: "smoke",
      password: "loopback-only",
    }
    await assert.rejects(connect({ ...cfg, password: "wrong-local-password" }, { timeout: 5000 }), /authentication/i)
    assert.deepEqual(await exec(cfg, "smoke", { timeout: 5000 }), { ok: false, code: 7, output: "smoke stderr" })
    const terminal = await shell(cfg)
    try {
      assert.equal(terminal.pid, undefined)
      const output: string[] = []
      terminal.onData((chunk) => output.push(chunk))
      const exited = new Promise<number>((resolve) => terminal.onExit((event) => resolve(event.exitCode)))
      terminal.write("shell input\r")
      assert.equal(await exited, 7)
      assert.equal(output.join(""), "shell input\r")
    } finally {
      terminal.kill()
    }
    const result = await sync({ server: cfg, codePath: "empty", remoteCodePath: "/smoke", timeout: 5000 })
    assert(result.ok, result.output)
    assert.equal(result.stats.directories, 1)
  } finally {
    sockets.forEach((socket) => socket.destroy())
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  console.log(`Windows SSH standalone smoke passed (${process.platform})`)
}
