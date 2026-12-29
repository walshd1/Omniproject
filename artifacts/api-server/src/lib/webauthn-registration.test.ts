import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { SettingsService } from "@simplewebauthn/server";
import { AssertionError, credentialsFor, getCredential, revokeCredentials, verifyWebAuthnAssertion, issueChallenge } from "./passkey";
import { beginRegistration, finishRegistration, assertAttestationPolicy } from "./webauthn-registration";
import { SoftAuthenticator } from "../__tests__/_webauthn";

/**
 * The server-verified passkey registration ceremony (security audit H1, fix a) and its attestation policy.
 * Driven by a simulated authenticator; the ceremony verification itself is `@simplewebauthn/server`'s — what
 * is pinned here is OUR contract around it: the server's challenge is one-time, the stored key is the one
 * the server extracted, and "attestation required" fails closed.
 */
process.env["WEBAUTHN_RP_ID"] = "localhost";
process.env["WEBAUTHN_ORIGIN"] = "https://localhost";

afterEach(() => {
  delete process.env["WEBAUTHN_REQUIRE_ATTESTATION"];
  delete process.env["WEBAUTHN_ATTESTATION_ROOTS"];
  SettingsService.setRootCertificates({ identifier: "packed", certificates: [] });
});

const enrol = async (sub: string, auth: SoftAuthenticator, o: Parameters<SoftAuthenticator["register"]>[1] = {}) => {
  const options = await beginRegistration(sub, "Ada");
  return finishRegistration(sub, auth.register(options.challenge, o));
};

/** An attestation object whose statement does / doesn't carry a certificate chain (contents are irrelevant
 *  to the POLICY, which only asks whether a chain was presented and whether its format is anchored). */
type Cbor = Parameters<typeof isoCBOR.encode>[0];
const attestationObject = (fmt: string, attStmt: Map<string, Cbor>): Uint8Array =>
  isoCBOR.encode(new Map<string, Cbor>([["fmt", fmt], ["attStmt", attStmt], ["authData", new Uint8Array(37)]]));
const withChain = (fmt: string): Uint8Array => attestationObject(fmt, new Map<string, Cbor>([["x5c", [new Uint8Array([1, 2, 3])]]]));
const noChain = (fmt: string): Uint8Array => attestationObject(fmt, new Map<string, Cbor>());

test("options carry a server challenge, the configured RP, ES256 only, and required user verification", async () => {
  const options = await beginRegistration("u-opts", "Ada");
  assert.equal(options.rp.id, "localhost");
  assert.deepEqual(options.pubKeyCredParams.map((p) => p.alg), [-7]);
  assert.equal(options.authenticatorSelection?.userVerification, "required");
  assert.equal(options.attestation, "none");
  assert.ok(options.challenge.length >= 32);
});

test("a verified registration stores the key the SERVER extracted — and that key verifies later assertions", async () => {
  const sub = "u-reg";
  const auth = new SoftAuthenticator();
  const cred = await enrol(sub, auth);
  assert.equal(cred.credentialId, auth.credentialId);
  assert.equal(cred.publicKeySpki, auth.publicKeySpki, "derived from the attested COSE key, not client-asserted");
  assert.equal(cred.attestationFmt, "none");
  assert.equal(cred.attested, false);
  // Round trip: the stored key verifies an assertion from the same authenticator.
  const stored = await getCredential(sub, auth.credentialId);
  const challenge = await issueChallenge("t:roundtrip", "x");
  const a = auth.assert(challenge);
  assert.equal(verifyWebAuthnAssertion({ credential: stored!, ...a, expectedChallenge: challenge, rpId: "localhost", origin: "https://localhost" }).ok, true);
  await revokeCredentials(sub);
});

test("the registration challenge is one-time and per-user", async () => {
  const auth = new SoftAuthenticator();
  const options = await beginRegistration("u-once", "Ada");
  const response = auth.register(options.challenge);
  await assert.rejects(() => finishRegistration("u-other", response), AssertionError, "another user holds no such challenge");
  await finishRegistration("u-once", response);
  await assert.rejects(() => finishRegistration("u-once", response), /invalid or has expired/, "spent on first use");
  await assert.rejects(() => finishRegistration("u-never-began", auth.register("anything")), /invalid or has expired/);
  await revokeCredentials("u-once");
});

test("a failed verification still spends the challenge and stores nothing", async () => {
  const auth = new SoftAuthenticator();
  const options = await beginRegistration("u-fail", "Ada");
  await assert.rejects(() => finishRegistration("u-fail", auth.register(options.challenge, { origin: "https://evil.example" })), /could not be verified/);
  await assert.rejects(() => finishRegistration("u-fail", auth.register(options.challenge)), /invalid or has expired/);
  assert.deepEqual(await credentialsFor("u-fail"), []);
});

test("a self-attested (packed, no chain) registration verifies but is never reported as attested", async () => {
  const cred = await enrol("u-self", new SoftAuthenticator(), { attestation: "packed-self" });
  assert.equal(cred.attestationFmt, "packed");
  assert.equal(cred.attested, false);
  await revokeCredentials("u-self");
});

test("REQUIRED attestation fails closed: none and self-attestation are refused, and options ask for direct", async () => {
  process.env["WEBAUTHN_REQUIRE_ATTESTATION"] = "true";
  assert.equal((await beginRegistration("u-req", "Ada")).attestation, "direct");
  await assert.rejects(() => enrol("u-req", new SoftAuthenticator()), /provided no attestation/);
  await assert.rejects(() => enrol("u-req", new SoftAuthenticator(), { attestation: "packed-self" }), /self-attested/);
  assert.deepEqual(await credentialsFor("u-req"), []);
});

test("attestation policy: a chain counts only when trust anchors exist for its format", () => {
  // Default policy: nothing is refused, but `attested` is honest.
  assert.equal(assertAttestationPolicy("none", noChain("none")), false);
  assert.equal(assertAttestationPolicy("packed", noChain("packed")), false);
  assert.equal(assertAttestationPolicy("packed", withChain("packed")), false, "a chain with NO anchors proves nothing (the verifier skips path validation)");
  // `apple` ships with a built-in root, so a chain in that format is anchored.
  assert.equal(assertAttestationPolicy("apple", withChain("apple")), true);

  process.env["WEBAUTHN_REQUIRE_ATTESTATION"] = "true";
  assert.throws(() => assertAttestationPolicy("packed", withChain("packed")), /no trust anchors are configured/);
  // Once the operator pins roots for the format, an anchored chain is accepted.
  SettingsService.setRootCertificates({ identifier: "packed", certificates: ["-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"] });
  assert.equal(assertAttestationPolicy("packed", withChain("packed")), true);
});

test("operator-pinned attestation roots are loaded from WEBAUTHN_ATTESTATION_ROOTS — and a bad file fails closed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webauthn-roots-"));
  try {
    // An unreadable path or a file with no certificates must stop enrolment, not silently trust nothing.
    process.env["WEBAUTHN_ATTESTATION_ROOTS"] = path.join(dir, "missing.pem");
    await assert.rejects(() => enrol("u-roots", new SoftAuthenticator()), /could not be read/);
    const empty = path.join(dir, "empty.pem");
    fs.writeFileSync(empty, "not a certificate\n");
    process.env["WEBAUTHN_ATTESTATION_ROOTS"] = empty;
    await assert.rejects(() => enrol("u-roots", new SoftAuthenticator()), /contains no PEM certificates/);

    // A bundle is split into its certificates and pinned for the formats that ship without built-in anchors.
    const bundle = path.join(dir, "roots.pem");
    const pem = (body: string): string => `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;
    fs.writeFileSync(bundle, `${pem("AAAA")}\n${pem("BBBB")}\n`);
    process.env["WEBAUTHN_ATTESTATION_ROOTS"] = bundle;
    await enrol("u-roots", new SoftAuthenticator()); // an un-attested enrolment is unaffected by pinned roots
    for (const identifier of ["packed", "tpm", "fido-u2f"] as const) {
      assert.equal(SettingsService.getRootCertificates({ identifier }).length, 2, identifier);
    }
    // Un-setting the variable clears the pinned roots on the next enrolment.
    delete process.env["WEBAUTHN_ATTESTATION_ROOTS"];
    await enrol("u-roots", new SoftAuthenticator());
    assert.equal(SettingsService.getRootCertificates({ identifier: "tpm" }).length, 0);
  } finally {
    await revokeCredentials("u-roots");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AUTHN-10: the attestation policy holds at USE — a key enrolled before it was required stops being accepted", async () => {
  const { credentialsFor, credentialMeetsPolicy } = await import("./passkey");
  delete process.env["WEBAUTHN_REQUIRE_ATTESTATION"];
  const auth = new SoftAuthenticator();
  await enrol("u-late-policy", auth); // un-attested, accepted under the default policy
  assert.ok(await getCredential("u-late-policy", auth.credentialId), "usable while attestation is optional");
  process.env["WEBAUTHN_REQUIRE_ATTESTATION"] = "true";
  try {
    assert.equal(await getCredential("u-late-policy", auth.credentialId), null, "no assertion path can look it up any more");
    const still = await credentialsFor("u-late-policy");
    assert.equal(still.length, 1, "it stays listed (so it can be shown and revoked)…");
    assert.equal(credentialMeetsPolicy(still[0]!), false, "…but does not meet the policy");
  } finally { delete process.env["WEBAUTHN_REQUIRE_ATTESTATION"]; }
});
