import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

// Liveness means "the loop is turning, and nothing more". Readiness means it could do work now.

export interface HealthDeps {
  lastTickAt(): number;
  /** Named readiness checks; each resolves true when healthy. */
  checks: Record<string, () => Promise<boolean>>;
  /** Gauges, by Prometheus metric name. */
  metrics(): Record<string, number>;
  livenessMaxAgeMs?: number;
  checkTimeoutMs?: number;
  now?: () => number;
  /**
   * `POST /submissions` (#1153), from `submissionsHandler`. Resolves false when
   * the route is off, which falls through to 404.
   */
  submissions?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
}

async function passes(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([check(), timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function healthServer(deps: HealthDeps) {
  const { livenessMaxAgeMs = 120_000, checkTimeoutMs = 5000, now = Date.now } = deps;
  return createServer(async (req, res) => {
    const send = (status: number, body: string, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(body);
    };
    if (req.url === '/healthz') {
      const ok = now() - deps.lastTickAt() <= livenessMaxAgeMs;
      return send(ok ? 200 : 503, JSON.stringify({ ok }));
    }
    if (req.url === '/readyz') {
      const names = Object.keys(deps.checks);
      const results = await Promise.all(
        names.map((name) => passes(deps.checks[name]!, checkTimeoutMs)),
      );
      const failed = names.filter((_, i) => !results[i]);
      return send(failed.length ? 503 : 200, JSON.stringify({ ok: !failed.length, failed }));
    }
    if (req.url === '/metrics') {
      const lines = Object.entries(deps.metrics()).map(
        ([name, value]) => `# TYPE ${name} gauge\n${name} ${value}`,
      );
      return send(200, `${lines.join('\n')}\n`, 'text/plain; version=0.0.4');
    }
    if (req.url === '/submissions' && deps.submissions && (await deps.submissions(req, res))) {
      return;
    }
    send(404, JSON.stringify({ error: 'not_found' }));
  });
}
