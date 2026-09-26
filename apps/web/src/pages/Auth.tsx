import { useState, type FormEvent } from "react";
import { api } from "../api";
import { Field } from "../ui";
import { MfaCode } from "./Mfa";

function AuthCard({ title, sub, children }: { title: string; sub: string; children: React.ReactNode }) {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand dark"><div className="brandmark">1P</div><div><b>OnePMS</b><small>Welcome Suites Hazelwood</small></div></div>
        <h1>{title}</h1>
        <p className="muted">{sub}</p>
        {children}
      </div>
    </div>
  );
}

export function Login({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ mfaRequired?: boolean; challenge?: string }>("POST", "/auth/login", { email, password });
      if (r.mfaRequired && r.challenge) { setChallenge(r.challenge); setPassword(""); }
      else onDone();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (challenge) {
    return (
      <AuthCard title="Two-factor sign-in" sub={`Signing in as ${email}`}>
        <MfaCode challenge={challenge} onDone={onDone} onBack={() => setChallenge(null)} />
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Sign in" sub="Use your OnePMS staff account.">
      <form onSubmit={submit} className="auth-form">
        <Field label="Email"><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></Field>
        <Field label="Password"><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
        {error && <div className="form-error">{error}</div>}
        <button className="btn primary block" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </AuthCard>
  );
}

export function Setup({ onDone }: { onDone: () => void }) {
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
      await api("POST", "/setup", { code: f.code, displayName: f.displayName, email: f.email, password: f.password });
      onDone();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Create the owner account" sub="First-time setup. This account can change every setting and add staff.">
      <form onSubmit={submit} className="auth-form">
        <Field label="Setup code" hint="Shown in the server window when OnePMS starts."><input value={f.code} onChange={set("code")} required autoFocus autoComplete="off" /></Field>
        <Field label="Your name"><input value={f.displayName} onChange={set("displayName")} required autoComplete="name" /></Field>
        <Field label="Email"><input type="email" value={f.email} onChange={set("email")} required autoComplete="username" /></Field>
        <Field label="Password" hint="At least 12 characters. A short sentence works well."><input type="password" value={f.password} onChange={set("password")} required minLength={12} autoComplete="new-password" /></Field>
        <Field label="Confirm password"><input type="password" value={f.confirm} onChange={set("confirm")} required autoComplete="new-password" /></Field>
        {error && <div className="form-error">{error}</div>}
        <button className="btn primary block" disabled={busy}>{busy ? "Creating…" : "Create owner account"}</button>
      </form>
    </AuthCard>
  );
}
