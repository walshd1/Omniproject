import { describe, it, expect, afterEach, vi } from "vitest";
import { passkeySupported, enrolPasskey, passkeyStepUp } from "./passkey";
import { ReauthRequiredError } from "./reauth";

/**
 * WebAuthn passkey ceremonies (browser side). jsdom exposes neither `PublicKeyCredential` nor
 * `navigator.credentials`, so the capability probe reports unsupported and both ceremonies throw
 * up front. When we stub a platform authenticator + `navigator.credentials`, the full enrol/step-up
 * happy paths run (including the base64/base64url (de)coders) and every error arm is exercised.
 */

/** Install a fake WebAuthn-capable browser: window.PublicKeyCredential + navigator.credentials. */
function stubSupported(credentials: { create?: unknown; get?: unknown }): void {
  vi.stubGlobal("PublicKeyCredential", class {});
  vi.stubGlobal("navigator", { credentials });
}

/** An ArrayBuffer with the given bytes (WebAuthn returns ArrayBuffers). */
const buf = (...bytes: number[]): ArrayBuffer => new Uint8Array(bytes).buffer;

afterEach(() => vi.unstubAllGlobals());

describe("passkeySupported", () => {
  it("is false in a browser without WebAuthn (jsdom default)", () => {
    expect(passkeySupported()).toBe(false);
  });

  it("is true once PublicKeyCredential + navigator.credentials exist", () => {
    stubSupported({ create: vi.fn(), get: vi.fn() });
    expect(passkeySupported()).toBe(true);
  });
});

describe("enrolPasskey", () => {
  /** The gateway's creation options (WebAuthn JSON form — binary fields are base64url). */
  const OPTIONS = {
    challenge: "c2VydmVyLWNoYWxsZW5nZQ", // "server-challenge"
    rp: { id: "localhost", name: "OmniProject" },
    user: { id: "dXNlci0x", name: "ada@x.io", displayName: "ada@x.io" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    excludeCredentials: [{ id: "AQID", type: "public-key" }],
    authenticatorSelection: { userVerification: "required" },
    attestation: "none",
  };
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  /** A fetch stub answering the options call, then the finishing call. */
  const twoStep = (finish: Response): ReturnType<typeof vi.fn> => {
    const f = vi.fn();
    f.mockResolvedValueOnce(json({ options: OPTIONS })).mockResolvedValueOnce(finish);
    return f;
  };
  const attestation = () => ({
    rawId: buf(1, 2, 3, 4),
    response: { clientDataJSON: buf(123, 125), attestationObject: buf(250, 251, 252) } as unknown as AuthenticatorAttestationResponse,
  });

  it("throws when the browser doesn't support passkeys", async () => {
    await expect(enrolPasskey()).rejects.toThrow(/doesn't support passkeys/);
  });

  it("hands back the recovery codes that come with the account's first passkey", async () => {
    stubSupported({ create: vi.fn(() => Promise.resolve(attestation())) });
    vi.stubGlobal("fetch", twoStep(json({ credentialId: "AQIDBA", recoveryCodes: ["aaaa-bbbb-cccc-dddd", 7, "eeee-ffff-gggg-hhhh"] }, 201)));
    await expect(enrolPasskey()).resolves.toEqual({ recoveryCodes: ["aaaa-bbbb-cccc-dddd", "eeee-ffff-gggg-hhhh"] });
  });

  it("runs the server-driven ceremony: options → create → attestation back to the server", async () => {
    const create = vi.fn(() => Promise.resolve(attestation()));
    stubSupported({ create });
    const fetchMock = twoStep(json({ credentialId: "AQIDBA" }, 201));
    vi.stubGlobal("fetch", fetchMock);

    await expect(enrolPasskey()).resolves.toEqual({}); // not the first factor: no recovery codes come back

    // 1. The challenge comes from the SERVER, never minted in the browser.
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/approvals/passkey/options");
    const opts = (create.mock.calls[0] as unknown as [{ publicKey: PublicKeyCredentialCreationOptions }])[0].publicKey;
    expect(new TextDecoder().decode(opts.challenge as ArrayBuffer)).toBe("server-challenge");
    expect(new TextDecoder().decode(opts.user.id as ArrayBuffer)).toBe("user-1");
    expect(opts.rp.id).toBe("localhost");
    expect(new Uint8Array(opts.excludeCredentials![0]!.id as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));

    // 2. The authenticator's raw attestation goes back — base64url, and NO client-asserted public key.
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe("/api/approvals/passkey");
    const body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown> & { response: Record<string, string> };
    expect(body["id"]).toBe("AQIDBA");
    expect(body["rawId"]).toBe("AQIDBA");
    expect(body["type"]).toBe("public-key");
    expect(body.response["clientDataJSON"]).toBe("e30");
    expect(body.response["attestationObject"]).not.toMatch(/[+/=]/); // base64url, unpadded
    expect(body).not.toHaveProperty("publicKeySpki");
  });

  it("tolerates options with no excludeCredentials", async () => {
    const create = vi.fn(() => Promise.resolve(attestation()));
    stubSupported({ create });
    const { excludeCredentials: _omit, ...bare } = OPTIONS;
    const f = vi.fn();
    f.mockResolvedValueOnce(json({ options: bare })).mockResolvedValueOnce(json({}, 201));
    vi.stubGlobal("fetch", f);
    await enrolPasskey();
    const opts = (create.mock.calls[0] as unknown as [{ publicKey: PublicKeyCredentialCreationOptions }])[0].publicKey;
    expect(opts.excludeCredentials).toEqual([]);
  });

  it("raises a typed ReauthRequiredError when the gateway wants a fresh proof of identity", async () => {
    stubSupported({ create: vi.fn() });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ code: "reauth_required", method: "password" }, 403))));
    const err = await enrolPasskey().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReauthRequiredError);
    expect((err as ReauthRequiredError).method).toBe("password");
  });

  it("raises ReauthRequiredError if the session goes stale between the two steps", async () => {
    stubSupported({ create: vi.fn(() => Promise.resolve(attestation())) });
    vi.stubGlobal("fetch", twoStep(json({ code: "reauth_required", method: "step_up" }, 403)));
    const err = await enrolPasskey().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReauthRequiredError);
    expect((err as ReauthRequiredError).method).toBe("step_up");
  });

  it("surfaces the server's message when it won't start enrolment (and a fallback when it gives none)", async () => {
    stubSupported({ create: vi.fn() });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ error: "autonomous principals cannot enrol a human passkey" }, 403))));
    await expect(enrolPasskey()).rejects.toThrow(/autonomous principals/);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("nope", { status: 500 }))));
    await expect(enrolPasskey()).rejects.toThrow(/Could not start passkey enrolment/);
  });

  it("throws when the ceremony is cancelled (null credential)", async () => {
    stubSupported({ create: vi.fn(() => Promise.resolve(null)) });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ options: OPTIONS }))));
    await expect(enrolPasskey()).rejects.toThrow(/cancelled/);
  });

  it("explains why the browser refused the ceremony", async () => {
    const failing = (name: string, message = "") => {
      stubSupported({ create: vi.fn(() => Promise.reject(Object.assign(new Error(message), { name }))) });
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ options: OPTIONS }))));
      return enrolPasskey();
    };
    await expect(failing("SecurityError")).rejects.toThrow(/WEBAUTHN_RP_ID/); // relying-party id ≠ this address
    await expect(failing("InvalidStateError")).rejects.toThrow(/already enrolled/);
    await expect(failing("NotAllowedError")).rejects.toThrow(/cancelled/);
    await expect(failing("UnknownError", "authenticator went away")).rejects.toThrow(/authenticator went away/);
    await expect(failing("UnknownError")).rejects.toThrow(/Passkey enrolment failed/);
  });

  it("throws when the authenticator returns no attestation", async () => {
    stubSupported({ create: vi.fn(() => Promise.resolve({ rawId: buf(1), response: { clientDataJSON: buf(1) } })) });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ options: OPTIONS }))));
    await expect(enrolPasskey()).rejects.toThrow(/usable registration/);
  });

  it("surfaces the server's verdict when it rejects the registration (and a fallback when it gives none)", async () => {
    stubSupported({ create: vi.fn(() => Promise.resolve(attestation())) });
    vi.stubGlobal("fetch", twoStep(json({ error: "Passkey registration could not be verified: origin mismatch" }, 403)));
    await expect(enrolPasskey()).rejects.toThrow(/could not be verified/);
    vi.stubGlobal("fetch", twoStep(new Response("nope", { status: 500 })));
    await expect(enrolPasskey()).rejects.toThrow(/register the passkey with the server/);
  });
});

describe("passkeyStepUp", () => {
  it("throws when the browser doesn't support passkeys", async () => {
    await expect(passkeyStepUp()).rejects.toThrow(/doesn't support passkeys/);
  });

  it("returns needsEnrolment when the user has no passkey (409)", async () => {
    stubSupported({ get: vi.fn() });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 409 }))));
    expect(await passkeyStepUp()).toEqual({ ok: false, needsEnrolment: true });
  });

  it("throws when the challenge request fails", async () => {
    stubSupported({ get: vi.fn() });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("boom", { status: 500 }))));
    await expect(passkeyStepUp()).rejects.toThrow(/start passkey verification/);
  });

  it("runs the assertion and posts it; resolves { ok: true } on success", async () => {
    const get = vi.fn(() =>
      Promise.resolve({
        rawId: buf(5, 6, 7, 8),
        response: { clientDataJSON: buf(1, 2), authenticatorData: buf(3, 4), signature: buf(5, 6) } as unknown as AuthenticatorAssertionResponse,
      }),
    );
    stubSupported({ get });
    const fetchMock = vi.fn((url: string) => {
      if (String(url).includes("challenge")) {
        return Promise.resolve(new Response(JSON.stringify({ challenge: "YWJj", rpId: "localhost", credentialIds: ["YWJjZA"] }), { status: 200 }));
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    expect(await passkeyStepUp()).toEqual({ ok: true });

    // The challenge (base64url) was decoded and handed to navigator.credentials.get with the allow-list.
    const getOpts = (get.mock.calls[0]![0] as { publicKey: PublicKeyCredentialRequestOptions }).publicKey;
    expect(getOpts.rpId).toBe("localhost");
    expect(getOpts.allowCredentials).toHaveLength(1);
    expect(getOpts.challenge).toBeInstanceOf(ArrayBuffer);

    // The assertion is posted with base64url fields + the echoed challenge.
    const post = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/step-up"))!;
    const body = JSON.parse(String((post[1] as RequestInit).body)) as Record<string, string>;
    expect(body.challenge).toBe("YWJj");
    expect(body.credentialId).not.toMatch(/[+/=]/);
    expect(body.clientDataJSON.length).toBeGreaterThan(0);
    expect(body.authenticatorData.length).toBeGreaterThan(0);
    expect(body.signature.length).toBeGreaterThan(0);
  });

  it("throws when the assertion is cancelled (null)", async () => {
    stubSupported({ get: vi.fn(() => Promise.resolve(null)) });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ challenge: "YWJj", rpId: "localhost", credentialIds: [] }), { status: 200 }))));
    await expect(passkeyStepUp()).rejects.toThrow(/verification was cancelled/);
  });

  it("throws the server's error message when the final verify fails (JSON error body)", async () => {
    stubSupported({ get: vi.fn(() => Promise.resolve({ rawId: buf(1), response: { clientDataJSON: buf(1), authenticatorData: buf(2), signature: buf(3) } })) });
    vi.stubGlobal("fetch", vi.fn((url: string) =>
      String(url).includes("challenge")
        ? Promise.resolve(new Response(JSON.stringify({ challenge: "YWJj", rpId: "localhost", credentialIds: ["YWJj"] }), { status: 200 }))
        : Promise.resolve(new Response(JSON.stringify({ error: "signature invalid" }), { status: 400 })),
    ) as unknown as typeof fetch);
    await expect(passkeyStepUp()).rejects.toThrow("signature invalid");
  });

  it("throws a default message when the final verify fails with a non-JSON body", async () => {
    stubSupported({ get: vi.fn(() => Promise.resolve({ rawId: buf(1), response: { clientDataJSON: buf(1), authenticatorData: buf(2), signature: buf(3) } })) });
    vi.stubGlobal("fetch", vi.fn((url: string) =>
      String(url).includes("challenge")
        ? Promise.resolve(new Response(JSON.stringify({ challenge: "YWJj", rpId: "localhost", credentialIds: ["YWJj"] }), { status: 200 }))
        : Promise.resolve(new Response("<html>", { status: 500 })),
    ) as unknown as typeof fetch);
    await expect(passkeyStepUp()).rejects.toThrow(/Passkey verification failed/);
  });
});
