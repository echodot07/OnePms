import { useEffect, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { api } from "../api";
import { Field, useToast } from "../ui";

/** Scan → confirm code → show recovery codes once. Used in My account and the forced setup screen. */
export function MfaSetup({ onDone }: { onDone: () => void }) {
  const toast = useToast();
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [qr, setQr] = useState("");
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);

  const start = async () => {
    setBusy(true);
    try {
      const s = await api<{ secret: string; otpauthUrl: string }>("POST", "/auth/mfa/setup", {});
      setSetup(s);
      setQr(await QRCode.toDataURL(s.otpauthUrl, { margin: 1, width: 220 }));
    } catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };

  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ recoveryCodes: string[] }>("POST", "/auth/mfa/enable", { code });
      setCodes(r.recoveryCodes);
    } catch (err: any) { toast(err.message, "error"); }
    finally { setBusy(false); }
  };

  if (codes) {
    return (
      <div className="sheet-form">
        <h3 style={{ margin: 0 }}>✅ Two-factor sign-in is on</h3>
        <p><b>Save these 10 backup codes</b> somewhere safe (print or write them down). Each one works once if you lose your phone. They won't be shown again.</p>
        <div className="recovery-codes">{codes.map((c) => <code key={c}>{c}</code>)}</div>
        <div className="action-row">
          <button className="btn" onClick={() => navigator.clipboard?.writeText(codes.join("\n")).then(() => toast("Copied"))}>Copy</button>
          <button className="btn" onClick={() => { const w = window.open("", "_blank"); w?.document.write(`<pre style="font:18px monospace">OnePMS backup codes\n\n${codes.join("\n")}</pre><script>print()</script>`); w?.document.close(); }}>Print</button>
          <button className="btn primary" onClick={onDone}>I saved them</button>
        </div>
      </div>
    );
  }

  if (!setup) {
    return (
      <div className="sheet-form">
        <p>You'll need an authenticator app on your phone, such as <b>Google Authenticator</b>, <b>Microsoft Authenticator</b> or <b>Authy</b> (all free).</p>
        <div><button className="btn primary" disabled={busy} onClick={start}>Set up two-factor sign-in</button></div>
      </div>
    );
  }

  return (
    <form className="sheet-form" onSubmit={confirm}>
      <p><b>1.</b> In the app, tap <b>+</b> and scan this code:</p>
      <div className="mfa-qr">{qr && <img src={qr} alt="QR code for your authenticator app" width={220} height={220} />}
        <div><small className="muted">Can't scan? Enter this key instead:</small><code className="mfa-secret">{setup.secret.match(/.{1,4}/g)!.join(" ")}</code></div>
      </div>
      <p><b>2.</b> Type the 6-digit code the app shows:</p>
      <div className="with-btn" style={{ maxWidth: 320 }}>
        <input className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="123456" autoFocus required />
        <button className="btn primary" disabled={busy || code.length !== 6}>Turn on</button>
      </div>
    </form>
  );
}

/** Shown after sign-in when the hotel requires two-factor and this person hasn't set it up. */
export function ForcedMfaSetup({ name, onDone, onSignOut }: { name: string; onDone: () => void; onSignOut: () => void }) {
  return (
    <div className="auth-wrap">
      <div className="auth-card" style={{ width: "min(560px, 100%)" }}>
        <div className="brand dark"><div className="brandmark">1P</div><div><b>OnePMS</b><small>Two-factor sign-in</small></div></div>
        <h1>Hi {name}, one more step</h1>
        <p className="muted">The hotel requires two-factor sign-in for everyone. It takes about a minute.</p>
        <MfaSetup onDone={onDone} />
        <p style={{ marginTop: 18 }}><button className="btn sm" onClick={onSignOut}>Sign out</button></p>
      </div>
    </div>
  );
}

/** Step 2 of sign-in. */
export function MfaCode({ challenge, onDone, onBack }: { challenge: string; onDone: () => void; onBack: () => void }) {
  const [code, setCode] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  useEffect(() => { setCode(""); setError(null); }, [useRecovery]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await api<{ usedRecoveryCode: boolean; recoveryCodesLeft: number }>("POST", "/auth/mfa/verify", { challenge, code });
      if (r.usedRecoveryCode) toast(`Backup code used. ${r.recoveryCodesLeft} left. Set up two-factor again if you lost your phone.`);
      onDone();
    } catch (err: any) {
      setError(err.message);
      if (/Start again/.test(err.message)) setTimeout(onBack, 1500);
    } finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} className="auth-form">
      <Field label={useRecovery ? "Backup code" : "6-digit code from your authenticator app"}>
        {useRecovery
          ? <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX" autoFocus required autoComplete="off" />
          : <input className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="123456" autoFocus required />}
      </Field>
      {error && <div className="form-error">{error}</div>}
      <button className="btn primary block" disabled={busy || (!useRecovery && code.length !== 6)}>{busy ? "Checking…" : "Verify"}</button>
      <div className="row-between">
        <button type="button" className="btn sm" onClick={() => setUseRecovery(!useRecovery)}>{useRecovery ? "Use app code" : "Lost your phone? Use a backup code"}</button>
        <button type="button" className="btn sm" onClick={onBack}>Back</button>
      </div>
    </form>
  );
}
