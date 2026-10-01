/**
 * One look for every OnePMS email: logo bar, white card, optional big
 * highlight (an amount, a sign-in code), a details table, a button and a
 * footer. Table layout and inline styles only, so it renders the same in
 * Gmail, Outlook and phone mail apps. Every value is escaped here; `html`
 * parts are trusted markup written by OnePMS itself.
 */
export const escHtml = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const strip = (h: string) => h.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

export type EmailParts = {
  /** Grey line shown next to the subject in the inbox. */
  preheader?: string;
  /** Small coloured label above the title, e.g. "Payment confirmed". */
  badge?: { text: string; tone?: "green" | "blue" | "orange" | "red" };
  title: string;
  /** Paragraphs (trusted HTML written by OnePMS; escape any user values first). */
  html?: string[];
  /** Big centred highlight: an amount or a code. */
  hero?: { label: string; value: string; sub?: string; code?: boolean };
  /** Label → value rows (values are escaped). */
  rows?: [string, string][];
  rowsTitle?: string;
  button?: { label: string; url: string };
  /** Small grey text under the card content (trusted HTML). */
  note?: string;
  footer?: string;
};

const TONE = { green: ["#dcfce7", "#15803d"], blue: ["#dbeafe", "#1d4ed8"], orange: ["#ffedd5", "#c2410c"], red: ["#fee2e2", "#b91c1c"] } as const;
const FONT = "Inter,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export function renderEmail(p: EmailParts): { html: string; text: string } {
  const tone = TONE[p.badge?.tone ?? "blue"];
  const hero = p.hero
    ? p.hero.code
      ? `<tr><td style="padding:8px 32px 4px" align="center">
          <div style="font-size:13px;color:#64748b;margin-bottom:10px">${escHtml(p.hero.label)}</div>
          <table role="presentation" cellpadding="0" cellspacing="0"><tr>${[...p.hero.value].map((d) => `<td style="padding:0 4px"><div style="width:44px;height:56px;line-height:56px;border:1px solid #cbd5e1;border-radius:10px;background:#f8fafc;font:700 28px ${FONT};color:#0f172a;text-align:center">${escHtml(d)}</div></td>`).join("")}</tr></table>
          ${p.hero.sub ? `<div style="font-size:13px;color:#64748b;margin-top:12px">${escHtml(p.hero.sub)}</div>` : ""}
        </td></tr>`
      : `<tr><td style="padding:8px 32px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f0f7ff;border:1px solid #dbeafe;border-radius:14px"><tr><td align="center" style="padding:20px 16px">
          <div style="font-size:13px;color:#475569">${escHtml(p.hero.label)}</div>
          <div style="font:700 34px ${FONT};color:#0f172a;margin-top:4px;letter-spacing:-.5px">${escHtml(p.hero.value)}</div>
          ${p.hero.sub ? `<div style="font-size:14px;color:#334155;margin-top:6px">${escHtml(p.hero.sub)}</div>` : ""}
        </td></tr></table></td></tr>`
    : "";
  const rows = p.rows?.length
    ? `<tr><td style="padding:16px 32px 4px">
        ${p.rowsTitle ? `<div style="font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;margin-bottom:6px">${escHtml(p.rowsTitle)}</div>` : ""}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
        ${p.rows.map(([k, v], i) => `<tr><td style="padding:10px 0;${i ? "border-top:1px solid #eef2f7;" : ""}font-size:14px;color:#64748b">${escHtml(k)}</td><td align="right" style="padding:10px 0;${i ? "border-top:1px solid #eef2f7;" : ""}font-size:14px;color:#0f172a;font-weight:600">${escHtml(v)}</td></tr>`).join("")}
        </table></td></tr>`
    : "";
  const button = p.button
    ? `<tr><td style="padding:22px 32px 4px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:10px;background:#2563eb"><a href="${escHtml(p.button.url)}" style="display:inline-block;padding:12px 22px;font:600 15px ${FONT};color:#ffffff;text-decoration:none;border-radius:10px">${escHtml(p.button.label)}</a></td></tr></table></td></tr>`
    : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${escHtml(p.title)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:${FONT};color:#0f172a">
${p.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escHtml(p.preheader)}</div>` : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9"><tr><td align="center" style="padding:28px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
    <tr><td style="padding:0 4px 16px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="width:34px;height:34px;border-radius:9px;background:#2563eb;color:#fff;font:700 13px ${FONT};text-align:center;vertical-align:middle">1P</td>
      <td style="padding-left:10px;font:700 17px ${FONT};color:#0f172a">OnePMS</td></tr></table></td></tr>
    <tr><td style="background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:0 0 28px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="height:4px;background:#2563eb;border-radius:16px 16px 0 0;font-size:0;line-height:0">&nbsp;</td></tr>
        <tr><td style="padding:26px 32px 6px">
          ${p.badge ? `<span style="display:inline-block;padding:4px 10px;border-radius:999px;background:${tone[0]};color:${tone[1]};font:600 12px ${FONT}">${escHtml(p.badge.text)}</span>` : ""}
          <h1 style="margin:${p.badge ? "12px" : "0"} 0 0;font:700 22px/1.3 ${FONT};color:#0f172a">${escHtml(p.title)}</h1>
        </td></tr>
        ${(p.html ?? []).map((h) => `<tr><td style="padding:8px 32px 0;font-size:15px;line-height:1.6;color:#334155">${h}</td></tr>`).join("")}
        ${hero}${rows}${button}
        ${p.note ? `<tr><td style="padding:20px 32px 0;font-size:13px;line-height:1.5;color:#64748b">${p.note}</td></tr>` : ""}
      </table>
    </td></tr>
    <tr><td align="center" style="padding:18px 12px 0;font-size:12px;line-height:1.5;color:#94a3b8">${escHtml(p.footer ?? "OnePMS · Hotel operations")}<br>This is an automatic message.</td></tr>
  </table>
</td></tr></table></body></html>`;
  const text = [
    p.badge?.text ? `[${p.badge.text}]` : "", p.title, "",
    ...(p.html ?? []).map(strip),
    p.hero ? `\n${p.hero.label}: ${p.hero.value}${p.hero.sub ? `\n${p.hero.sub}` : ""}` : "",
    ...(p.rows ?? []).map(([k, v]) => `${k}: ${v}`),
    p.button ? `\n${p.button.label}: ${p.button.url}` : "",
    p.note ? `\n${strip(p.note)}` : "",
    "", p.footer ?? "OnePMS",
  ].filter((x, i, a) => x !== "" || a[i - 1] !== "").join("\n");
  return { html, text };
}
