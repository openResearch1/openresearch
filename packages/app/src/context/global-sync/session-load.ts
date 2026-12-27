import type { RootLoadArgs } from "./types"

export async function loadRootSessionsWithFallback(input: RootLoadArgs) {
  // Omitting limit selects a server-default page, not the full session list.
  // Preserve the requested bound and let callers retry failures explicitly.
  const result = await input.list({ directory: input.directory, roots: true, limit: input.limit })
  return {
    data: result.data,
    limit: input.limit,
    limited: true,
  } as const
}

export function estimateRootSessionTotal(input: { count: number; rawCount?: number; limit: number; limited: boolean }) {
  if (!input.limited) return input.count
  if ((input.rawCount ?? input.count) < input.limit) return input.count
  return input.count + 1
}
