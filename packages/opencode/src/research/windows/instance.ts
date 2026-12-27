import { Instance } from "../../project/instance"
import type { RemoteServerConfig } from "../remote-server"
import { acquire, identity } from "./tunnel"

const state = Instance.state(
  () => ({ disposed: false, leases: new Map<string, { key: string; pending: ReturnType<typeof acquire> }>() }),
  async (state) => {
    state.disposed = true
    await Promise.all(
      [...state.leases.values()].map((entry) =>
        entry.pending.then(
          (lease) => lease.dispose(),
          () => {},
        ),
      ),
    )
    state.leases.clear()
  },
)

export async function ensure(server: RemoteServerConfig) {
  if (!server.network || server.network.mode !== "tunnel") return { enabled: false as const }
  const current = state()
  const id = await identity(server)
  while (true) {
    if (current.disposed) throw new Error("Project instance disposed during SSH tunnel startup")
    const previous = current.leases.get(id.slot)
    const entry = previous?.key === id.key ? previous : { key: id.key, pending: acquire(server, id) }
    if (entry !== previous) {
      // Publish before awaiting. Concurrent callers must share this exact acquisition and reference.
      current.leases.set(id.slot, entry)
      void previous?.pending.then(
        (lease) => lease.dispose(),
        () => {},
      )
    }
    const lease = await entry.pending.catch((err) => {
      if (current.leases.get(id.slot) === entry) current.leases.delete(id.slot)
      throw err
    })
    if (current.disposed) {
      await lease.dispose()
      throw new Error("Project instance disposed during SSH tunnel startup")
    }
    if (current.leases.get(id.slot) !== entry) {
      if (current.leases.get(id.slot)?.key === id.key) continue
      throw new Error("SSH tunnel configuration superseded during startup")
    }
    if (lease.signal?.aborted) {
      // Only the observer of this exact stale entry may remove it. Other waiters join its replacement.
      current.leases.delete(id.slot)
      if (entry !== previous) {
        await lease.dispose()
        throw lease.signal.reason
      }
      void lease.dispose()
      continue
    }
    const { dispose, signal, ...result } = lease
    return result
  }
}
