import { describe, it, expect, vi, afterEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { renderWithProviders } from "../../test/utils";
import { PasskeySecurity } from "./PasskeySecurity";
import * as passkey from "../../lib/passkey";
import * as reauth from "../../lib/reauth";

let authState: unknown = { authenticated: true, user: { sub: "local:1" }, strongAuth: false, local: true };
vi.mock("../../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/auth")>();
  return { ...actual, useAuth: () => ({ data: authState }) };
});

afterEach(() => vi.restoreAllMocks());
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });

describe("PasskeySecurity", () => {
  it("shows the weak-auth prompt and steps up via the passkey helper", async () => {
    authState = { authenticated: true, user: { sub: "local:1" }, strongAuth: false, local: true };
    vi.spyOn(passkey, "passkeySupported").mockReturnValue(true);
    const stepUp = vi.spyOn(passkey, "passkeyStepUp").mockResolvedValue({ ok: true });
    renderWithProviders(<PasskeySecurity />, { client: client() });

    expect(screen.getByTestId("passkey-weak")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("passkey-stepup"));
    await waitFor(() => expect(stepUp).toHaveBeenCalled());
  });

  it("shows the satisfied state and disables step-up when already strong", () => {
    authState = { authenticated: true, user: { sub: "local:1" }, strongAuth: true, local: true };
    vi.spyOn(passkey, "passkeySupported").mockReturnValue(true);
    renderWithProviders(<PasskeySecurity />, { client: client() });
    expect(screen.getByTestId("passkey-strong")).toBeInTheDocument();
    expect(screen.getByTestId("passkey-stepup")).toBeDisabled();
  });

  it("enrols a passkey and confirms it", async () => {
    authState = { authenticated: true, user: { sub: "local:1" }, strongAuth: false, local: true };
    vi.spyOn(passkey, "passkeySupported").mockReturnValue(true);
    const enrol = vi.spyOn(passkey, "enrolPasskey").mockResolvedValue(undefined);
    renderWithProviders(<PasskeySecurity />, { client: client() });
    fireEvent.click(screen.getByTestId("passkey-enrol"));
    await waitFor(() => expect(enrol).toHaveBeenCalled());
    expect(screen.queryByTestId("reauth-prompt")).not.toBeInTheDocument();
  });

  it("asks for the password when the gateway wants a fresh proof of identity, then retries the enrolment", async () => {
    authState = { authenticated: true, user: { sub: "local:1" }, strongAuth: false, local: true };
    vi.spyOn(passkey, "passkeySupported").mockReturnValue(true);
    const enrol = vi.spyOn(passkey, "enrolPasskey")
      .mockRejectedValueOnce(new reauth.ReauthRequiredError("password"))
      .mockResolvedValueOnce(undefined);
    const recheck = vi.spyOn(reauth, "reauthWithPassword").mockResolvedValue(undefined);
    renderWithProviders(<PasskeySecurity />, { client: client() });

    fireEvent.click(screen.getByTestId("passkey-enrol"));
    expect(await screen.findByTestId("reauth-prompt")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Your password"), { target: { value: "hunter2" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(enrol).toHaveBeenCalledTimes(2));
    expect(recheck).toHaveBeenCalledWith("hunter2");
    await waitFor(() => expect(screen.queryByTestId("reauth-prompt")).not.toBeInTheDocument());
  });

  it("lets the user back out of the re-auth prompt", async () => {
    authState = { authenticated: true, user: { sub: "local:1" }, strongAuth: false, local: true };
    vi.spyOn(passkey, "passkeySupported").mockReturnValue(true);
    vi.spyOn(passkey, "enrolPasskey").mockRejectedValue(new reauth.ReauthRequiredError("step_up"));
    renderWithProviders(<PasskeySecurity />, { client: client() });
    fireEvent.click(screen.getByTestId("passkey-enrol"));
    expect(await screen.findByTestId("reauth-prompt")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("reauth-prompt")).not.toBeInTheDocument();
  });

  it("still reports a genuine enrolment failure", async () => {
    authState = { authenticated: true, user: { sub: "local:1" }, strongAuth: false, local: true };
    vi.spyOn(passkey, "passkeySupported").mockReturnValue(true);
    const enrol = vi.spyOn(passkey, "enrolPasskey").mockRejectedValue(new Error("Passkey enrolment was cancelled."));
    renderWithProviders(<PasskeySecurity />, { client: client() });
    fireEvent.click(screen.getByTestId("passkey-enrol"));
    await waitFor(() => expect(enrol).toHaveBeenCalled());
    expect(screen.queryByTestId("reauth-prompt")).not.toBeInTheDocument();
  });
});
