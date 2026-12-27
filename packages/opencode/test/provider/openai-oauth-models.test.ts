import { expect, test } from "bun:test"

import { createOpenAI } from "@ai-sdk/openai"

import { Auth } from "../../src/auth"
import { ModelsDev } from "../../src/provider/models"
import { Provider } from "../../src/provider/provider"
import { ProviderTransform } from "../../src/provider/transform"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"

for (const id of ["gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol"]) {
  for (const oauth of [false, true]) {
    test(`${id} ${oauth ? "OAuth" : "API"} limits, efforts, and wire options`, async () => {
      const catalog = (await ModelsDev.get()).openai.models
      const previous = catalog[id]
      // Seed catalog data locally: no discovery or inference request is needed.
      catalog[id] = { ...structuredClone(catalog["gpt-6-astra"]), id, name: id }
      if (id === "gpt-6.1-sol") catalog[id].limit = { context: 1_050_000, input: 922_000, output: 128_000 }
      const limit = { ...catalog[id].limit }
      await using tmp = await tmpdir()
      await Auth.set(
        "openai",
        oauth
          ? { type: "oauth", access: "test", refresh: "test", expires: Date.now() + 60_000 }
          : { type: "api", key: "test" },
      )
      try {
        await Instance.provide({
          directory: tmp.path,
          fn: async () => {
            const model = await Provider.getModel("openai", id)
            expect(model.limit).toEqual(
              oauth && id !== "gpt-6.1-sol" ? { context: 400_000, output: limit.output } : limit,
            )
            expect(Object.keys(model.variants ?? {})).toEqual([
              ...(oauth || id === "gpt-6.1-sol" ? [] : ["none"]),
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
            ])
            if (oauth) expect(model.capabilities.fast).toBe(true)
            expect(model.options).not.toHaveProperty("oauth")

            const requests: Record<string, unknown>[] = []
            const sdk = createOpenAI({
              apiKey: "test",
              baseURL: "https://openai.invalid/v1",
              fetch: Object.assign(
                async (url: RequestInfo | URL, init?: RequestInit) => {
                  expect(String(url)).toBe("https://openai.invalid/v1/responses")
                  requests.push(JSON.parse(String(init?.body)))
                  return Response.json({
                    id: "resp-test",
                    created_at: 0,
                    model: id,
                    output: [],
                    usage: { input_tokens: 1, output_tokens: 1 },
                  })
                },
                { preconnect: globalThis.fetch.preconnect },
              ),
            }).responses(model.api.id)
            const result = await sdk.doGenerate({
              prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
              providerOptions: ProviderTransform.providerOptions(model, {
                ...model.options,
                ...model.variants!.max,
                serviceTier: "priority",
              }),
            })
            expect(requests).toHaveLength(1)
            expect(requests[0]).toMatchObject({
              model: id,
              reasoning: { effort: "max" },
              service_tier: "priority",
            })
            expect(requests[0]).not.toHaveProperty("oauth")
            expect(requests[0]).not.toHaveProperty("forceReasoning")
            expect(result.warnings).toEqual([])
          },
        })
      } finally {
        await Auth.remove("openai")
        if (previous) catalog[id] = previous
        if (!previous) delete catalog[id]
      }
    })
  }
}
