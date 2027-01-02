interface Env {
  SITE_STATS?: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

interface EdgeCacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

const STATS_EDGE_CACHE_TTL_SECONDS = 10;
const STATS_EDGE_CACHE_KEY_URL = 'https://stats.cache.internal/api/stats';

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'X-Stats-Client',
  'Cache-Control': 'no-store',
};

function getEdgeCache(): EdgeCacheLike | undefined {
  return (globalThis as { caches?: { default?: EdgeCacheLike } }).caches?.default;
}

export async function onRequest({
  request,
  env,
  waitUntil,
}: {
  request: Request;
  env: Env;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<Response> {
  const { method } = request;
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (method !== 'GET' && method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...headers, Allow: headers['Access-Control-Allow-Methods'] } });
  }

  const optional = new URL(request.url).searchParams.get('optional') === '1';
  const unavailable = () => new Response(null, { status: optional ? 204 : 503, headers });
  const namespace = env.SITE_STATS;
  if (!namespace) return unavailable();

  const edgeCache = method === 'GET' ? getEdgeCache() : undefined;
  const cacheKey = edgeCache ? new Request(STATS_EDGE_CACHE_KEY_URL, { method: 'GET' }) : undefined;
  if (edgeCache && cacheKey) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        return new Response(cached.body, { status: cached.status, headers: cached.headers });
      }
    } catch {
      // Fall through to Durable Object on edge cache error.
    }
  }

  try {
    const internal = new Request('https://stats.internal/', { method });
    if (method === 'POST') {
      const ip = request.headers.get('CF-Connecting-IP')?.trim();
      if (!ip) return unavailable();
      const client = request.headers.get('X-Stats-Client')?.toLowerCase();
      if (!client || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(client)) {
        return new Response(null, { status: 400, headers });
      }
      internal.headers.set('ip', ip);
      internal.headers.set('X-Stats-Client', client);
    }
    const object = namespace.get(namespace.idFromName('site'));
    const result = await object.fetch(internal);
    if (!result.ok) return unavailable();

    const response = new Response(result.body, {
      headers: {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': method === 'GET' ? `public, max-age=${STATS_EDGE_CACHE_TTL_SECONDS}` : 'no-store',
      },
    });
    if (edgeCache && cacheKey) {
      const putPromise = edgeCache.put(cacheKey, response.clone()).catch(() => {});
      if (typeof waitUntil === 'function') waitUntil(putPromise);
      else await putPromise;
    }
    return response;
  } catch {
    return unavailable();
  }
}
