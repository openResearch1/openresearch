import { lookup } from "node:dns/promises"

import type { RemoteServerConfig } from "../remote-server"

type Stage = {
  name: "config" | "dns" | "ssh" | "sftp" | "bash" | "screen" | "pty" | "forward"
  status: "passed" | "failed" | "untested"
  message: string
}

export async function probe(server: RemoteServerConfig, opts?: { signal?: AbortSignal; timeout?: number }) {
  if (process.platform !== "win32") return { supported: false, ok: null, stages: [] as Stage[] }

  const stages: Stage[] = (["config", "dns", "ssh", "sftp", "bash", "screen", "pty", "forward"] as const).map(
    (name) => ({
      name,
      status: "untested",
      message:
        name === "pty" || name === "forward"
          ? "Not actively tested by this probe."
          : "Not tested because a prerequisite failed or the probe was cancelled.",
    }),
  )
  const timeout = Math.max(1, Math.min(opts?.timeout || 10_000, 10_000))
  const report = () => ({
    supported: true,
    ok: !opts?.signal?.aborted && stages.slice(0, 6).every((stage) => stage.status !== "failed"),
    stages,
  })

  // Only fixed messages are returned: config errors and remote output can contain secrets.
  async function run<T>(name: Stage["name"], message: string, task: (signal: AbortSignal) => Promise<T>) {
    const stage = stages.find((stage) => stage.name === name)!
    if (opts?.signal?.aborted) return
    const controller = new AbortController()
    const abort = () => controller.abort()
    const timer = setTimeout(abort, timeout)
    opts?.signal?.addEventListener("abort", abort, { once: true })
    const pending = Promise.withResolvers<never>()
    const stop = () => pending.reject(new Error("Probe cancelled or timed out"))
    controller.signal.addEventListener("abort", stop, { once: true })
    try {
      const value = await Promise.race([task(controller.signal), pending.promise])
      stage.status = "passed"
      stage.message = message
      return { value }
    } catch (err) {
      const message = err instanceof Error ? err.message : ""
      const hints: [RegExp, string][] = [
        [
          /^SSH (?:connection|command) timed out$|^Timed out while waiting for handshake$/,
          "SSH operation timed out. Check ConnectTimeout and connectivity.",
        ],
        [
          /^ProxyCommand executable not found:/,
          "ProxyCommand executable was not found. Check its first executable name and Windows PATH (for example, ssh.exe or ncat.exe), or use an absolute executable path.",
        ],
        [
          /^ProxyCommand (shell operators|could not start|exited|transport closed)|^(Invalid|Unterminated|Empty) ProxyCommand/,
          "ProxyCommand failed. Check its executable, quoting, and arguments. Shell operators require an explicitly configured shell executable.",
        ],
        [
          /^ProxyJump cycle or maximum hop count exceeded$/,
          "ProxyJump contains a cycle or too many hops. Check the jump host configuration.",
        ],
        [
          /^SSH agent unavailable:.*(?:Pageant|pagent\.exe)|^Pageant is unavailable/,
          "Pageant is unavailable. Standalone builds do not bundle pagent.exe; use the Windows OpenSSH agent instead.",
        ],
        [
          /^SSH agent (unavailable|did not respond)/,
          "The SSH agent is unavailable or unresponsive. Start the agent and check IdentityAgent or SSH_AUTH_SOCK.",
        ],
        [
          /^SSH identity is encrypted or unsupported/,
          "The SSH identity is encrypted or unsupported. Unlock it in an OpenSSH agent; the login password is not used as a key passphrase.",
        ],
        [
          /^No usable SSH credentials:/,
          "No usable SSH credentials. Configure a password, IdentityFile, or an unlocked OpenSSH agent key.",
        ],
        [
          /^Cannot read SSH (public )?identity:/,
          "The SSH identity file could not be read. Check IdentityFile and local file permissions.",
        ],
        [
          /^All configured authentication methods failed$/,
          "SSH authentication was rejected. Check the user, password, key, and enabled authentication methods.",
        ],
        [
          /^SSH connection (lost|closed)/,
          "The SSH connection closed before this check completed. Check the network and SSH server, then retry.",
        ],
        [
          /^Windows SSH config .*: unsupported Match condition: exec\b/,
          "Windows SSH configuration does not support Match exec. Use supported Host or Match host/user rules instead.",
        ],
        [
          /^Windows SSH config .*: unsupported directive: (?:CertificateFile|Canonicalize\w*)$/i,
          "Windows SSH configuration does not support certificates or hostname canonicalization. Use an ordinary key or agent and an explicit HostName.",
        ],
      ]
      stage.status = "failed"
      stage.message = controller.signal.aborted
        ? opts?.signal?.aborted
          ? "Probe cancelled."
          : `Operation timed out after ${timeout} ms.`
        : (hints.find(([pattern]) => pattern.test(message))?.[1] ??
          {
            config: "Could not resolve Windows SSH configuration. Check the config file and supported directives.",
            dns: "Host name resolution failed. Check the host name and DNS settings.",
            ssh: "SSH connection or authentication failed. Check connectivity, credentials, and SSH configuration.",
            sftp: "SFTP is not ready. Check that the server enables SFTP and permits access to the home directory.",
            bash: "Remote bash check failed. Ensure bash is installed and available to SSH commands.",
            screen: "Remote screen check failed. Ensure screen is installed and available to bash.",
            pty: "Not tested.",
            forward: "Not tested.",
          }[name])
    } finally {
      clearTimeout(timer)
      opts?.signal?.removeEventListener("abort", abort)
      controller.signal.removeEventListener("abort", stop)
    }
  }

  const config = await run("config", "Windows SSH configuration resolved.", async () => {
    const { resolve } = await import("./config")
    return resolve(server)
  })
  if (!config) return { ...report(), ok: false }

  // A jump host or ProxyCommand may resolve the target in a different DNS domain.
  if (config.value.jumps.length || config.value.proxy) {
    stages[1].message = "Local DNS not tested for a proxied target; name resolution is delegated to the SSH transport."
  } else {
    const dns = await run("dns", "Host name resolved.", () => lookup(config.value.host))
    if (!dns) return { ...report(), ok: false }
  }

  const ssh = await run("ssh", "SSH connection authenticated.", async (signal) => {
    const transport = await import("./client")
    signal.throwIfAborted()
    const connection = await transport.connect(server, { signal, timeout })
    if (signal.aborted) {
      connection.close()
      signal.throwIfAborted()
    }
    return { transport, connection }
  })
  if (!ssh) return { ...report(), ok: false }

  try {
    await run(
      "sftp",
      "SFTP subsystem ready; home path resolved (write access not tested).",
      (signal) =>
        new Promise<void>((resolve, reject) => {
          ssh.value.connection.client.sftp((err, sftp) => {
            if (err) return reject(err)
            if (signal.aborted) return sftp.end()
            const stop = () => sftp.end()
            signal.addEventListener("abort", stop, { once: true })
            sftp.once("error", reject)
            sftp.once("close", () => {
              signal.removeEventListener("abort", stop)
              reject(new Error("SFTP closed"))
            })
            sftp.realpath(".", (err) => {
              signal.removeEventListener("abort", stop)
              if (err) reject(err)
              else resolve()
              sftp.end()
            })
          })
        }),
    )
  } finally {
    ssh.value.connection.close()
  }

  const bash = await run("bash", "Remote bash is available.", async (signal) => {
    const result = await ssh.value.transport.exec(server, "bash -lc 'command -v bash >/dev/null 2>&1'", {
      signal,
      timeout,
    })
    if (!result.ok) throw new Error("Bash check failed")
  })
  if (!bash) return { ...report(), ok: false }

  await run("screen", "Remote screen is available (no session started).", async (signal) => {
    const result = await ssh.value.transport.exec(server, "bash -lc 'command -v screen >/dev/null 2>&1'", {
      signal,
      timeout,
    })
    if (!result.ok) throw new Error("Screen check failed")
  })
  return report()
}
