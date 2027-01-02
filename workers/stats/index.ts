interface SqlStorage {
  exec(query: string, ...bindings: (string | number)[]): {
    one(): Record<string, number>;
    toArray(): Record<string, string>[];
  };
}

const ONLINE_WINDOW_MS = 130_000;
const IP_LIMIT = 64;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function hash(salt: string, kind: string, value: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${salt}\0${kind}\0${value}`);
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

export class SiteStats {
  private readonly sql: SqlStorage;
  private readonly salt: string;
  private readonly online = new Map<string, { ip: string; seen: number }>();
  private readonly onlineByIp = new Map<string, number>();
  private readonly todayByIp = new Map<string, number>();
  private readonly seenToday = new Set<string>();
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private day = -1;
  private total: number;

  constructor(state: { storage: { sql: SqlStorage } }) {
    this.sql = state.storage.sql;
    const sql = this.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const saved = sql.exec("SELECT value FROM meta WHERE key = 'salt'").toArray()[0];
    this.salt = saved?.value ?? hex(crypto.getRandomValues(new Uint8Array(32)));
    if (!saved) sql.exec("INSERT INTO meta VALUES ('salt', ?)", this.salt);

    // Migrate existing IP-only counts once. Online sessions are ephemeral.
    const columns = sql.exec('PRAGMA table_info(visitors)').toArray();
    const legacy = columns.length && !columns.some(col => col.name === 'ip');
    if (legacy) {
      sql.exec('ALTER TABLE visitors RENAME TO legacy_visitors');
    }
    sql.exec('CREATE TABLE IF NOT EXISTS visitors (day INTEGER, hash TEXT, ip TEXT, PRIMARY KEY(day, hash))');
    if (legacy) {
      sql.exec('INSERT INTO visitors SELECT day, hash, NULL FROM legacy_visitors');
      sql.exec('DROP TABLE legacy_visitors');
      sql.exec('DROP TABLE IF EXISTS sessions');
    }
    sql.exec('CREATE INDEX IF NOT EXISTS visitor_hash ON visitors(hash)');
    sql.exec('CREATE TABLE IF NOT EXISTS counters (id INTEGER PRIMARY KEY CHECK (id = 1), total_unique INTEGER NOT NULL)');
    const savedCounter = sql.exec('SELECT total_unique FROM counters WHERE id = 1').toArray()[0] as unknown as { total_unique?: number } | undefined;
    if (savedCounter !== undefined) {
      this.total = Number(savedCounter.total_unique) || 0;
    } else {
      this.total = sql.exec('SELECT COUNT(DISTINCT hash) AS total FROM visitors').one().total;
      sql.exec('INSERT OR REPLACE INTO counters (id, total_unique) VALUES (1, ?)', this.total);
    }
  }

  private loadDay(day: number) {
    if (day === this.day) return;
    const rows = this.sql.exec('SELECT hash, ip FROM visitors WHERE day = ?', day).toArray();
    this.seenToday.clear();
    this.todayByIp.clear();
    for (const { hash, ip } of rows) {
      this.seenToday.add(hash);
      if (ip) this.todayByIp.set(ip, (this.todayByIp.get(ip) ?? 0) + 1);
    }
    this.day = day;
  }

  private removeOnline(client: string, ip: string) {
    this.online.delete(client);
    const remaining = (this.onlineByIp.get(ip) ?? 1) - 1;
    if (remaining) this.onlineByIp.set(ip, remaining);
    else this.onlineByIp.delete(ip);
  }

  private heartbeat(client: string, ip: string, now: number) {
    const previous = this.online.get(client);
    if (previous?.ip !== ip && (this.onlineByIp.get(ip) ?? 0) >= IP_LIMIT) return;
    if (!this.seenToday.has(client)) {
      const count = this.todayByIp.get(ip) ?? 0;
      if (count >= IP_LIMIT) return;
      const known = this.sql.exec('SELECT 1 FROM visitors WHERE hash = ? LIMIT 1', client).toArray().length > 0;
      this.sql.exec('INSERT INTO visitors (day, hash, ip) VALUES (?, ?, ?)', this.day, client, ip);
      if (!known) {
        this.total++;
        this.sql.exec('UPDATE counters SET total_unique = ? WHERE id = 1', this.total);
      }
      this.seenToday.add(client);
      this.todayByIp.set(ip, count + 1);
    }
    // Reinsert in heartbeat order so expiration only visits the stale prefix.
    if (previous) this.removeOnline(client, previous.ip);
    this.online.set(client, { ip, seen: now });
    this.onlineByIp.set(ip, (this.onlineByIp.get(ip) ?? 0) + 1);
  }

  private expire(now: number) {
    for (const [client, { ip, seen }] of this.online) {
      if (seen > now - ONLINE_WINDOW_MS) break;
      this.removeOnline(client, ip);
    }
  }

  // Prevent hibernation between heartbeats. Release the object once the last client expires.
  private scheduleExpiry(now: number) {
    if (this.expiryTimer !== undefined || !this.online.size) return;
    const oldest = this.online.values().next().value!;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      const time = Date.now();
      this.expire(time);
      this.scheduleExpiry(time);
    }, Math.max(1, oldest.seen + ONLINE_WINDOW_MS - now));
  }

  async fetch(request: Request): Promise<Response> {
    let clientHash: string | undefined;
    let ipHash: string | undefined;
    if (request.method === 'POST') {
      const client = request.headers.get('X-Stats-Client');
      const ip = request.headers.get('ip');
      if (!client || !ip) return new Response(null, { status: 400 });
      [clientHash, ipHash] = await Promise.all([hash(this.salt, 'client', client), hash(this.salt, 'ip', ip)]);
    }
    // No await between quota checks, the daily insert and cache updates.
    const now = Date.now();
    this.loadDay(Math.floor((now + BEIJING_OFFSET_MS) / 86_400_000));
    this.expire(now);
    if (clientHash && ipHash) this.heartbeat(clientHash, ipHash, now);
    this.scheduleExpiry(now);
    return Response.json({ online: this.online.size, todayDau: this.seenToday.size, totalUniqueVisitors: this.total });
  }
}

export default {
  fetch: () => new Response(null, { status: 404 }),
};
