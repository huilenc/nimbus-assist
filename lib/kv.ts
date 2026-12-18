/**
 * Lightweight key-value persistence layer with zero extra dependencies.
 *
 * - In Vercel / production: talks to Upstash Redis / Vercel KV over REST when
 *   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_*) are set,
 *   so serverless workflow steps, webhooks, and UI routes share consistent state.
 * - Locally / CI / tests: falls back automatically to an in-memory Map stored on
 *   globalThis (survives Next.js hot reloads with zero setup).
 */

type RedisConfig = { url: string; token: string };

function getRedisConfig(): RedisConfig | null {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

const globalKv = globalThis as typeof globalThis & { __nimbusKvMemory?: Map<string, string> };
function memoryStore(): Map<string, string> {
  return (globalKv.__nimbusKvMemory ??= new Map());
}

export function kvBackend(): "redis" | "memory" {
  return getRedisConfig() ? "redis" : "memory";
}

async function redisCommand<T>(config: RedisConfig, command: (string | number)[]): Promise<T> {
  const res = await fetch(config.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`Redis REST error (${res.status}): ${await res.text().catch(() => "unknown")}`);
  }
  const data = (await res.json()) as { result?: T; error?: string };
  if (data.error) throw new Error(`Redis command failed: ${data.error}`);
  return data.result as T;
}

export async function kvGetJson<T>(key: string): Promise<T | null> {
  const config = getRedisConfig();
  const raw = config ? await redisCommand<string | null>(config, ["GET", key]) : (memoryStore().get(key) ?? null);
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function kvSetJson<T>(key: string, value: T): Promise<void> {
  const serialized = JSON.stringify(value);
  const config = getRedisConfig();
  if (config) {
    await redisCommand(config, ["SET", key, serialized]);
  } else {
    memoryStore().set(key, serialized);
  }
}

export async function kvDelete(key: string): Promise<void> {
  const config = getRedisConfig();
  if (config) {
    await redisCommand(config, ["DEL", key]);
  } else {
    memoryStore().delete(key);
  }
}
