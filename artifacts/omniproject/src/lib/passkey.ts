/**
 * WebAuthn passkey ceremonies (browser side): enrol a passkey, and STEP UP an existing session to strong auth.
 * Step-up is what lets a local password admin unlock admin/PMO when the deployment requires a passkey
 * (LOCAL_ADMIN_REQUIRE_PASSKEY). Enrolment reuses the approvals passkey store (one credential per user serves
 * both approvals and step-up). The server verifies the assertion + re-issues the session as strong.
 *
 * No CBOR/COSE parsing here: both ceremonies run on SERVER-issued challenges and the server does the
 * verifying — enrolment hands back the authenticator's raw attestation, never a public key of our choosing.
 */
import { reauthDemand } from "./reauth";

const enc = (buf: ArrayBuffer): string => {
  let s = "";
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s);
};
/** base64url (no padding) — matches how the server issues/compares the WebAuthn challenge. */
const encUrl = (buf: ArrayBuffer): string => enc(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const decUrl = (s: string): ArrayBuffer => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

/** Whether this browser can do WebAuthn at all. */
export function passkeySupported(): boolean {
  return typeof window !== "undefined" && !!window.PublicKeyCredential && !!navigator.credentials;
}

/** The creation options the gateway issues (WebAuthn JSON form: binary fields are base64url strings). */
interface CreationOptionsJSON {
  challenge: string;
  user: { id: string; name: string; displayName: string };
  excludeCredentials?: { id: string; type: "public-key"; transports?: AuthenticatorTransport[] }[];
  [key: string]: unknown;
}

/** Why the browser refused the create ceremony, in words a user (or their admin) can act on. */
function ceremonyFailure(e: unknown): string {
  const name = (e as { name?: string } | null)?.name;
  // The relying-party id the gateway issued isn't valid for the address in the address bar.
  if (name === "SecurityError") return "Passkeys aren't set up for this address. Ask an administrator to set WEBAUTHN_RP_ID and WEBAUTHN_ORIGIN to this site's domain.";
  if (name === "InvalidStateError") return "This authenticator is already enrolled for your account.";
  if (name === "NotAllowedError") return "Passkey enrolment was cancelled.";
  return e instanceof Error && e.message ? e.message : "Passkey enrolment failed.";
}

/** The server's message from a failed response, or `fallback` when it carries none. */
async function serverError(res: Response, fallback: string): Promise<Error> {
  return new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? fallback);
}

/**
 * Enrol a passkey for the signed-in user — a server-verified WebAuthn registration ceremony:
 *   1. ask the gateway for creation options (it issues the one-time challenge and names the relying party);
 *   2. run `navigator.credentials.create` with them (platform or roaming authenticator, user-verifying);
 *   3. return the authenticator's attestation, which the gateway verifies before storing the key it extracts.
 * The browser never tells the server what the public key is. Resolves with `recoveryCodes` when this was the
 * account's first factor (show them once — they cannot be fetched again). Throws {@link ReauthRequiredError} when the
 * session must first prove its identity again, and a plain Error on cancellation or an unsupported browser.
 */
export async function enrolPasskey(): Promise<{ recoveryCodes?: string[] }> {
  if (!passkeySupported()) throw new Error("This browser doesn't support passkeys.");
  const optRes = await fetch("/api/approvals/passkey/options", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const demand = await reauthDemand(optRes);
  if (demand) throw demand;
  if (!optRes.ok) throw await serverError(optRes, "Could not start passkey enrolment.");
  const { options } = (await optRes.json()) as { options: CreationOptionsJSON };

  let cred: PublicKeyCredential | null;
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        ...options,
        challenge: decUrl(options.challenge),
        user: { ...options.user, id: decUrl(options.user.id) },
        excludeCredentials: (options.excludeCredentials ?? []).map((c) => ({ ...c, id: decUrl(c.id) })),
      } as unknown as PublicKeyCredentialCreationOptions,
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw new Error(ceremonyFailure(e));
  }
  if (!cred) throw new Error("Passkey enrolment was cancelled.");
  const response = cred.response as AuthenticatorAttestationResponse;
  if (!response.attestationObject || !response.clientDataJSON) throw new Error("This authenticator didn't return a usable registration.");

  const id = encUrl(cred.rawId);
  const res = await fetch("/api/approvals/passkey", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id, rawId: id, type: "public-key",
      response: { clientDataJSON: encUrl(response.clientDataJSON), attestationObject: encUrl(response.attestationObject) },
      clientExtensionResults: {},
    }),
  });
  const late = await reauthDemand(res);
  if (late) throw late;
  if (!res.ok) throw await serverError(res, "Could not register the passkey with the server.");
  // The account's FIRST factor comes back with single-use recovery codes — this response is the only time
  // they are ever available, so the caller must show them.
  const body = (await res.json().catch(() => ({}))) as { recoveryCodes?: unknown };
  const codes = Array.isArray(body.recoveryCodes) ? body.recoveryCodes.filter((c): c is string => typeof c === "string") : [];
  return codes.length ? { recoveryCodes: codes } : {};
}

/**
 * Step up the current session to strong auth with an enrolled passkey. Fetches a one-time challenge, runs
 * `navigator.credentials.get`, and posts the assertion; on success the server re-issues the session as strong
 * (admin/PMO unlocked). Returns `{ needsEnrolment: true }` when the user has no passkey yet. Throws on a
 * failed/cancelled ceremony.
 */
export async function passkeyStepUp(): Promise<{ ok: boolean; needsEnrolment?: boolean }> {
  if (!passkeySupported()) throw new Error("This browser doesn't support passkeys.");
  const chRes = await fetch("/api/auth/passkey/step-up/challenge", { method: "POST", credentials: "same-origin" });
  if (chRes.status === 409) return { ok: false, needsEnrolment: true };
  if (!chRes.ok) throw new Error("Could not start passkey verification.");
  const { challenge, rpId, credentialIds } = (await chRes.json()) as { challenge: string; rpId: string; credentialIds: string[] };
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: decUrl(challenge),
      rpId,
      allowCredentials: credentialIds.map((id) => ({ id: decUrl(id), type: "public-key" as const })),
      userVerification: "required",
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!assertion) throw new Error("Passkey verification was cancelled.");
  const r = assertion.response as AuthenticatorAssertionResponse;
  const res = await fetch("/api/auth/passkey/step-up", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      credentialId: encUrl(assertion.rawId),
      challenge,
      clientDataJSON: encUrl(r.clientDataJSON),
      authenticatorData: encUrl(r.authenticatorData),
      signature: encUrl(r.signature),
    }),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Passkey verification failed.");
  return { ok: true };
}
