/**
 * A software WebAuthn authenticator for route tests — produces exactly what a browser's
 * `navigator.credentials.create` / `.get` would hand back, so tests drive the REAL server-side registration
 * ceremony (challenge → attestation → verification) instead of posting a raw public key.
 *
 * Lives under __tests__/ (excluded from coverage). It is deliberately able to MISBEHAVE on request (wrong
 * origin, wrong ceremony type, missing user-verification, self-attestation) so the negative paths are tested
 * against a realistic forgery, not a malformed blob.
 */
import crypto from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const sha256 = (b: Buffer): Buffer => crypto.createHash("sha256").update(b).digest();

export interface RegistrationOverrides {
  /** authenticatorData flags. Default 0x45 = user-present | user-verified | attested-credential-data. */
  flags?: number;
  origin?: string;
  rpId?: string;
  /** clientData.type — a real create ceremony is "webauthn.create". */
  type?: string;
  /** "none" (default) or "packed-self" (a self-attestation: signed by the credential key, no cert chain). */
  attestation?: "none" | "packed-self";
}

export interface RegistrationResponse {
  id: string;
  rawId: string;
  type: "public-key";
  response: { clientDataJSON: string; attestationObject: string };
  clientExtensionResults: Record<string, never>;
}

export class SoftAuthenticator {
  readonly rpId: string;
  readonly origin: string;
  /** The credential id (base64url) this authenticator registers and asserts under. */
  readonly credentialId: string;
  private readonly rawId = crypto.randomBytes(16);
  private readonly keys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });

  constructor(opts: { rpId?: string; origin?: string } = {}) {
    this.rpId = opts.rpId ?? "localhost";
    this.origin = opts.origin ?? "https://localhost";
    this.credentialId = this.rawId.toString("base64url");
  }

  /** The public key as SPKI/base64 — what the server should end up storing after a verified registration. */
  get publicKeySpki(): string {
    return this.keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  }

  /** `navigator.credentials.create` for a server-issued challenge. */
  register(challenge: string, o: RegistrationOverrides = {}): RegistrationResponse {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const coseKey = isoCBOR.encode(new Map<number, number | Uint8Array>([
      [1, 2], [3, -7], [-1, 1], // kty EC2, alg ES256, crv P-256
      [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
    ]));
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.rawId.length);
    const authData = Buffer.concat([
      sha256(Buffer.from(o.rpId ?? this.rpId)), Buffer.from([o.flags ?? 0x45]), Buffer.alloc(4),
      Buffer.alloc(16), idLen, this.rawId, Buffer.from(coseKey),
    ]);
    const clientData = Buffer.from(JSON.stringify({ type: o.type ?? "webauthn.create", challenge, origin: o.origin ?? this.origin, crossOrigin: false }));
    const attStmt = new Map<string, number | Uint8Array>();
    let fmt = "none";
    if (o.attestation === "packed-self") {
      fmt = "packed";
      attStmt.set("alg", -7);
      attStmt.set("sig", new Uint8Array(crypto.sign("sha256", Buffer.concat([authData, sha256(clientData)]), this.keys.privateKey)));
    }
    const attestationObject = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, number | Uint8Array>>([
      ["fmt", fmt], ["attStmt", attStmt], ["authData", new Uint8Array(authData)],
    ]));
    return {
      id: this.credentialId, rawId: this.credentialId, type: "public-key",
      response: { clientDataJSON: clientData.toString("base64url"), attestationObject: Buffer.from(attestationObject).toString("base64url") },
      clientExtensionResults: {},
    };
  }

  /** `navigator.credentials.get` for a server-issued challenge (user-present + user-verified). */
  assert(challenge: string): { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string } {
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: this.origin, crossOrigin: false }));
    const authData = Buffer.concat([sha256(Buffer.from(this.rpId)), Buffer.from([0x05]), Buffer.alloc(4)]);
    const signature = crypto.sign("sha256", Buffer.concat([authData, sha256(clientData)]), this.keys.privateKey);
    return { credentialId: this.credentialId, clientDataJSON: clientData.toString("base64url"), authenticatorData: authData.toString("base64url"), signature: signature.toString("base64url") };
  }
}

type Req = (path: string, init?: { method?: string; cookie?: string; body?: unknown }) => Promise<Response>;

/** Run the full enrolment ceremony over HTTP (options → create → finish). Returns the finishing response. */
export async function enrolPasskey(req: Req, cookie: string | undefined, auth: SoftAuthenticator, o: RegistrationOverrides = {}): Promise<Response> {
  const init = cookie === undefined ? {} : { cookie };
  const opts = await req("/approvals/passkey/options", { method: "POST", ...init, body: {} });
  if (!opts.ok) return opts;
  const { options } = (await opts.json()) as { options: { challenge: string } };
  return req("/approvals/passkey", { method: "POST", ...init, body: auth.register(options.challenge, o) });
}
