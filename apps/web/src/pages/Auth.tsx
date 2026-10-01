import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api";
import { Field, useToast } from "../ui";
import { MfaCode } from "./Mfa";
import { useCaptcha } from "../captcha";

function AuthCard({ title, sub, children }: { title: string; sub: string; children: React.ReactNode }) {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand dark"><div className="brandmark">1P</div><div><b>OnePMS</b><small>Hotel management</small></div></div>
        <h1>{title}</h1>
        <p className="muted">{sub}</p>
        {children}
      </div>
    </div>
  );
}

type LoginReply = { ok?: boolean; mfaRequired?: boolean; method?: "email" | "authenticator"; challenge?: string; sentTo?: string; authenticator?: boolean };

export function Login({ onDone, onSignup, onSuperAdminSetup, notice }: { onDone: () => void; onSignup: () => void; onSuperAdminSetup?: (() => void) | undefined; notice?: string | null }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<LoginReply | null>(null);
  const [forgot, setForgot] = useState(false);
  const [captchaBox, captchaToken, captchaOn, resetCaptcha] = useCaptcha();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<LoginReply>("POST", "/auth/login", { email, password, captchaToken });
      if (r.mfaRequired && r.challenge) { setStep(r); setPassword(""); }
      else onDone();
    } catch (err: any) {
      setError(err.message);
      resetCaptcha();
    } finally {
      setBusy(false);
    }
  };

  if (forgot) return <ForgotPassword email={email} onBack={() => setForgot(false)} />;

  if (step?.challenge) {
    return step.method === "email"
      ? <AuthCard title="Check your email" sub={`We sent a 6-digit sign-in code to ${step.sentTo}. It expires in 10 minutes.`}>
          <EmailCode challenge={step.challenge} authenticator={!!step.authenticator} onDone={onDone} onBack={() => setStep(null)} />
        </AuthCard>
      : <AuthCard title="Two-factor sign-in" sub={`Signing in as ${email}`}>
          <MfaCode challenge={step.challenge} onDone={onDone} onBack={() => setStep(null)} />
        </AuthCard>;
  }

  return (
    <AuthCard title="Sign in" sub="Use your OnePMS account. A code will be emailed to you.">
      {notice && <div className="info-box" role="status" style={{ marginBottom: 12 }}>{notice}</div>}
      <form onSubmit={submit} className="auth-form">
        <Field label="Email"><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></Field>
        <Field label="Password"><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
        {captchaBox}
        {error && <div className="form-error" role="alert">{error}</div>}
        <button className="btn primary block" disabled={busy || (captchaOn && !captchaToken)}>{busy ? "Signing in…" : "Sign in"}</button>
        <p style={{ textAlign: "center", margin: 0 }}><a href="#/" onClick={(e) => { e.preventDefault(); setForgot(true); }}>Forgot password?</a></p>
      </form>
      <p className="muted" style={{ marginTop: 16, textAlign: "center" }}>New hotel with an access code? <a href="#/signup" onClick={(e) => { e.preventDefault(); onSignup(); }}>Create your hotel account</a></p>
      {onSuperAdminSetup && <p className="muted" style={{ textAlign: "center" }}><a href="#/" onClick={(e) => { e.preventDefault(); onSuperAdminSetup(); }}>Create the OnePMS Super Admin (setup code)</a></p>}
    </AuthCard>
  );
}

/** "Forgot password": a 6-digit code is emailed; type it here with a new password. */
function ForgotPassword({ email: start, onBack }: { email: string; onBack: () => void }) {
  const [email, setEmail] = useState(start);
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [pw, setPw] = useState({ next: "", confirm: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [captchaBox, captchaToken, captchaOn, resetCaptcha] = useCaptcha();
  const request = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await api("POST", "/auth/password-reset/request", { email, captchaToken }); setSent(true); }
    catch (err: any) { setError(err.message); resetCaptcha(); } finally { setBusy(false); }
  };
  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    if (pw.next !== pw.confirm) return setError("Passwords don't match.");
    setBusy(true); setError(null);
    try { await api("POST", "/auth/password-reset/confirm", { email, code, password: pw.next }); setDone(true); }
    catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  if (done) return (
    <AuthCard title="Password changed" sub="Every device was signed out. Sign in with your new password; we'll email you a sign-in code as usual.">
      <button className="btn primary block" onClick={onBack}>Go to sign in</button>
    </AuthCard>
  );
  if (!sent) return (
    <AuthCard title="Forgot your password?" sub="Enter your account email. If it has a OnePMS account, we'll email a 6-digit code to reset your password.">
      <form onSubmit={request} className="auth-form">
        <Field label="Email"><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></Field>
        {captchaBox}
        {error && <div className="form-error" role="alert">{error}</div>}
        <button className="btn primary block" disabled={busy || (captchaOn && !captchaToken)}>{busy ? "Sending…" : "Email me a code"}</button>
      </form>
      <p className="muted" style={{ marginTop: 16, textAlign: "center" }}><a href="#/" onClick={(e) => { e.preventDefault(); onBack(); }}>Back to sign in</a></p>
    </AuthCard>
  );
  return (
    <AuthCard title="Check your email" sub={`If ${email} has a OnePMS account, a 6-digit code is on its way. It expires in 30 minutes.`}>
      <form onSubmit={confirm} className="auth-form">
        <Field label="6-digit code from the email"><input className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="123456" required autoFocus /></Field>
        <Field label="New password" hint="At least 12 characters. A short sentence works well."><input type="password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} required minLength={12} autoComplete="new-password" /></Field>
        <Field label="Confirm new password"><input type="password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} required minLength={12} autoComplete="new-password" /></Field>
        {error && <div className="form-error" role="alert">{error}</div>}
        <button className="btn primary block" disabled={busy || code.length !== 6}>{busy ? "Saving…" : "Set new password"}</button>
      </form>
      <p className="hint">Not there? Check spam or junk. <a href="#/" onClick={(e) => { e.preventDefault(); setSent(false); setCode(""); resetCaptcha(); }}>Send a new code</a></p>
    </AuthCard>
  );
}

/** Step 2: the emailed code (or the authenticator app / a backup code, for people who set one up). */
function EmailCode({ challenge, authenticator, onDone, onBack }: { challenge: string; authenticator: boolean; onDone: () => void; onBack: () => void }) {
  const toast = useToast();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(30);
  const [app, setApp] = useState(false);
  useEffect(() => { if (wait <= 0) return; const t = setTimeout(() => setWait(wait - 1), 1000); return () => clearTimeout(t); }, [wait]);
  if (app) return <MfaCode challenge={challenge} onDone={onDone} onBack={() => setApp(false)} />;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await api("POST", "/auth/mfa/verify", { challenge, code }); onDone(); }
    catch (err: any) { setError(err.message); if (/Start again|timed out/.test(err.message)) setTimeout(onBack, 1500); }
    finally { setBusy(false); }
  };
  const resend = async () => {
    try { const r = await api<{ sentTo: string }>("POST", "/auth/mfa/resend", { challenge }); toast(`New code sent to ${r.sentTo}`); setWait(30); setCode(""); }
    catch (err: any) { setError(err.message); }
  };
  return (
    <form onSubmit={submit} className="auth-form">
      <Field label="6-digit code from the email">
        <input className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="123456" autoFocus required />
      </Field>
      {error && <div className="form-error">{error}</div>}
      <button className="btn primary block" disabled={busy || code.length !== 6}>{busy ? "Checking…" : "Verify"}</button>
      <div className="row-between">
        <button type="button" className="btn sm" disabled={wait > 0} onClick={resend}>{wait > 0 ? `Resend code (${wait}s)` : "Resend code"}</button>
        {authenticator && <button type="button" className="btn sm" onClick={() => setApp(true)}>Use authenticator app</button>}
        <button type="button" className="btn sm" onClick={onBack}>Back</button>
      </div>
      <p className="hint">Not there? Check spam or junk, then press Resend.</p>
    </form>
  );
}

/** A new hotel signs up with the access code from OnePMS. One hotel per account. */
export function Signup({ onBack }: { onBack: () => void }) {
  const zones = (Intl as any).supportedValuesOf?.("timeZone") as string[] | undefined;
  const [f, setF] = useState({ accessCode: "", hotelName: "", city: "", region: "", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "America/Chicago", displayName: "", email: "", password: "", confirm: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [terms, setTerms] = useState(false);
  /** Step 2: the email the code went to (masked), and the code typed. */
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [emailCode, setEmailCode] = useState("");
  const [captchaBox, captchaToken, captchaOn, resetCaptcha] = useCaptcha();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => { setF({ ...f, [k]: e.target.value }); if (k === "email" || k === "accessCode") { setSentTo(null); setEmailCode(""); } };
  const sendCode = async () => {
    const r = await api<{ sentTo: string }>("POST", "/signup/email-code", { accessCode: f.accessCode, email: f.email, displayName: f.displayName, captchaToken });
    setSentTo(r.sentTo); setEmailCode("");
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (f.password !== f.confirm) return setError("Passwords don't match.");
    setBusy(true); setError(null);
    try {
      // Step 1: email a code to prove the address is theirs. Step 2: create the account with it.
      if (!sentTo) { await sendCode(); return; }
      const { confirm: _c, ...body } = f;
      await api("POST", "/signup", { ...body, city: body.city || undefined, region: body.region || undefined, acceptTerms: terms, emailCode, captchaToken });
      setDone(f.email);
    } catch (err: any) { setError(err.message); } finally { setBusy(false); resetCaptcha(); }
  };
  if (done) return (
    <AuthCard title="Your hotel account is ready" sub={`Sign in with ${done}. We'll email you a code each time you sign in.`}>
      <button className="btn primary block" onClick={onBack}>Go to sign in</button>
    </AuthCard>
  );
  return (
    <AuthCard title="Create your hotel account" sub="You need the access code OnePMS gave you. One account is one hotel; you'll be its Owner.">
      <form onSubmit={submit} className="auth-form">
        <Field label="Access code"><input value={f.accessCode} onChange={set("accessCode")} placeholder="XXXX-XXXX-XXXX-XXXX" required autoFocus autoComplete="off" /></Field>
        <Field label="Hotel name"><input value={f.hotelName} onChange={set("hotelName")} required /></Field>
        <Field label="City"><input value={f.city} onChange={set("city")} /></Field>
        <Field label="State / region"><input value={f.region} onChange={set("region")} /></Field>
        <Field label="Hotel time zone">{zones ? <select value={f.timezone} onChange={set("timezone")}>{zones.filter((z) => /^(America|Pacific|Europe|Asia|Australia|Africa|Atlantic)\//.test(z)).map((z) => <option key={z}>{z}</option>)}</select> : <input value={f.timezone} onChange={set("timezone")} required />}</Field>
        <Field label="Your name"><input value={f.displayName} onChange={set("displayName")} required autoComplete="name" /></Field>
        <Field label="Email" hint="Sign-in codes are sent here."><input type="email" value={f.email} onChange={set("email")} required autoComplete="username" /></Field>
        <Field label="Password" hint="At least 12 characters. A short sentence works well."><input type="password" value={f.password} onChange={set("password")} required minLength={12} autoComplete="new-password" /></Field>
        <Field label="Confirm password"><input type="password" value={f.confirm} onChange={set("confirm")} required autoComplete="new-password" /></Field>
        <label className="check" style={{ alignItems: "flex-start" }}><input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} required />
          <span>I'm 18 or older, I'm allowed to sign up for this hotel, and I agree to the <a href="/terms" target="_blank" rel="noreferrer">Terms of service</a>, <a href="/refunds" target="_blank" rel="noreferrer">Refund policy</a> and <a href="/privacy" target="_blank" rel="noreferrer">Privacy policy</a>.</span></label>
        {sentTo && <Field label={`6-digit code we emailed to ${sentTo}`} hint="Not there? Check spam or junk. It expires in 10 minutes.">
          <input className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={emailCode} onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, ""))} placeholder="123456" required autoFocus />
        </Field>}
        {captchaBox}
        {error && <div className="form-error" role="alert">{error}</div>}
        <button className="btn primary block" disabled={busy || !terms || (captchaOn && !captchaToken) || (!!sentTo && emailCode.length !== 6)}>
          {busy ? (sentTo ? "Creating…" : "Sending code…") : sentTo ? "Create hotel account" : "Email me a code to confirm"}</button>
        {sentTo && <button type="button" className="btn sm block" disabled={busy || (captchaOn && !captchaToken)} onClick={async () => { setBusy(true); setError(null); try { await sendCode(); } catch (err: any) { setError(err.message); } finally { setBusy(false); resetCaptcha(); } }}>Send code again</button>}
      </form>
      <p className="muted" style={{ marginTop: 16, textAlign: "center" }}><a href="#/" onClick={(e) => { e.preventDefault(); onBack(); }}>Back to sign in</a></p>
    </AuthCard>
  );
}

function SetupForm({ path, title, sub, button, onDone }: { path: string; title: string; sub: string; button: string; onDone: () => void }) {
  const [f, setF] = useState({ code: "", displayName: "", email: "", password: "", confirm: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (f.password !== f.confirm) return setError("Passwords don't match.");
    setBusy(true);
    setError(null);
    try {
      await api("POST", path, { code: f.code, displayName: f.displayName, email: f.email, password: f.password });
      onDone();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title={title} sub={sub}>
      <form onSubmit={submit} className="auth-form">
        <Field label="Setup code" hint="Shown in the server window when OnePMS starts."><input value={f.code} onChange={set("code")} required autoFocus autoComplete="off" /></Field>
        <Field label="Your name"><input value={f.displayName} onChange={set("displayName")} required autoComplete="name" /></Field>
        <Field label="Email"><input type="email" value={f.email} onChange={set("email")} required autoComplete="username" /></Field>
        <Field label="Password" hint="At least 12 characters. A short sentence works well."><input type="password" value={f.password} onChange={set("password")} required minLength={12} autoComplete="new-password" /></Field>
        <Field label="Confirm password"><input type="password" value={f.confirm} onChange={set("confirm")} required autoComplete="new-password" /></Field>
        {error && <div className="form-error">{error}</div>}
        <button className="btn primary block" disabled={busy}>{busy ? "Creating…" : button}</button>
      </form>
    </AuthCard>
  );
}

/** Development computer only: the demo hotel's first Owner. */
export const Setup = ({ onDone }: { onDone: () => void }) =>
  <SetupForm path="/setup" title="Create the owner account" sub="First-time setup. This account can change every setting and add staff." button="Create owner account" onDone={onDone} />;

/** First run of OnePMS: the Super Admin who hands out access codes and manages hotel accounts. */
export const SuperAdminSetup = ({ onDone }: { onDone: () => void }) =>
  <SetupForm path="/setup/super-admin" title="Create the Super Admin" sub="The OnePMS operator account: hands out access codes and manages hotel accounts. Use an email that isn't a hotel account." button="Create Super Admin" onDone={onDone} />;

/** After a Super Admin password reset: choose a new password before anything else. */
export function ForcedPasswordChange({ onDone, onSignOut }: { onDone: () => void; onSignOut: () => void }) {
  const [f, setF] = useState({ current: "", next: "", confirm: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (f.next !== f.confirm) return setError("Passwords don't match.");
    setBusy(true); setError(null);
    try { await api("POST", "/auth/password", { current: f.current, next: f.next }); onDone(); } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <AuthCard title="Choose a new password" sub="Your password was reset. Pick a new one to continue.">
      <form onSubmit={submit} className="auth-form">
        <Field label="Temporary password"><input type="password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required autoFocus autoComplete="current-password" /></Field>
        <Field label="New password" hint="At least 12 characters."><input type="password" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required minLength={12} autoComplete="new-password" /></Field>
        <Field label="Confirm new password"><input type="password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} required autoComplete="new-password" /></Field>
        {error && <div className="form-error">{error}</div>}
        <button className="btn primary block" disabled={busy}>{busy ? "Saving…" : "Save new password"}</button>
      </form>
      <p className="muted" style={{ marginTop: 16, textAlign: "center" }}><a href="#/" onClick={(e) => { e.preventDefault(); onSignOut(); }}>Sign out</a></p>
    </AuthCard>
  );
}
