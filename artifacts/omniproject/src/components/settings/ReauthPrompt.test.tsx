import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders } from "../../test/utils";

/**
 * ReauthPrompt — the inline "confirm it's you" step shown when enrolling a sign-in factor on a session that
 * hasn't proven its identity recently. Local accounts re-enter a password; others go back to their provider.
 */
const h = vi.hoisted(() => ({ reauth: vi.fn(), stepUp: vi.fn(), prove: vi.fn(), passkey: vi.fn() }));
vi.mock("../../lib/reauth", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/reauth")>()), reauthWithPassword: h.reauth, proveFactorWithCode: h.prove }));
vi.mock("../../lib/passkey", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/passkey")>()), passkeySupported: () => true, passkeyStepUp: h.passkey }));
vi.mock("../../lib/step-up", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/step-up")>()), stepUp: h.stepUp }));

import { ReauthPrompt } from "./ReauthPrompt";

beforeEach(() => { h.reauth.mockReset(); h.stepUp.mockReset(); h.prove.mockReset(); h.passkey.mockReset(); });

describe("ReauthPrompt (password)", () => {
  it("re-checks the password and hands control back so the caller can retry", async () => {
    h.reauth.mockResolvedValue(undefined);
    const onDone = vi.fn();
    renderWithProviders(<ReauthPrompt method="password" onDone={onDone} onCancel={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled(); // nothing typed yet
    fireEvent.change(screen.getByLabelText("Your password"), { target: { value: "hunter2" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(h.reauth).toHaveBeenCalledWith("hunter2");
  });

  it("shows the server's reason on a wrong password and does not proceed", async () => {
    h.reauth.mockRejectedValue(new Error("That password is incorrect."));
    const onDone = vi.fn();
    renderWithProviders(<ReauthPrompt method="password" onDone={onDone} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Your password"), { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That password is incorrect.");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("falls back to a generic message for a non-Error rejection", async () => {
    h.reauth.mockRejectedValue("weird");
    renderWithProviders(<ReauthPrompt method="password" onDone={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Your password"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm your password.");
  });

  it("can be cancelled", () => {
    const onCancel = vi.fn();
    renderWithProviders(<ReauthPrompt method="password" onDone={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe("ReauthPrompt (provider step-up)", () => {
  it("proceeds straight away when the re-auth completes in place", async () => {
    h.stepUp.mockResolvedValue(true);
    const onDone = vi.fn();
    renderWithProviders(<ReauthPrompt method="step_up" onDone={onDone} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it("tells the user to finish signing in when the re-auth leaves the page or emails a link", async () => {
    h.stepUp.mockResolvedValue(false);
    const onDone = vi.fn();
    renderWithProviders(<ReauthPrompt method="step_up" onDone={onDone} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(await screen.findByTestId("reauth-sent")).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("can be cancelled", () => {
    const onCancel = vi.fn();
    renderWithProviders(<ReauthPrompt method="step_up" onDone={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe("ReauthPrompt (existing factor)", () => {
  it("accepts an authenticator or recovery code and hands control back", async () => {
    h.prove.mockResolvedValue(undefined);
    const onDone = vi.fn();
    renderWithProviders(<ReauthPrompt method="factor" onDone={onDone} onCancel={vi.fn()} />);
    expect(screen.getByTestId("reauth-factor")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Authenticator or recovery code"), { target: { value: "aaaa-bbbb-cccc-dddd" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(h.prove).toHaveBeenCalledWith("aaaa-bbbb-cccc-dddd");
  });

  it("shows the server's refusal and does not proceed", async () => {
    h.prove.mockRejectedValue(new Error("That recovery code is not valid, or has already been used."));
    const onDone = vi.fn();
    renderWithProviders(<ReauthPrompt method="factor" onDone={onDone} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Authenticator or recovery code"), { target: { value: "zzzz-zzzz-zzzz-zzzz" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("not valid");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("can be satisfied with an already-enrolled passkey", async () => {
    h.passkey.mockResolvedValue({ ok: true });
    const onDone = vi.fn();
    renderWithProviders(<ReauthPrompt method="factor" onDone={onDone} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Use your passkey" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });
});
