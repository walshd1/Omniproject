import crypto from "node:crypto";

/**
 * Small shared key/hash primitives, so the same derivations aren't hand-rolled in every
 * crypto module. None of these are domain policy — each domain still owns its secret source,
 * prefix and envelope (see crypto-aes-gcm); these just remove duplicated boilerplate.
 */

// Derived keys are memoised so repeated calls don't re-run the KDF. There are only a handful of
// distinct (secret, domain) pairs in a process (session, broker PSK), so the map stays tiny.
const keyCache = new Map<string, Buffer>();

// A fixed, application-wide HKDF salt. HKDF's security does not require a secret salt; a constant
// salt is fine here (the input keying material is already a high-entropy secret) and keeping it
// fixed makes derivation reproducible across restarts and across the gateway↔broker pair. Domain
// separation between key uses comes from the per-call `info` label, not the salt.
const HKDF_SALT = Buffer.from("omniproject/hkdf/v1");

/**
 * Derive a 32-byte AES key from a high-entropy secret via HKDF-SHA256, with a domain-separation
 * `info` label so the same secret yields independent keys per use. Cached by (secret, info).
 *
 * Preferred over the legacy `deriveKeyCached` (plain SHA-256): HKDF is a purpose-built KDF and the
 * `info` binding means a key minted for one domain can never collide with another's.
 */
export function deriveKey(secret: string, info: string): Buffer {
  // Length-prefix `info` so the (info, secret) boundary is unambiguous: a space-joined key would
  // let deriveKey("z","x y") and deriveKey("y z","x") collide, silently breaking domain separation.
  const cacheKey = `${info.length}:${info}${secret}`;
  let key = keyCache.get(cacheKey);
  if (!key) {
    // hkdfSync returns an ArrayBuffer; wrap it as a Buffer for the crypto APIs.
    key = Buffer.from(crypto.hkdfSync("sha256", secret, HKDF_SALT, info, 32));
    keyCache.set(cacheKey, key);
  }
  return key;
}

// Legacy sha256(secret) cache (distinct keyspace from deriveKey's).
const legacyCache = new Map<string, Buffer>();

/**
 * ACTIVE zeroisation of every derived AES key held in memory — overwrites each key Buffer's bytes
 * with zeros, then drops the references. Unlike clearing a Map of strings (which only removes
 * references and waits for GC), `Buffer.fill(0)` scrubs the actual bytes, so a core dump / memory
 * capture taken AFTER a graceful shutdown can't recover the derived session/broker keys. Called by
 * the shutdown cleanse (lib/wipe); safe to call more than once.
 */
export function zeroizeKeyCaches(): void {
  for (const key of keyCache.values()) key.fill(0);
  keyCache.clear();
  for (const key of legacyCache.values()) key.fill(0);
  legacyCache.clear();
}

/**
 * LEGACY derivation: sha256(secret) → 32-byte key, cached by secret. Retained ONLY so envelopes
 * sealed before the HKDF migration (session "v1.", broker "p1.") can still be opened. New code
 * should use `deriveKey(secret, info)`.
 */
export function deriveKeyCached(secret: string): Buffer {
  let key = legacyCache.get(secret);
  if (!key) {
    key = crypto.createHash("sha256").update(secret).digest();
    legacyCache.set(secret, key);
  }
  return key;
}

/** Like `deriveKey` but over raw key BYTES (e.g. a KMS-unwrapped / CONFIG_KEY_RAW key) rather than a
 *  string secret — same HKDF-SHA256 + fixed salt + domain-separating `info`. Not cached (called rarely
 *  on the at-rest paths). */
export function deriveKeyFromBytes(keyMaterial: crypto.BinaryLike, info: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", keyMaterial, HKDF_SALT, info, 32));
}

/**
 * The env master-secret fallback ladder shared by the at-rest crypto modules (config, vault,
 * rate-card): an optional leading env var, then `AT_REST_SECRET`, then `SESSION_SECRET`, then
 * `BROKER_PSK`, then the caller's own dev default. Each caller passes its own `dev` default and
 * optional `lead` env.
 *
 * `AT_REST_SECRET` exists so the session secret can be REPLACED: every store here used to be keyed by
 * `SESSION_SECRET` with no alternative, so changing a weak session secret made all sealed data
 * unreadable and nobody could afford to do it (security audit SECRET-2). Set `AT_REST_SECRET` to the
 * old `SESSION_SECRET` value, then change `SESSION_SECRET`: the stores keep opening. Unset, the
 * resolution order is exactly what it was.
 * NOTE: `key-registry` deliberately keeps its own, differently-ordered ladder (PROVENANCE_KEY first)
 * because reordering it would change live signing material; it does NOT use this helper.
 */
export function masterSecret(opts: { lead?: string; dev: string }): string {
  return (
    (opts.lead ? process.env[opts.lead]?.trim() : undefined) ||
    process.env["AT_REST_SECRET"]?.trim() ||
    process.env["SESSION_SECRET"]?.trim() ||
    process.env["BROKER_PSK"]?.trim() ||
    opts.dev
  );
}

/** Parse a base64 key that must be exactly 32 bytes (an AES-256 key), or null if it isn't. */
export function decodeKey32(b64: string): Buffer | null {
  const buf = Buffer.from(b64, "base64");
  return buf.length === 32 ? buf : null;
}

/** A short hex fingerprint of a value (SHA-256, truncated). For correlation/key ids and
 *  presence checks — NOT a security primitive (it's truncated and unkeyed). */
export function fingerprint(value: crypto.BinaryLike, len = 12): string {
  // node26 widened `BinaryLike` to include a bare `ArrayBufferLike`, which `Hash.update`
  // no longer accepts — normalise an ArrayBuffer/SharedArrayBuffer to a typed-array view.
  const data: string | NodeJS.ArrayBufferView =
    typeof value === "string" || ArrayBuffer.isView(value) ? value : new Uint8Array(value);
  return crypto.createHash("sha256").update(data).digest("hex").slice(0, len);
}

/**
 * Constant-time string equality: length-checked first (a length mismatch is not
 * secret-dependent, so short-circuiting on it leaks nothing), then `crypto.timingSafeEqual`
 * over equal-length buffers so a MATCHING prefix can't be timed out of a comparison against a
 * secret (tokens, HMACs, CSRF doubles-submit values, SCIM bearer). The one shared home for
 * this comparison — every caller (api-token, csrf, broker-hmac, scim, provenance) used to
 * hand-roll the same three lines.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Buffer variant of {@link constantTimeEqual} — the SAME length-check-then-`timingSafeEqual` mechanism for
 *  raw bytes (e.g. hex-decoded password hashes / MACs), so byte-comparing callers don't re-hand-roll it. */
export function constantTimeEqualBuf(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
