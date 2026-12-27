import { describe, expect, test } from "bun:test"

import { createOpenAI } from "@ai-sdk/openai"

describe("OpenAI explicit service tiers", () => {
  for (const api of ["responses", "chat"] as const) {
    for (const tier of ["priority", "flex", undefined] as const) {
      for (const model of ["gpt-6-astra", "unknown-upstream-api-id"]) {
        test(`${api} preserves ${tier ?? "omitted"} service tier for ${model}`, async () => {
          const requests: Record<string, unknown>[] = []
          const provider = createOpenAI({
            apiKey: "test",
            baseURL: "https://openai.invalid/v1",
            fetch: Object.assign(
              async (url: RequestInfo | URL, init?: RequestInit) => {
                expect(String(url)).toBe(`https://openai.invalid/v1/${api === "chat" ? "chat/completions" : api}`)
                requests.push(JSON.parse(String(init?.body)))
                return Response.json(
                  api === "chat"
                    ? {
                        id: "chatcmpl-test",
                        created: 0,
                        model,
                        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
                        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                      }
                    : {
                        id: "resp-test",
                        created_at: 0,
                        model,
                        output: [],
                        usage: { input_tokens: 1, output_tokens: 1 },
                      },
                )
              },
              { preconnect: globalThis.fetch.preconnect },
            ),
          })
          const result = await provider[api](model).doGenerate({
            prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
            providerOptions: {
              openai: { reasoningEffort: "high", ...(tier === undefined ? {} : { serviceTier: tier }) },
            },
          })

          expect(requests).toHaveLength(1)
          expect(requests[0].model).toBe(model)
          if (tier === undefined) expect(requests[0]).not.toHaveProperty("service_tier")
          if (tier !== undefined) expect(requests[0].service_tier).toBe(tier)
          expect(
            result.warnings.filter((warning) => warning.type === "unsupported" && warning.feature === "serviceTier"),
          ).toEqual([])
        })
      }
    }
  }
})
