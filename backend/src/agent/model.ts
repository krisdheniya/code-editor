import '../config';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { setTimeout as sleep } from 'node:timers/promises';
export type Spec = { description: string; input: z.ZodTypeAny };
const env = process.env;
export const ollama = env.OLLAMA_URL || 'http://localhost:11434';
type Provider = (model: string, prompt: string, limit: number, signal: AbortSignal) => Promise<Response>;
const providers: Record<string, Provider> = {
  gemini: (model, prompt, limit, signal) =>
    fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' +
        encodeURIComponent(model) +
        ':streamGenerateContent?alt=sse',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY! },
        signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', maxOutputTokens: limit },
        }),
      },
    ),
  ollama: (model, prompt, limit, signal) =>
    fetch(ollama + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        model,
        prompt,
        stream: true,
        format: 'json',
        options: { num_predict: limit },
      }),
    }),
};
export const models = [
  ...(env.GEMINI_API_KEY && env.GEMINI_MODEL
    ? [
        {
          provider: 'gemini',
          model: env.GEMINI_MODEL,
          input: Number(env.GEMINI_INPUT_USD || 0),
          output: Number(env.GEMINI_OUTPUT_USD || 0),
        },
      ]
    : []),
  ...(env.OLLAMA_MODEL ? [{ provider: 'ollama', model: env.OLLAMA_MODEL, input: 0, output: 0 }] : []),
];
export const decision = z.object({ name: z.string(), args: z.record(z.unknown()) }).strict();
export async function decode(response: Response, progress: () => void) {
  if (!response.ok || !response.body) throw Error('Provider unavailable');
  let buffer = '',
    answer = '',
    input = 0,
    output = 0,
    last = 0;
  const decoder = new TextDecoder();
  function line(raw: string) {
    const data = raw.replace(/^data:\s*/, '').trim();
    if (!data || data === '[DONE]' || data.startsWith(':')) return;
    const chunk = JSON.parse(data);
    answer +=
      chunk.response ??
      chunk.candidates?.[0]?.content?.parts
        ?.filter((p: any) => !p.thought)
        .map((p: any) => p.text)
        .join('') ??
      '';
    if (answer.length > 120000) throw Error('Response too large');
    const usage = chunk.usageMetadata;
    input = usage?.promptTokenCount ?? chunk.prompt_eval_count ?? input;
    output =
      usage?.totalTokenCount != null ? usage.totalTokenCount - input : (chunk.eval_count ?? output);
    if (Date.now() - last > 1000) {
      progress();
      last = Date.now();
    }
  }
  for await (const part of response.body as any) {
    buffer += decoder.decode(part, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const raw of lines) line(raw);
  }
  line(buffer + decoder.decode());
  if (!input || !output) throw Error('Missing usage');
  let call;
  try {
    call = decision.parse(JSON.parse(answer));
  } catch {
    /* billed malformed JSON is counted */
  }
  return { call, input, output };
}
export function instructions(tools: Record<string, Spec>) {
  const convert = zodToJsonSchema as (s: unknown) => unknown;
  return (
    '\nRespond with ONLY a JSON object {"name":"finish","args":{...}} or another listed action with its args. No Markdown. Argument schemas: ' +
    JSON.stringify(
      Object.fromEntries(
        Object.entries(tools).map(([name, s]) => [
          name,
          { description: s.description, schema: convert(s.input) },
        ]),
      ),
    )
  );
}
export class ProviderFailure extends Error {}
export async function request(
  index: number,
  prompt: string,
  limit: number,
  signal: AbortSignal,
  progress: () => void,
) {
  const failures = new Set<string>();
  for (const m of models.slice(index)) {
    let status = 0;
    for (let i = 0; i < 2; i++) {
      signal.throwIfAborted();
      try {
        const response = await providers[m.provider](
          m.model,
          prompt,
          limit,
          AbortSignal.any([signal, AbortSignal.timeout(Number(env.LLM_TIMEOUT_MS || 90000))]),
        );
        status = response.status;
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as {
            error?: { status?: string; message?: string };
          } | null;
          const category = body?.error?.status;
          const message = body?.error?.message;
          const reason = typeof category === 'string' && /^[A-Z_]{1,40}$/.test(category) ? category : '';
          failures.add(
            m.provider +
              ' HTTP ' +
              status +
              ' ' +
              reason +
              (/limit: 0\b/i.test(String(message)) ? ' (zero quota)' : ''),
          );
          if (status < 500 && status !== 429 && status !== 408) break;
          throw Error('HTTP failure');
        }
        const result = await decode(response, progress);
        return {
          ...result,
          model: m.model,
          provider: m.provider,
          cost: (result.input * m.input + result.output * m.output) / 1e6,
        };
      } catch {
        if (status === 200 || !status)
          failures.add(m.provider + (status ? ' invalid stream' : ' connection failed'));
        if (i === 0) await sleep(1000, undefined, { signal });
      }
    }
  }
  throw new ProviderFailure([...failures].join(', ') || 'No configured provider');
}
