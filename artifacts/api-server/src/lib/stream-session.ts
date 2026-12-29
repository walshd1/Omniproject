import type { Request } from "express";
import { getRealSession, getSession, sessionEndedSince } from "../routes/auth";
import { directoryDecision } from "./scim";
import type { SseStream } from "./sse";

/**
 * Session lifetime for long-lived streams. An SSE stream is opened under a session and then outlives the
 * request that carried its cookie; this is the one place that decides when such a stream must stop.
 */
type Session = NonNullable<ReturnType<typeof getSession>>;

/** Why a stream opened under a session must stop now, or null while the session is still good. */
export type StreamEndReason = "deprovisioned" | "signed-out";

/**
 * PURE (given the registries): should a stream opened under these sessions end?
 * `real` is the signed-in session (its sign-out, revocation and lifetime are what count); `effective` is
 * the identity the stream acts as, which differs only under dev impersonation and is what the directory
 * is asked about.
 */
export function streamEndReason(real: Session | null, effective: Session | null, now: number = Date.now()): StreamEndReason | null {
  if (real && sessionEndedSince(real, now)) return "signed-out";
  if (effective) {
    const decision = directoryDecision({ email: effective.email, sub: effective.sub });
    if (decision.known && !decision.active) return "deprovisioned";
  }
  return null;
}

/**
 * The keep-alive tick for a session-bound SSE stream: when the session it was opened under has ended
 * (sign-out, revocation, key retirement, absolute lifetime) or its principal was deprovisioned, emit a
 * `revoked` frame and return true so `keepAlive` closes the stream and runs its cleanup once.
 *
 * The session is read ONCE, here, while the request's cookie is current. Each tick re-checks that
 * snapshot against the revocation registries; it never re-reads the connect-time cookie (see
 * `sessionEndedSince` for why that mattered).
 */
export function streamSessionGuard(req: Request, stream: SseStream): () => boolean {
  const real = getRealSession(req);
  const effective = getSession(req);
  return () => {
    const reason = streamEndReason(real, effective);
    if (!reason) return false;
    stream.send("revoked", { reason });
    return true;
  };
}
