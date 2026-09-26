/**
 * Outgoing email over SMTP (Gmail, Outlook/Microsoft 365, or any mail
 * provider). Tests pass their own MailSender, so nothing real is sent.
 */
import nodemailer from "nodemailer";

export type SmtpConfig = { host: string; port: number; secure: boolean; user: string | null; password: string | null; from: string; fromName: string | null };
export type MailMessage = { to: string[]; subject: string; html: string; text: string; attachments?: { filename: string; content: string }[] };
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
        attachments: msg.attachments?.map((a) => ({ filename: a.filename, content: a.content, contentType: "text/csv; charset=utf-8" })),
      });
      return { messageId: info.messageId };
    } finally {
      transport.close();
    }
  },
};

/** Turns SMTP errors into something a hotel manager can act on. */
export function explainMailError(e: unknown) {
  const err = e as { code?: string; responseCode?: number; message?: string };
  const m = String(err?.message ?? e);
  if (err?.code === "EAUTH" || err?.responseCode === 535) return "The email username or password was refused. The username must be the full email address, and for Gmail or Outlook the password must be an app password (not your normal password).";
  if (err?.code === "ESOCKET" || err?.code === "ECONNECTION" || err?.code === "ETIMEDOUT" || /ECONNREFUSED|ENOTFOUND|timeout/i.test(m))
    return `Couldn't reach the email server (${m}). Check the server name and port.`;
  if (err?.responseCode && err.responseCode >= 500) return `The email server refused the message: ${m}`;
  return m;
}
