import { Langfuse } from 'langfuse';
const client =
  process.env.AGENT_TRACE === 'true'
    ? new Langfuse({
        flushAt: 1,
        baseUrl: process.env.LANGFUSE_BASEURL || process.env.LANGFUSE_BASE_URL || undefined,
      })
    : null;
export async function trace(
  run: string,
  name: string,
  start: number,
  metrics: Record<string, number | string | boolean>,
) {
  if (!client) return;
  try {
    const root = client.trace({ id: run, name: 'CodeSphere', sessionId: run });
    const info = { name, startTime: new Date(start), endTime: new Date(), metadata: metrics };
    if (name === 'model')
      root.generation({
        ...info,
        model: String(metrics.model),
        input: { stage: metrics.stage },
        output: { type: metrics.response },
        usage: {
          input: Number(metrics.input),
          output: Number(metrics.output),
          totalCost: Number(metrics.cost),
        },
      });
    else root.span(info);
  } catch {
    /* tracing is optional */
  }
}
