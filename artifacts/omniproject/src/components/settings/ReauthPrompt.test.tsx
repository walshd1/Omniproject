import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders } from "../../test/utils";

/**
 * ReauthPrompt — the inline "confirm it's you" step shown when enrolling a sign-in factor on a session that
 * hasn't proven its identity recently. Local accounts re-enter a password; others go back to their provider.
 */
const h = vi.hoisted(() => ({ reauth: vi.fn(), stepUp: vi.fn() }));
vi.mock("../../lib/reauth", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/reauth")>()), reauthWithPassword: h.reauth }));
vi.mock("../../lib/step-up", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/step-up")>()), stepUp: h.stepUp }));

import { ReauthPrompt } from "./ReauthPrompt";

beforeEach(() => { h.reauth.mockReset(); h.stepUp.mockReset(); });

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
