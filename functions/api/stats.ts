interface Env {
  SITE_STATS?: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'X-Stats-Client',
  'Cache-Control': 'no-store',
};

export async function onRequest({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const { method } = request;
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (method !== 'GET' && method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...headers, Allow: headers['Access-Control-Allow-Methods'] } });
  }

  const optional = new URL(request.url).searchParams.get('optional') === '1';
  const unavailable = () => new Response(null, { status: optional ? 204 : 503, headers });
  const namespace = env.SITE_STATS;
  if (!namespace) return unavailable();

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
    return new Response(result.body, { headers: {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': method === 'GET' ? 'public, max-age=10' : 'no-store',
    } });
  } catch {
    return unavailable();
  }
}
