export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}

export function selfSetupRateLimit(): number {
  const raw = Number(process.env.SELF_SETUP_RATE_LIMIT ?? 40);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 40;
}

export function requestIp(headers: { [key: string]: unknown }, fallback = "unknown"): string {
  const forwarded = headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return fallback;
}
