import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { KeyRound, ShieldCheck } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "../../lib/auth";
import { passkeySupported, enrolPasskey, passkeyStepUp } from "../../lib/passkey";
import { ReauthRequiredError, regenerateRecoveryCodes, type ReauthMethod } from "../../lib/reauth";
import { ReauthPrompt } from "./ReauthPrompt";

/**
 * PASSKEY security — enrol a hardware passkey and STEP UP the current session to strong auth. This is what a
 * native (local password) admin uses to unlock admin/PMO when the deployment requires a passkey
 * (LOCAL_ADMIN_REQUIRE_PASSKEY): a local password alone isn't strong auth, so admin actions stay locked until a
 * passkey step-up. Shown to any signed-in user (the same passkey also signs approvals). When the session is
 * already strong, the step-up shows as satisfied.
 */
export function PasskeySecurity() {
  const { data: auth } = useAuth();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [busy, setBusy] = useState<"enrol" | "stepup" | "codes" | null>(null);
  // Which action the re-auth prompt is guarding, so it retries the right one.
  const [retry, setRetry] = useState<"enrol" | "codes">("enrol");
  // Set when the gateway wants a fresh proof of identity before it will enrol a factor (lib/reauth).
  const [reauth, setReauth] = useState<ReauthMethod | null>(null);
  // The recovery codes that came back with the account's first factor — shown once, then dropped.
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);

  if (!auth?.authenticated) return null;
  const supported = passkeySupported();

  const enrol = async (): Promise<void> => {
    if (!supported || busy) return;
    setBusy("enrol");
    try {
      const { recoveryCodes: codes } = await enrolPasskey();
      if (codes?.length) setRecoveryCodes(codes);
      setReauth(null);
      toast({ title: "PASSKEY ENROLLED", description: "You can now step up to strong auth with it." });
    } catch (e) {
      // Not a failure: the session just has to prove who it is first — show the prompt, then retry.
      if (e instanceof ReauthRequiredError) { setRetry("enrol"); setReauth(e.method); return; }
      toast({ title: "ENROLMENT FAILED", description: e instanceof Error ? e.message : "Try again.", variant: "destructive" });
    } finally { setBusy(null); }
  };

  // A fresh set of recovery codes (replacing the old one) — for an account that has used some, or that
  // enrolled its passkey before recovery codes were issued with it.
  const newCodes = async (): Promise<void> => {
    if (busy) return;
    setBusy("codes");
    try {
      setRecoveryCodes(await regenerateRecoveryCodes());
      setReauth(null);
    } catch (e) {
      if (e instanceof ReauthRequiredError) { setRetry("codes"); setReauth(e.method); return; }
      toast({ title: "COULD NOT CREATE CODES", description: e instanceof Error ? e.message : "Try again.", variant: "destructive" });
    } finally { setBusy(null); }
  };

  const stepUp = async (): Promise<void> => {
    if (!supported || busy) return;
    setBusy("stepup");
    try {
      const r = await passkeyStepUp();
      if (r.needsEnrolment) { toast({ title: "NO PASSKEY YET", description: "Enrol a passkey first, then step up.", variant: "destructive" }); return; }
      await qc.invalidateQueries({ queryKey: ["auth", "me"] });
      toast({ title: "STRONG AUTH UNLOCKED", description: "Admin actions are now available for this session." });
    } catch (e) {
      toast({ title: "VERIFICATION FAILED", description: e instanceof Error ? e.message : "Try again.", variant: "destructive" });
    } finally { setBusy(null); }
  };

  return (
    <Card data-testid="passkey-security">
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><KeyRound className="w-4 h-4" /> Passkey &amp; step-up</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          A passkey is a hardware-bound second factor. Enrol one, then <strong>step up</strong> to unlock admin
          / PMO actions on this session — a local password alone isn't strong enough when the deployment requires
          a passkey. The same passkey also signs approvals.
        </p>
        {auth.strongAuth ? (
          <p className="flex items-center gap-1.5 text-xs text-emerald-600" data-testid="passkey-strong">
            <ShieldCheck className="w-3.5 h-3.5" /> This session already holds strong auth.
          </p>
        ) : (
          <p className="text-xs text-amber-600" data-testid="passkey-weak">
            This session is not strong-auth yet{auth.local ? " (local password)" : ""}. Step up to unlock privileged actions.
          </p>
        )}
        {!supported && <p className="text-xs text-muted-foreground">This browser doesn't support passkeys.</p>}
        {recoveryCodes.length > 0 && (
          <div className="space-y-2 border border-border p-3" data-testid="passkey-recovery-codes">
            <p className="text-sm font-semibold">Save your recovery codes</p>
            <p className="text-xs text-muted-foreground">
              Each works once. If you lose your passkey, a recovery code is the only way to add a new one — your
              password alone won&apos;t be enough. They won&apos;t be shown again.
            </p>
            <ul className="grid grid-cols-2 gap-1 font-mono text-sm">
              {recoveryCodes.map((c) => <li key={c} className="border border-border px-2 py-1">{c}</li>)}
            </ul>
            <Button type="button" onClick={() => setRecoveryCodes([])}>I&apos;ve saved them</Button>
          </div>
        )}
        {reauth && <ReauthPrompt method={reauth} onDone={() => { setReauth(null); void (retry === "codes" ? newCodes() : enrol()); }} onCancel={() => setReauth(null)} />}
        <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={!supported || busy !== null} onClick={() => void enrol()} data-testid="passkey-enrol">
            {busy === "enrol" ? "…" : "Enrol a passkey"}
          </Button>
          <Button type="button" disabled={!supported || busy !== null || auth.strongAuth} onClick={() => void stepUp()} data-testid="passkey-stepup">
            {busy === "stepup" ? "…" : "Step up with passkey"}
          </Button>
          <Button type="button" variant="ghost" disabled={busy !== null} onClick={() => void newCodes()} data-testid="passkey-new-codes">
            {busy === "codes" ? "…" : "New recovery codes"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
