import { z } from 'zod';
import { createHash } from 'crypto';
import { pool, query } from '../db/client';
export const document = z
  .object({
    source: z
      .string()
      .max(160)
      .regex(/^[\w-]+(?:\.[\w-]+)*\.(md|txt|rst|html|py|js|ts|tsx|java|go|rs|json|yaml)$/i)
      .refine((s) => !/(secret|credential|password|token|private|\.env|^env\.|benchmark)/i.test(s)),
    content: z
      .string()
      .min(1)
      .max(60000)
      .refine(
        (s) =>
          !/(-----BEGIN .*PRIVATE KEY|sk-[\w-]{12}|AKIA[A-Z0-9]{16}|bearer\s+\S+|(?:password|api[_-]?key|secret|token)["']?\s*[:=]|:\/\/[^\s/]+:[^\s/]+@|\x00)/i.test(
            s,
          ),
      ),
  })
  .strict();
export const searchInput = z
  .object({
    query: z.string().min(1).max(500),
    source: z.string().max(160).optional(),
    mode: z.enum(['keyword', 'semantic', 'hybrid']).optional(),
  })
  .strict();
export const hits = z.array(
  z.object({ source: z.string(), part: z.number(), content: z.string(), score: z.number() }),
);
async function embed(input: string[]) {
  if (!input.length || !process.env.EMBEDDING_MODEL) return input.map(() => null);
  const res = await fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(process.env.EMBEDDING_MODEL) +
      ':batchEmbedContents',
    {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY!, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: input.map((text) => ({
          model: 'models/' + process.env.EMBEDDING_MODEL,
          content: { parts: [{ text }] },
          outputDimensionality: 1536,
        })),
      }),
    },
  );
  if (!res.ok) throw Error('Embedding failed');
  return z
    .array(z.object({ values: z.array(z.number()).length(1536) }))
    .length(input.length)
    .parse(((await res.json()) as any).embeddings)
    .map((r) => JSON.stringify(r.values));
}
export async function ingest(owner: string, value: unknown) {
  const { source, content } = document.parse(value);
  const chunks = [
    ...new Set(
      Array.from({ length: Math.ceil(content.length / 1350) }, (_, i) =>
        content.slice(i * 1350, i * 1350 + 1500),
      ).filter((s) => s.trim()),
    ),
  ];
  const hashes = chunks.map((s) => createHash('sha256').update(s).digest('hex'));
  const old = await query(
    'SELECT digest,embedding IS NOT NULL AS embedded FROM documents WHERE owner=$1 AND source=$2 ORDER BY part',
    [owner, source],
  );
  if (
    (!process.env.EMBEDDING_MODEL || old.every((r) => r.embedded)) &&
    hashes.join() === old.map((r) => r.digest).join()
  )
    return { added: 0 };
  const vectors = await embed(chunks);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('DELETE FROM documents WHERE owner=$1 AND source=$2', [owner, source]);
    for (const [i, s] of chunks.entries())
      await db.query('INSERT INTO documents VALUES($1,$2,$3,$4,$5,$6)', [
        owner,
        source,
        i,
        s,
        hashes[i],
        vectors[i],
      ]);
    await db.query('COMMIT');
    return { added: chunks.length };
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export async function search(owner: string, args: unknown) {
  const a = searchInput.parse(args);
  const vector = a.mode === 'keyword' ? null : (await embed([a.query]))[0];
  if (!vector && a.mode === 'semantic') throw Error('Embeddings disabled');
  return hits.parse(
    await query(
      `WITH ranked AS (
 SELECT source,part,content,
 CASE WHEN $5 THEN 0 ELSE ts_rank_cd(to_tsvector('simple',content),websearch_to_tsquery('simple',$2)) END
 + COALESCE(1-(embedding <=> $3::vector),0) AS score FROM documents
 WHERE owner=$1 AND ($4::text IS NULL OR source=$4))
 SELECT * FROM ranked WHERE score>0 ORDER BY score DESC LIMIT 4`,
      [owner, a.query, vector, a.source ?? null, a.mode === 'semantic'],
    ),
  );
}
