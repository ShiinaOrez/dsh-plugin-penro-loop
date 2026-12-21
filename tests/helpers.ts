import { brandString } from '@deepseek-ai/dsh-brand'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'

/**
 * Validate `GenerateOptions` against the REAL `@deepseek-ai/dsh-llm-deepseek` wire serializer.
 * Throws if DeepSeek Messages serialization rejects the message sequence (e.g. unresolved tool calls).
 */
export async function assertDeepSeekWireSerializable(
  options: GenerateOptions,
): Promise<Record<string, unknown>> {
  const dsOpts = resolveAdapterOptions({
    baseURL: 'https://api.deepseek.test/anthropic',
  })
  const dsAdapter = new DeepSeekAdapter({
    options: () => dsOpts,
    resolveAuth: async () => ({
      headers: { 'x-api-key': 'dummy-test-key' },
      credentialHeaders: {},
    }),
    resolveUserId: () => brandString<AnonymousUserId>('penro-test-user'),
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
  })

  let capturedWireBody: Record<string, unknown> | undefined
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    capturedWireBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    throw new Error('DEEPSEEK_WIRE_CAPTURED_OK')
  }) as typeof fetch

  try {
    for await (const _chunk of dsAdapter.stream({
      ...options,
      provider: 'deepseek',
      model: 'deepseek-chat',
    })) {
      // Never reached
    }
  } catch (err) {
    if (capturedWireBody) {
      return capturedWireBody
    }
    throw err
  } finally {
    globalThis.fetch = origFetch
  }
  throw new Error('Expected DeepSeekAdapter serializer to capture wire payload')
}
