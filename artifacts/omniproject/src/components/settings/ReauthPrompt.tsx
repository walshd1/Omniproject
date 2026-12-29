import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { proveFactorWithCode, reauthWithPassword, type ReauthMethod } from "../../lib/reauth";
import { passkeyStepUp, passkeySupported } from "../../lib/passkey";
import { stepUp } from "../../lib/step-up";

/**
 * Inline "confirm it's you" prompt shown when the gateway refuses to enrol a sign-in factor — or to change an
 * in-app account — on a session that hasn't proven its identity recently (lib/reauth). A local account re-enters its password here and `onDone`
 * retries the enrolment straight away. Any other account is sent back through its sign-in provider — that
 * leaves the page, so the user picks the enrolment up again on return.
 */
export function ReauthPrompt({ method, onDone, onCancel, reason }: { method: ReauthMethod; onDone: () => void; onCancel: () => void; /** Why a recent sign-in is needed here; defaults to the factor-enrolment wording. */ reason?: string }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);

  const confirmPassword = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await reauthWithPassword(password);
      setPassword("");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not confirm your password.");
    } finally { setBusy(false); }
  };

  // `factor`: the account already has a factor, so adding another needs one it already holds.
  const [code, setCode] = useState("");
  const withCode = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await proveFactorWithCode(code);
      setCode("");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That code was not accepted.");
    } finally { setBusy(false); }
  };
  const withPasskey = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      const r = await passkeyStepUp();
      if (r.ok) onDone();
      else setError("No passkey is enrolled for this account. Use an authenticator or recovery code.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Passkey verification failed.");
    } finally { setBusy(false); }
  };

  const viaProvider = async (): Promise<void> => {
    setBusy(true);
    try {
      // Resolves true only where re-auth completes in place; otherwise it navigates away or emails a link.
      if (await stepUp()) onDone();
      else setSent(true);
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-2 border border-border p-3" data-testid="reauth-prompt">
      <p className="text-xs font-semibold">Confirm it&apos;s you</p>
      <p className="text-xs text-muted-foreground">
        {method === "factor"
          ? "This account already has a sign-in factor. Confirm with one you already have before adding another, so that someone who only knows your password can't add their own. Lost it? Use one of the recovery codes you saved."
          : reason ?? "Adding a sign-in factor needs a recent sign-in, so that someone who only has this open tab can't add their own."}
      </p>
      {method === "factor" ? (
        <div className="flex flex-wrap items-end gap-2" data-testid="reauth-factor">
          {passkeySupported() && <Button type="button" variant="outline" onClick={() => void withPasskey()} disabled={busy}>Use your passkey</Button>}
          <div className="flex flex-col gap-1">
            <Label htmlFor="reauth-factor-code">Authenticator or recovery code</Label>
            <Input id="reauth-factor-code" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} className="w-56" />
          </div>
          <Button type="button" onClick={() => void withCode()} disabled={busy || code.trim().length < 6}>Confirm</Button>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
        </div>
      ) : method === "password" ? (
        <div className="flex items-end gap-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor="reauth-password">Your password</Label>
            <Input id="reauth-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className="w-56" />
          </div>
          <Button type="button" onClick={() => void confirmPassword()} disabled={busy || !password}>Confirm</Button>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
        </div>
      ) : sent ? (
        <p className="text-xs" data-testid="reauth-sent">Finish signing in again (check your email if you use a sign-in link), then come back and try again.</p>
      ) : (
        <div className="flex gap-2">
          <Button type="button" onClick={() => void viaProvider()} disabled={busy}>Sign in again</Button>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
        </div>
      )}
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}
