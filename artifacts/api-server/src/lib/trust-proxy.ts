/**
 * How many reverse-proxy hops in front of this process to trust `X-Forwarded-*` from
 * (Express's `trust proxy` setting). Defaults to OFF (`false`) — X-Forwarded-For/-Proto/
 * -Host are otherwise just client-supplied strings, and trusting them unconditionally lets
 * a direct caller spoof `req.ip` (rate-limit/impossible-travel keying) and `req.protocol`/
 * `req.hostname` (secure-cookie detection, OAuth/OIDC redirect URIs). `TRUST_PROXY` must be
 * explicitly set — matching `.env.example`'s documented "only behind a trusted proxy" — to
 * opt in; a bare truthy value defaults to ONE hop (the common single-reverse-proxy case)
 * rather than Express's `true` (which trusts an unbounded chain of forwarded entries).
 */
import { isTruthy } from "./env-config";

/** Resolve `TRUST_PROXY` to Express's `trust proxy` value: `false` (default/off), an explicit
 *  positive hop count, or `1` for a bare truthy value — never Express's unbounded `true`. */
export function resolveTrustProxy(raw: string | undefined): boolean | number {
  const v = raw?.trim().toLowerCase();
  if (!v || v === "0" || v === "false" || v === "off") return false;
  const n = Number(v);
  if (Number.isInteger(n) && n > 0) return n; // an explicit hop count
  if (isTruthy(v)) return 1;
  return false; // unrecognised ⇒ fail closed, don't silently trust
}

/** The FIRST value in a comma-separated `X-Forwarded-*` header — trimmed, or undefined when absent/empty.
 *  For `X-Forwarded-Proto`/`-Host` the first entry is the ORIGINAL client's value (what secure-cookie and
 *  redirect-URI logic want). Do NOT use this for `X-Forwarded-For` client-IP selection: XFF is client-first
 *  and each proxy APPENDS, so the leftmost entry is fully attacker-controlled — use `forwardedForChain`
 *  with the trusted-hop count instead (see `clientIp`). */
export function firstForwardedValue(req: { headers: Record<string, unknown> }, headerName: string): string | undefined {
  const raw = req.headers[headerName];
  if (typeof raw !== "string") return undefined;
  return raw.split(",")[0]?.trim() || undefined;
}

/** All entries of a comma-separated `X-Forwarded-*` header, left-to-right, trimmed, empties dropped.
 *  For `X-Forwarded-For` the list is client-first: index 0 is what the client claimed and each proxy
 *  appended the peer it actually saw, so with N trusted hops the trustworthy address is the Nth from the
 *  right (`chain[chain.length - N]`). */
export function forwardedForChain(req: { headers: Record<string, unknown> }, headerName: string): string[] {
  const raw = req.headers[headerName];
  if (typeof raw !== "string") return [];
  return raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

/** One `X-Forwarded-For` entry with any source PORT removed: `203.0.113.9:50123` → `203.0.113.9`,
 *  `[2001:db8::1]:443` → `2001:db8::1`. A bare IPv4 or IPv6 address is returned unchanged. */
export function stripForwardedPort(entry: string): string {
  const v = entry.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(v);
  if (bracketed) return bracketed[1]!;
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(v);
  return v4 ? v4[1]! : v;
}

/**
 * Express middleware: rewrite `X-Forwarded-For` so every entry is a bare address.
 *
 * Azure Application Gateway (the chart's AKS overlay) writes each hop as `<ip>:<port>`. Express hands
 * that string back as `req.ip` untouched, so every new TCP connection from one client — a new source
 * port — was a new address to the login throttle, the travel check and the audit trail (security audit
 * PROXY-2). Mount it before anything reads `req.ip`. It changes no trust decision: which entry is
 * believed is still `TRUST_PROXY`'s hop count.
 */
export function normaliseForwardedFor(req: { headers: Record<string, unknown> }, _res: unknown, next: () => void): void {
  const raw = req.headers["x-forwarded-for"];
  if (typeof raw === "string" && (raw.includes(":") || raw.includes("["))) {
    req.headers["x-forwarded-for"] = raw.split(",").map(stripForwardedPort).join(", ");
  }
  next();
}
