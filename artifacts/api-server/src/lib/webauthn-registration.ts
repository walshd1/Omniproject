import crypto from "node:crypto";
import fs from "node:fs";
import {
  generateRegistrationOptions, verifyRegistrationResponse, SettingsService,
  type PublicKeyCredentialCreationOptionsJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { decodeAttestationObject, decodeCredentialPublicKey, cose } from "@simplewebauthn/server/helpers";
import { envFlag } from "./env";
import {
  AssertionError, credentialsFor, issueChallenge, registerCredential, takeChallenge, type PasskeyCredential,
} from "./passkey";

/**
 * Passkey ENROLMENT — the WebAuthn registration ceremony, verified server-side.
 *
 * Enrolment used to store whatever public key the browser posted. That let a caller register a key the
 * server had never seen an authenticator produce (security audit H1). Now the SERVER issues the one-time
 * challenge, and the stored key is the one it extracts itself from the authenticator's attested credential
 * data after verifying the whole ceremony: clientData type/challenge/origin, rpIdHash, user-present +
 * user-verified flags, the algorithm, and any attestation statement presented.
 *
 * The ceremony is verified by `@simplewebauthn/server` (the maintained, peer-reviewed implementation) — the
 * CBOR/COSE parsing and the per-format attestation verifiers are exactly the protocol state machines this
 * codebase does not hand-roll (see docs/AUTH-PROVENANCE.md).
 *
 * WHAT THIS DOES AND DOES NOT PROVE. With the default policy an authenticator may answer with attestation
 * format `none` (Apple's synced passkeys always do), and then nothing vouches that the key lives in real
 * hardware — a script can produce a well-formed `none` registration. That is inherent to WebAuthn, and it is
 * why enrolment ALSO requires a fresh re-authentication (lib/step-up `enrolmentReauthDenial`): the re-auth is
 * what stops a mere session holder; the ceremony is what binds the stored key to this server's challenge and
 * origin. A deployment that must have hardware-backed keys sets `WEBAUTHN_REQUIRE_ATTESTATION=true`, which
 * fails closed — see {@link assertAttestationPolicy}.
 */

export const webauthnRpId = (): string => process.env["WEBAUTHN_RP_ID"]?.trim() || "localhost";
export const webauthnOrigin = (): string => process.env["WEBAUTHN_ORIGIN"]?.trim() || `https://${webauthnRpId()}`;
const rpName = (): string => process.env["BRAND_APP_NAME"]?.trim() || "OmniProject";

/** Must enrolment present a verifiable, trust-anchored attestation (hardware-backed key)? Default: no. */
export const attestationRequired = (): boolean => envFlag("WEBAUTHN_REQUIRE_ATTESTATION");

const registrationScope = (sub: string): string => `passkey-register:${sub}`;
const ES256 = cose.COSEALG.ES256; // the only algorithm the assertion verifier (lib/passkey) accepts
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Attestation formats that ship with NO built-in trust anchors in the verifier — an operator must pin
 *  roots for these (WEBAUTHN_ATTESTATION_ROOTS) before a statement in that format can be trusted. */
const OPERATOR_ANCHORED_FORMATS = ["packed", "tpm", "fido-u2f"] as const;

let loadedRootsFrom: string | null = null;
/** Load operator-pinned attestation roots (a PEM bundle) into the verifier, once per configured path. */
function ensureAttestationRoots(): void {
  const file = process.env["WEBAUTHN_ATTESTATION_ROOTS"]?.trim() ?? "";
  if (file === (loadedRootsFrom ?? "")) return;
  let certificates: string[] = [];
  if (file) {
    let pem: string;
    try { pem = fs.readFileSync(file, "utf8"); }
    catch { throw new AssertionError("WEBAUTHN_ATTESTATION_ROOTS could not be read — attestation cannot be verified"); }
    certificates = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
    if (!certificates.length) throw new AssertionError("WEBAUTHN_ATTESTATION_ROOTS contains no PEM certificates");
  }
  for (const identifier of OPERATOR_ANCHORED_FORMATS) SettingsService.setRootCertificates({ identifier, certificates });
  loadedRootsFrom = file;
}

/** The creation options for `navigator.credentials.create`, plus the one-time challenge stored for `sub`. */
export async function beginRegistration(sub: string, displayName: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
  if (!sub) throw new AssertionError("sub is required");
  const challenge = await issueChallenge(registrationScope(sub), sub);
  const existing = await credentialsFor(sub);
  return generateRegistrationOptions({
    rpName: rpName(),
    rpID: webauthnRpId(),
    userName: displayName || sub,
    userDisplayName: displayName || sub,
    userID: new TextEncoder().encode(sub),
    // Pass the bytes so the library base64url-encodes them back to exactly the stored challenge string.
    challenge: new Uint8Array(Buffer.from(challenge, "base64url")),
    attestationType: attestationRequired() ? "direct" : "none",
    // An authenticator already enrolled for this user refuses to enrol twice (legacy non-base64url ids skipped).
    excludeCredentials: existing.filter((c) => BASE64URL.test(c.credentialId)).map((c) => ({ id: c.credentialId })),
    authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
    supportedAlgorithmIDs: [ES256],
    timeout: 60_000,
  });
}

/** COSE EC2 / P-256 public key (as attested by the authenticator) → SPKI DER, base64 — the stored form. */
function coseToSpki(cosePublicKey: Uint8Array): string {
  const key = decodeCredentialPublicKey(cosePublicKey as Parameters<typeof decodeCredentialPublicKey>[0]);
  if (!cose.isCOSEPublicKeyEC2(key)) throw new AssertionError("authenticator key is not an EC key");
  const x = key.get(cose.COSEKEYS.x), y = key.get(cose.COSEKEYS.y);
  if (key.get(cose.COSEKEYS.alg) !== ES256 || key.get(cose.COSEKEYS.crv) !== cose.COSECRV.P256 || !x || !y) {
    throw new AssertionError("authenticator key must be ES256 (P-256)");
  }
  const jwk = { kty: "EC", crv: "P-256", x: Buffer.from(x).toString("base64url"), y: Buffer.from(y).toString("base64url") };
  return crypto.createPublicKey({ key: jwk, format: "jwk" }).export({ type: "spki", format: "der" }).toString("base64");
}

/**
 * Enforce the attestation policy on an already ceremony-verified registration. Returns whether the key is
 * `attested` (a statement with a certificate chain that was validated against trust anchors).
 *
 * The verifier SKIPS certificate-path validation for a format that has no trust anchors configured, so a
 * chain alone proves nothing — an attacker can mint their own "attestation certificate". `attested` is
 * therefore true only when a chain was presented AND anchors existed for its format. When attestation is
 * REQUIRED, anything short of that is refused (fail closed) rather than waved through.
 */
export function assertAttestationPolicy(fmt: string, attestationObject: Uint8Array): boolean {
  const attStmt = decodeAttestationObject(attestationObject as Parameters<typeof decodeAttestationObject>[0]).get("attStmt");
  const hasChain = (attStmt.get("x5c")?.length ?? 0) > 0;
  const anchored = fmt !== "none" && SettingsService.getRootCertificates({ identifier: fmt as Parameters<typeof SettingsService.getRootCertificates>[0]["identifier"] }).length > 0;
  const attested = hasChain && anchored;
  if (attestationRequired() && !attested) {
    const why = fmt === "none" ? "it provided no attestation"
      : !hasChain ? "it is self-attested (no certificate chain)"
      : `no trust anchors are configured for attestation format "${fmt}" (set WEBAUTHN_ATTESTATION_ROOTS)`;
    throw new AssertionError(`This deployment only accepts attested, hardware-backed passkeys, and this authenticator can't be verified: ${why}.`);
  }
  return attested;
}

/**
 * Verify a registration response against the challenge issued to `sub`, enforce the attestation policy, and
 * store the credential. The challenge is consumed BEFORE verification so a failed attempt can't be replayed.
 * Throws {@link AssertionError} on any failure — never stores a partially-verified key.
 */
export async function finishRegistration(sub: string, response: RegistrationResponseJSON): Promise<PasskeyCredential> {
  const expectedChallenge = await takeChallenge(registrationScope(sub));
  if (!expectedChallenge) throw new AssertionError("This enrolment challenge is invalid or has expired — start again.");
  ensureAttestationRoots();
  let info;
  try {
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: webauthnOrigin(),
      expectedRPID: webauthnRpId(),
      requireUserVerification: true,
      supportedAlgorithmIDs: [ES256],
    });
    if (!verification.verified) throw new Error("registration did not verify");
    info = verification.registrationInfo;
  } catch (err) {
    throw new AssertionError(`Passkey registration could not be verified: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  const attested = assertAttestationPolicy(info.fmt, info.attestationObject);
  return registerCredential(sub, {
    credentialId: info.credential.id,
    publicKeySpki: coseToSpki(info.credential.publicKey),
    aaguid: info.aaguid,
    attestationFmt: info.fmt,
    attested,
  });
}
