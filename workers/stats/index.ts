interface SqlStorage {
  exec(query: string, ...bindings: (string | number)[]): { one(): Record<string, number> };
}

const ONLINE_WINDOW_MS = 90_000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

// Writes run synchronously in the same implicit SQLite transaction.
export class SiteStats {
  private readonly sql: SqlStorage;

  constructor(state: { storage: { sql: SqlStorage } }) {
    this.sql = state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS visitors (hash TEXT PRIMARY KEY, day INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS visitor_day ON visitors(day)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, seen INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS session_seen ON sessions(seen)');
  }

  async fetch(request: Request): Promise<Response> {
    const now = Date.now();
    const day = Math.floor((now + BEIJING_OFFSET_MS) / 86_400_000);
    const cutoff = now - ONLINE_WINDOW_MS;
    if (request.method === 'POST') {
      const visitor = request.headers.get('visitor');
      const session = request.headers.get('session');
      if (!visitor || !session) return new Response(null, { status: 400 });
      this.sql.exec('DELETE FROM sessions WHERE seen <= ?', cutoff);
      this.sql.exec(
        'INSERT INTO sessions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET seen = excluded.seen',
        session, now,
      );
      this.sql.exec(
        'INSERT INTO visitors VALUES (?, ?) ON CONFLICT(hash) DO UPDATE SET day = excluded.day WHERE day < excluded.day',
        visitor, day,
      );
    }
    return Response.json(this.sql.exec(
      `SELECT (SELECT COUNT(*) FROM sessions WHERE seen > ?) AS online,
              (SELECT COUNT(*) FROM visitors WHERE day = ?) AS todayDau,
              (SELECT COUNT(*) FROM visitors) AS totalUniqueVisitors`,
      cutoff, day,
    ).one());
  }
}

export default {
  fetch: () => new Response(null, { status: 404 }),
};
