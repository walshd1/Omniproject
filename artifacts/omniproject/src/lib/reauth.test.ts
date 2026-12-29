import { describe, it, expect, afterEach, vi } from "vitest";
import { ReauthRequiredError, reauthErrorFrom, reauthDemand, reauthWithPassword, proveFactorWithCode } from "./reauth";
import { responseError } from "./api";

/**
 * Enrolment re-authentication (client): recognising the gateway's `reauth_required` gate and satisfying it.
 */
const json = (body: unknown, status: number): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
afterEach(() => vi.unstubAllGlobals());

describe("reauthErrorFrom", () => {
  it("maps the gate's body to a typed error carrying the method", () => {
    const e = reauthErrorFrom({ code: "reauth_required", method: "password" });
    expect(e).toBeInstanceOf(ReauthRequiredError);
    expect(e!.method).toBe("password");
    expect(e!.name).toBe("ReauthRequiredError");
  });

  it("treats any method other than password as a provider step-up", () => {
    expect(reauthErrorFrom({ code: "reauth_required", method: "step_up" })!.method).toBe("step_up");
    expect(reauthErrorFrom({ code: "reauth_required" })!.method).toBe("step_up");
  });

  it("is null for anything that isn't the enrolment gate", () => {
    expect(reauthErrorFrom({ code: "step_up_required" })).toBeNull();
    expect(reauthErrorFrom({})).toBeNull();
    expect(reauthErrorFrom(null)).toBeNull();
    expect(reauthErrorFrom(undefined)).toBeNull();
  });
});

describe("reauthDemand", () => {
  it("recognises the gate's 403 and leaves the body readable", async () => {
    const res = json({ code: "reauth_required", method: "password", error: "Confirm it's you" }, 403);
    expect((await reauthDemand(res))!.method).toBe("password");
    expect(((await res.json()) as { error: string }).error).toBe("Confirm it's you");
  });

  it("is null for other statuses, other 403s, and unparseable bodies", async () => {
    expect(await reauthDemand(json({ code: "reauth_required" }, 200))).toBeNull();
    expect(await reauthDemand(json({ error: "forbidden" }, 403))).toBeNull();
    expect(await reauthDemand(new Response("not json", { status: 403 }))).toBeNull();
  });
});

describe("reauthWithPassword", () => {
  it("posts the password to the re-check endpoint and resolves on success", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(json({ ok: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);
    await expect(reauthWithPassword("hunter2")).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/auth/local/reauth");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ password: "hunter2" });
  });

  it("throws the server's message on a wrong password, and a fallback when it gives none", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ error: "That password is incorrect." }, 401))));
    await expect(reauthWithPassword("x")).rejects.toThrow("That password is incorrect.");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("", { status: 500 }))));
    await expect(reauthWithPassword("x")).rejects.toThrow("Could not confirm your password.");
  });
});

describe("responseError (shared request helper)", () => {
  it("turns the enrolment gate into the typed error, so sendJson callers can catch it", () => {
    const e = responseError(json({}, 403), { code: "reauth_required", method: "password", error: "Confirm it's you" });
    expect(e).toBeInstanceOf(ReauthRequiredError);
  });

  it("still maps step-up and plain errors as before", () => {
    expect(responseError(json({}, 403), { code: "step_up_required" }).message).toBe("step_up_required");
    expect(responseError(json({}, 500), { error: "boom" }).message).toBe("boom");
  });
});

describe("factor_required (the account already has a factor)", () => {
  it("maps the gate's body to the typed error with the `factor` method", () => {
    const e = reauthErrorFrom({ code: "factor_required" });
    expect(e).toBeInstanceOf(ReauthRequiredError);
    expect(e?.method).toBe("factor");
  });

  it("sends six digits as an authenticator code and anything else as a recovery code", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(json({ ok: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);
    await proveFactorWithCode(" 123456 ");
    await proveFactorWithCode("aaaa-bbbb-cccc-dddd");
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]![0]).toBe("/api/auth/totp/step-up");
    expect(JSON.parse(String(calls[0]![1].body))).toEqual({ code: "123456" });
    expect(calls[1]![0]).toBe("/api/auth/recovery/verify");
    expect(JSON.parse(String(calls[1]![1].body))).toEqual({ recoveryCode: "aaaa-bbbb-cccc-dddd" });
  });

  it("throws the server's message when the code is refused", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ error: "That recovery code is not valid, or has already been used." }, 401))));
    await expect(proveFactorWithCode("aaaa-bbbb-cccc-dddd")).rejects.toThrow("not valid");
  });
});
