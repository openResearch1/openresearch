import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Instance } from "@/project/instance"
import z from "zod"

export namespace SessionStatus {
  const steering = z.object({ runID: z.string(), pending: z.number() }).optional()
  export const Info = z
    .union([
      z.object({
        type: z.literal("idle"),
      }),
      z.object({
        type: z.literal("retry"),
        steering,
        attempt: z.number(),
        message: z.string(),
        next: z.number(),
      }),
      z.object({
        type: z.literal("busy"),
        steering,
      }),
    ])
    .meta({
      ref: "SessionStatus",
    })
  export type Info = z.infer<typeof Info>

  export const Event = {
    Status: BusEvent.define(
      "session.status",
      z.object({
        sessionID: z.string(),
        status: Info,
      }),
    ),
    // deprecated
    Idle: BusEvent.define(
      "session.idle",
      z.object({
        sessionID: z.string(),
      }),
    ),
  }

  const state = Instance.state(() => {
    const data: Record<string, Info> = {}
    return data
  })

  export function get(sessionID: string) {
    return (
      state()[sessionID] ?? {
        type: "idle",
      }
    )
  }

  export function list() {
    return state()
  }

  export function set(sessionID: string, status: Info) {
    // Update state BEFORE publishing so subscribers that synchronously call
    // get() from their handler observe the new status. Otherwise Idle
    // handlers (e.g. CollabAutoWake.maybeWakeOrBlock) synchronously see the
    // stale `busy` value still in the map and bail out, missing the wake.
    if (status.type === "idle") {
      delete state()[sessionID]
    } else {
      // Processor start/retry events belong to the same loop until it goes idle.
      const previous = get(sessionID)
      if (!status.steering && previous.type !== "idle" && previous.steering) {
        status = { ...status, steering: previous.steering }
      }
      state()[sessionID] = status
    }
    Bus.publish(Event.Status, {
      sessionID,
      status,
    })
    if (status.type === "idle") {
      // deprecated
      Bus.publish(Event.Idle, {
        sessionID,
      })
    }
  }
}
