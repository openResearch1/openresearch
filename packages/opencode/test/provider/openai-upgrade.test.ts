import { describe, expect, test } from "bun:test"

import { createOpenAI } from "@ai-sdk/openai"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { jsonSchema, streamText } from "ai"

import type { Provider } from "../../src/provider/provider"
import { Session } from "../../src/session"

function sse(events: Record<string, unknown>[]) {
  return events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join("")
}

function model(body: string | ReadableStream<Uint8Array>, requests: Record<string, unknown>[] = []) {
  return createOpenAI({
    apiKey: "test",
    baseURL: "https://openai.invalid/v1",
    fetch: Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe("https://openai.invalid/v1/responses")
        requests.push(JSON.parse(String(init?.body)))
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } })
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  }).responses("gpt-6-astra")
}

describe("OpenAI upgrade streams", () => {
  test("Responses assembles a streamed tool call and replays its call_id and output", async () => {
    const requests: Record<string, unknown>[] = []
    const item = { type: "function_call", id: "fc-test", call_id: "call-test", name: "lookup" }
    const sdk = model(
      sse([
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: '{"value":' },
        { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: "12}" },
        { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: '{"value":12}' },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: { ...item, arguments: '{"value":12}', status: "completed" },
        },
        { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
      ]),
      requests,
    )
    const inputs: { value: number }[] = []
    const tools = {
      lookup: {
        inputSchema: jsonSchema<{ value: number }>({
          type: "object",
          properties: { value: { type: "number" } },
          required: ["value"],
          additionalProperties: false,
        }),
        execute: async (input: { value: number }) => {
          inputs.push(input)
          return `value=${input.value}`
        },
      },
    }
    const result = streamText({
      model: sdk,
      prompt: "Look up 12",
      tools,
      providerOptions: { openai: { store: false } },
      maxRetries: 0,
    })
    const parts = await Array.fromAsync(result.fullStream)
    expect(parts.filter((part) => part.type === "error")).toEqual([])
    expect(
      parts
        .filter((part) => part.type === "tool-input-delta")
        .map((part) => part.delta)
        .join(""),
    ).toBe('{"value":12}')
    expect(await result.toolCalls).toMatchObject([
      { toolCallId: "call-test", toolName: "lookup", input: { value: 12 } },
    ])
    expect(await result.toolResults).toMatchObject([{ toolCallId: "call-test", output: "value=12" }])
    expect(inputs).toEqual([{ value: 12 }])
    expect(await result.finishReason).toBe("tool-calls")

    const replay = streamText({
      model: sdk,
      messages: (await result.response).messages,
      tools,
      providerOptions: { openai: { store: false } },
      maxRetries: 0,
    })
    expect(await replay.toolResults).toMatchObject([{ toolCallId: "call-test", output: "value=12" }])
    expect(requests).toHaveLength(2)
    expect(requests[1].input).toEqual([
      { type: "function_call", call_id: "call-test", name: "lookup", arguments: '{"value":12}' },
      { type: "function_call_output", call_id: "call-test", output: "value=12" },
    ])
  }, 2000)

  test("Chat waits for EOF before finalizing already-parsable tool arguments", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value
      },
    })
    controller!.enqueue(
      new TextEncoder().encode(
        sse([
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-test",
                      type: "function",
                      function: { name: "lookup", arguments: '{"value":12}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: " \n" } }] } }] },
          { choices: [{ index: 0, delta: { content: "marker" }, finish_reason: "tool_calls" }] },
        ]),
      ),
    )
    const sdk = createOpenAI({
      apiKey: "test",
      baseURL: "https://openai.invalid/v1",
      fetch: Object.assign(
        async (url: RequestInfo | URL) => {
          expect(String(url)).toBe("https://openai.invalid/v1/chat/completions")
          return new Response(body, { headers: { "Content-Type": "text/event-stream" } })
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    }).chat("gpt-6-astra")
    const { stream } = await sdk.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Look up 12" }] }],
    })
    const reader = stream.getReader()
    const parts: LanguageModelV3StreamPart[] = []
    try {
      // The marker proves both argument chunks were processed, without a timing-based assertion.
      while (true) {
        const part = await reader.read()
        if (part.done) throw new Error("Stream ended before marker")
        parts.push(part.value)
        if (part.value.type === "text-delta" && part.value.delta === "marker") break
      }
      expect(parts.filter((part) => ["tool-call", "tool-input-end", "error"].includes(part.type))).toEqual([])
      controller!.close()
      while (true) {
        const part = await reader.read()
        if (part.done) break
        parts.push(part.value)
      }
      expect(
        parts
          .filter((part) => part.type === "tool-input-delta")
          .map((part) => part.delta)
          .join(""),
      ).toBe('{"value":12} \n')
      expect(parts.filter((part) => part.type === "tool-input-end")).toEqual([
        { type: "tool-input-end", id: "call-test" },
      ])
      expect(parts.filter((part) => part.type === "tool-call")).toEqual([
        { type: "tool-call", toolCallId: "call-test", toolName: "lookup", input: '{"value":12} \n' },
      ])
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
    } finally {
      await reader.cancel()
    }
  }, 2000)

  for (const event of [
    { type: "response.failed", response: { error: { code: "insufficient_quota", message: "Quota exhausted" } } },
    {
      type: "response.failed",
      response: { error: { code: "insufficient_quota", message: "Quota exhausted" }, usage: null },
    },
    { type: "error", code: "insufficient_quota", message: "Quota exhausted", param: null },
    {
      type: "error",
      error: { type: "insufficient_quota", code: "insufficient_quota", message: "Quota exhausted", param: null },
    },
  ]) {
    test(`surfaces early ${JSON.stringify(event)} without waiting for EOF`, async () => {
      // Keep the HTTP 200 body open: recognizing the error must not depend on EOF.
      let timeout: ReturnType<typeof setTimeout> | undefined
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse([event])))
          timeout = setTimeout(() => controller.error(new Error("Upstream error was not recognized before EOF")), 1000)
        },
      })
      try {
        await expect(
          model(body).doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
          }),
        ).rejects.toMatchObject({ message: "Quota exhausted" })
      } finally {
        clearTimeout(timeout)
      }
    }, 2000)
  }

  for (const phase of ["commentary", "final_answer"] as const) {
    test(`streams text, replays encrypted reasoning and ${phase}, and normalizes cache usage`, async () => {
      const requests: Record<string, unknown>[] = []
      const sdk = model(
        sse([
          { type: "response.created", response: { id: "resp-test", created_at: 0, model: "gpt-6-astra" } },
          { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs-test" } },
          { type: "response.reasoning_summary_part.added", item_id: "rs-test", summary_index: 0 },
          { type: "response.reasoning_summary_text.delta", item_id: "rs-test", summary_index: 0, delta: "Thinking" },
          { type: "response.reasoning_summary_part.done", item_id: "rs-test", summary_index: 0 },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "reasoning",
              id: "rs-test",
              encrypted_content: "encrypted-test",
              summary: [{ type: "summary_text", text: "Thinking" }],
            },
          },
          { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg-test", phase } },
          {
            type: "response.output_text.delta",
            item_id: "msg-test",
            output_index: 1,
            content_index: 0,
            delta: "Hello",
          },
          {
            type: "response.output_text.delta",
            item_id: "msg-test",
            output_index: 1,
            content_index: 0,
            delta: " world",
          },
          { type: "response.output_item.done", output_index: 1, item: { type: "message", id: "msg-test", phase } },
          {
            type: "response.completed",
            response: {
              usage: {
                input_tokens: 10_000,
                input_tokens_details: { cached_tokens: 6000, cache_write_tokens: 2000 },
                output_tokens: 100,
                output_tokens_details: { reasoning_tokens: 20 },
              },
            },
          },
        ]),
        requests,
      )
      const options = { openai: { store: false, include: ["reasoning.encrypted_content"] } }
      const result = streamText({ model: sdk, prompt: "Hello", providerOptions: options, maxRetries: 0 })
      const parts = await Array.fromAsync(result.fullStream)
      expect(parts.filter((part) => part.type === "error")).toEqual([])
      expect(parts.filter((part) => part.type === "text-delta").map((part) => part.text)).toEqual(["Hello", " world"])
      expect(await result.text).toBe("Hello world")
      expect(await result.finishReason).toBe("stop")
      expect(await result.content).toMatchObject([
        {
          type: "reasoning",
          text: "Thinking",
          providerMetadata: { openai: { itemId: "rs-test", reasoningEncryptedContent: "encrypted-test" } },
        },
        { type: "text", text: "Hello world", providerMetadata: { openai: { itemId: "msg-test", phase } } },
      ])

      expect(
        Session.getUsage({
          model: { cost: { input: 0, output: 0, cache: { read: 0, write: 0 } } } as Provider.Model,
          usage: await result.usage,
          metadata: await result.providerMetadata,
        }).tokens,
      ).toEqual({ total: 10_100, input: 2000, output: 80, reasoning: 20, cache: { read: 6000, write: 2000 } })

      const replay = streamText({
        model: sdk,
        messages: [...(await result.response).messages, { role: "user", content: "Continue" }],
        providerOptions: options,
        maxRetries: 0,
      })
      expect(await replay.text).toBe("Hello world")
      expect(requests).toHaveLength(2)
      expect(requests[1]).toMatchObject({
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
        input: [
          {
            type: "reasoning",
            encrypted_content: "encrypted-test",
            summary: [{ type: "summary_text", text: "Thinking" }],
          },
          { role: "assistant", phase, content: [{ type: "output_text", text: "Hello world" }] },
          { role: "user", content: [{ type: "input_text", text: "Continue" }] },
        ],
      })
    }, 2000)
  }
})
