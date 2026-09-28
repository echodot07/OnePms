/**
 * Outgoing email over SMTP (Gmail, Outlook/Microsoft 365, or any mail
 * provider). Tests pass their own MailSender, so nothing real is sent.
 */
import nodemailer from "nodemailer";

export type SmtpConfig = { host: string; port: number; secure: boolean; user: string | null; password: string | null; from: string; fromName: string | null };
export type MailMessage = { to: string[]; subject: string; html: string; text: string; attachments?: { filename: string; content: string | Buffer; contentType?: string }[] };
export interface MailSender { send(cfg: SmtpConfig, msg: MailMessage): Promise<{ messageId: string }> }

export const smtpSender: MailSender = {
  async send(cfg, msg) {
    const transport = nodemailer.createTransport({
      host: cfg.host, port: cfg.port, secure: cfg.secure, requireTLS: !cfg.secure,
      ...(cfg.user ? { auth: { user: cfg.user, pass: cfg.password ?? "" } } : {}),
      connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 30_000,
    });
    try {
      const info = await transport.sendMail({
        from: cfg.fromName ? { name: cfg.fromName, address: cfg.from } : cfg.from,
        to: msg.to.join(", "), subject: msg.subject, html: msg.html, text: msg.text,
        attachments: msg.attachments?.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType ?? "text/csv; charset=utf-8" })),
      });
      return { messageId: info.messageId };
    } finally {
      transport.close();
    }
  },
};

/** Turns SMTP errors into something a hotel manager can act on. */
export function explainMailError(e: unknown, cfg?: SmtpConfig) {
  const err = e as { code?: string; responseCode?: number; message?: string };
  const m = String(err?.message ?? e);
  const reply = String((err as any)?.response ?? m).replace(/\s+/g, " ").replace(/ https?:\S+/g, "").slice(0, 160);
  const who = cfg ? ` (signed in as "${cfg.user ?? "no username"}"${cfg.password ? `, password ${cfg.password.length} characters` : ", no password saved"})` : "";
  if (err?.code === "EAUTH" || err?.responseCode === 535 || err?.responseCode === 534) {
    // Gmail's reply says which part is wrong.
    if (/5\.7\.9|Application-specific password required/i.test(reply)) return `Gmail wants an app password. The saved password is your normal Gmail password${who}. Make an app password and paste it into Password. Gmail said: ${reply}`;
    if (/5\.7\.8|BadCredentials|not accepted/i.test(reply)) return `Gmail refused the username or app password${who}. Check the username is the Gmail address the app password was made in, then make a NEW app password and paste it (the Password box must not be left blank). Gmail said: ${reply}`;
    if (/5\.7\.14|WebLoginRequired|Please log in/i.test(reply)) return `Gmail blocked this sign-in for safety${who}. Sign in to that Gmail once in a browser, check any security alert, then try again. Gmail said: ${reply}`;
    if (/SmtpClientAuthentication is disabled|5\.7\.139/i.test(reply)) return `Microsoft has SMTP sign-in turned off for this mailbox${who}. Your admin must enable "Authenticated SMTP" for it. Server said: ${reply}`;
    return `The email username or password was refused${who}. Server said: ${reply}`;
  }
  if (err?.code === "ESOCKET" || err?.code === "ECONNECTION" || err?.code === "ETIMEDOUT" || /ECONNREFUSED|ENOTFOUND|timeout/i.test(m))
    return `Couldn't reach the email server (${m}). Check the server name and port.`;
  if (err?.responseCode && err.responseCode >= 500) return `The email server refused the message: ${m}`;
  return m;
}
