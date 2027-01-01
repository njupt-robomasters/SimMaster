interface Env {
  SITE_STATS?: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
  STATS_IP_SALT?: string;
}

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Stats-Session',
  'Cache-Control': 'no-store',
};

async function hashIp(ip: string, salt: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${salt}\0${ip}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function onRequest({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const { method } = request;
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (method !== 'GET' && method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...headers, Allow: headers['Access-Control-Allow-Methods'] } });
  }

  const optional = new URL(request.url).searchParams.get('optional') === '1';
  const unavailable = () => new Response(null, { status: optional ? 204 : 503, headers });
  const salt = env.STATS_IP_SALT?.trim();
  const namespace = env.SITE_STATS;
  if (!namespace || !salt) return unavailable();

  try {
    // Never forward client headers or raw addresses to the object.
    const internal = new Request('https://stats.internal/', { method });
    if (method === 'POST') {
      const ip = request.headers.get('CF-Connecting-IP')?.trim();
      if (!ip) return unavailable();
      const visitor = await hashIp(ip, salt);
      const session = request.headers.get('X-Stats-Session');
      internal.headers.set('visitor', visitor);
      internal.headers.set('session', session && /^[a-f0-9-]{36}$/i.test(session) ? session : visitor);
    }
    const object = namespace.get(namespace.idFromName('site'));
    const result = await object.fetch(internal);
    if (!result.ok) return unavailable();
    return new Response(result.body, { headers: {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': method === 'GET' ? 'public, max-age=10' : 'no-store',
    } });
  } catch {
    return unavailable();
  }
}
