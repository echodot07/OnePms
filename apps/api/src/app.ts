import Fastify from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { ZodError } from "zod";
import type { Db } from "@onepms/db";
import { HttpError, loadAuth } from "./auth.js";
import { authRoutes } from "./routes/auth.js";
import { settingsRoutes } from "./routes/settings.js";
import { roomRoutes } from "./routes/rooms.js";
import { staffRoutes } from "./routes/staff.js";
import { reservationRoutes } from "./routes/reservations.js";
import { guestRoutes } from "./routes/guests.js";
import { nightAuditRoutes } from "./routes/nightAudit.js";
import { rateRoutes } from "./routes/rates.js";
import { folioRoutes } from "./routes/folios.js";
import { operationsRoutes } from "./routes/operations.js";
import { reportRoutes } from "./routes/reports.js";
import { calendarRoutes } from "./routes/calendar.js";
import { notificationRoutes } from "./routes/notifications.js";
import { importRoutes } from "./routes/imports.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { reservationSearchRoutes } from "./routes/reservationSearch.js";
import { emailRoutes } from "./routes/email.js";
import { deviceRoutes } from "./routes/devices.js";
import { captureRoutes } from "./routes/capture.js";
import { stayGuestRoutes } from "./routes/stayGuests.js";
import { documentRoutes } from "./routes/documents.js";
import { settlementRoutes } from "./routes/settlement.js";
import { adminRoutes } from "./routes/admin.js";
import { shrRoutes } from "./routes/shr.js";
import { smtpSender, type MailSender } from "./integrations/email.js";
import type { PaymentProcessor } from "./integrations/shift4.js";
import { Shift4Processor } from "./integrations/shift4/processor.js";
import type { Transport } from "./integrations/shift4/client.js";
import { shift4Routes } from "./routes/shift4.js";
import { shift4SandboxRoutes } from "./routes/shift4Sandbox.js";
import { platformRoutes } from "./routes/platform.js";
import { billingRoutes } from "./routes/billing.js";
import { supportRoutes } from "./routes/support.js";
import { publicSiteRoutes, SITE_PATHS, siteSettings } from "./routes/publicSite.js";
import { monitoringRoutes } from "./routes/monitoring.js";
import { captchaSiteKey, turnstileVerify, TURNSTILE_HOST, type CaptchaVerify } from "./captcha.js";
import { recordServerError } from "./errorLog.js";
import { groupRoutes } from "./routes/groups.js";
import { websiteRoutes } from "./routes/website.js";
import { revenueRoutes } from "./routes/revenue.js";
import { otaDirectRoutes } from "./routes/otaDirect.js";
import { channelManagerRoutes } from "./routes/channelManager.js";
import { platformMailerFromEnv, type PlatformMailer } from "./loginCode.js";
import { SecretBox } from "./mfa.js";
import { randomBytes } from "node:crypto";

export interface AppOptions {
  db: Db;
  /** One-time code required to create the first owner account. */
  setupCode: string | null;
  /** Serve the built web app from this folder (production). */
  webDist?: string;
  secureCookies?: boolean;
  /** Card processor; defaults to the Shift4 connector (MOCK until certified). */
  processor?: PaymentProcessor;
  /** Tests only: stands in for HTTPS to Shift4's certification/production hosts (the host allowlist still applies). */
  shift4Transport?: Transport;
  /** Tests only: stands in for HTTPS to the Shift4 Developer Sandbox (api.shift4.com). */
  shift4SandboxTransport?: Transport;
  /** Bot check (Cloudflare Turnstile). Default: on when TURNSTILE_SITE_KEY + TURNSTILE_SECRET_KEY are set. Tests pass their own. */
  captcha?: { enabled: boolean; verify: CaptchaVerify };
  /** Nearby hotel prices (SerpApi); tests pass a fake. */
  marketFetch?: import("./domain/market.js").MarketFetch;
  /** 32-byte key that encrypts two-factor secrets. Tests get a random one. */
  secretKey?: Buffer;
  /** Where original import files are kept (never in git). */
  dataDir?: string;
  /** Outgoing email; defaults to real SMTP. Tests pass a fake. */
  mail?: MailSender;
  /** Email sign-in code at every login. Default on; only tests switch it off. */
  emailLoginCode?: boolean;
  /** OnePMS's own sender for sign-in codes; defaults to RESEND_API_KEY (or ONEPMS_SMTP_*) from the environment. */
  platformMailer?: PlatformMailer | null;
  /** Print sign-in codes in the server log when no platform mail server is set (development only). */
  devPrintCodes?: boolean;
  /** Serve HTTPS with this key and certificate (start:lan, for phones). */
  https?: { key: string; cert: string };
}

export async function buildApp(opts: AppOptions) {
  const captcha = opts.captcha ?? { enabled: !!captchaSiteKey(), verify: turnstileVerify };
  const base = { logger: { level: process.env.LOG_LEVEL ?? "info" }, trustProxy: true };
  // HTTPS copy for phones on the hotel Wi-Fi (camera needs HTTPS); same routes and database.
  const plain = () => Fastify(base);
  const app = (opts.https ? Fastify({ ...base, https: opts.https }) : plain()) as unknown as ReturnType<typeof plain>;
  await app.register(cookie);
  // Every route, so a test can prove none of them works without signing in unless it is meant to be public.
  const routes: { method: string; url: string }[] = [];
  routeLists.set(app, routes);
  app.addHook("onRoute", (r) => { for (const m of [r.method].flat()) if (m !== "HEAD") routes.push({ method: m, url: r.url }); });

  // Defense in depth behind Cloudflare. HSTS is deliberately set at the edge
  // only after the staging hostname and certificate have been validated.
  app.addHook("onSend", async (req, reply, payload) => {
    // The public booking page (/h/…) also loads Shift4.js, which draws the card fields in Shift4's own frames.
    const shift4 = req.url.startsWith("/h/") ? " https://js.dev.shift4.com" : "";
    const shift4Api = req.url.startsWith("/h/") ? " https://api.shift4.com https://js.dev.shift4.com" : "";
    // Cloudflare Turnstile (bot check) draws itself from challenges.cloudflare.com when it's switched on.
    const bot = captcha.enabled ? ` ${TURNSTILE_HOST}` : "";
    reply.header("content-security-policy", `default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'${shift4}${bot}; frame-src 'self'${shift4}${bot}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'${shift4Api}; font-src 'self'; worker-src 'self'; manifest-src 'self'`);
    // HTTPS only from now on (production, behind Cloudflare's certificate). Not on the hotel-Wi-Fi copy, which uses its own certificate.
    if (opts.secureCookies) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("permissions-policy", "camera=(self), microphone=(), geolocation=(), payment=(), usb=()");
    reply.header("x-frame-options", "DENY");
    reply.header("cross-origin-resource-policy", "same-origin");
    reply.header("cache-control", reply.getHeader("cache-control") ?? "no-store");
    return payload;
  });

  app.addHook("onRequest", async (req) => {
    if (req.url.startsWith("/api/")) req.auth = await loadAuth(opts.db, req);
  });

  // Hotel requires two-factor: until it's set up, only sign-in and setup screens work.
  const MFA_SETUP_ALLOWED = ["/api/me", "/api/auth/", "/api/setup/status", "/api/health"];
  app.addHook("preHandler", async (req) => {
    // After a Super Admin password reset: nothing but choosing a new password.
    if (req.auth?.user.mustChangePassword && req.url.startsWith("/api/") && !MFA_SETUP_ALLOWED.some((p) => req.url.startsWith(p))) {
      throw new HttpError(403, "Choose a new password first.");
    }
    if (req.auth?.mfaSetupRequired && req.url.startsWith("/api/") && !MFA_SETUP_ALLOWED.some((p) => req.url.startsWith(p))) {
      throw new HttpError(403, "Set up two-factor sign-in first (required by the hotel).");
    }
  });

  // Block cross-site form posts: all API writes must be JSON. The SHR SOAP
  // endpoints take XML (authenticated with WS-Security, not a session cookie).
  const XML_ROUTES = ["/api/integrations/shr/htng", "/api/mock/shr/receive"];
  app.addHook("preHandler", async (req) => {
    if (XML_ROUTES.some((p) => req.url === p || req.url.startsWith(p + "?"))) return;
    if (req.method !== "GET" && req.url.startsWith("/api/") && req.body !== undefined) {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        throw new HttpError(415, "Expected JSON");
      }
    }
  });

  app.setErrorHandler(async (err: any, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ ...(err.details ?? {}), error: err.message });
    if (err instanceof ZodError) {
      const i = err.issues[0];
      return reply.status(400).send({ error: `${i?.path.join(".") || "input"}: ${i?.message}` });
    }
    const pg = err?.cause?.code ?? err?.code;
    if (pg === "23505") return reply.status(409).send({ error: "That already exists (duplicate)." });
    if (pg === "23503") return reply.status(409).send({ error: "It's still in use by other records." });
    if (pg === "23514" || pg === "23P01") return reply.status(409).send({ error: "Not allowed by a safety rule." });
    if (err?.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
    req.log.error(err);
    await recordServerError(opts.db, ctx.platformMailer, req.log, err, req);
    return reply.status(500).send({ error: "Something went wrong. It has been logged." });
  });

  const secrets = new SecretBox(opts.secretKey ?? randomBytes(32));
  const ctx: Ctx = {
    db: opts.db, setupCode: opts.setupCode, secureCookies: !!opts.secureCookies, processor: opts.processor ?? new Shift4Processor(opts.db, secrets, opts.shift4Transport),
    secrets,
    dataDir: opts.dataDir ?? null,
    mail: opts.mail ?? smtpSender,
    emailLoginCode: opts.emailLoginCode ?? true,
    platformMailer: opts.platformMailer !== undefined ? opts.platformMailer : platformMailerFromEnv(opts.mail ?? smtpSender),
    devPrintCodes: !!opts.devPrintCodes,
    captcha,
  };
  contexts.set(app, ctx);
  await app.register(authRoutes(ctx), { prefix: "/api" });
  await app.register(platformRoutes(ctx), { prefix: "/api" });
  await app.register(billingRoutes(ctx), { prefix: "/api" });
  await app.register(supportRoutes(ctx), { prefix: "/api" });
  await app.register(publicSiteRoutes(ctx), { prefix: "/api" });
  await app.register(groupRoutes(ctx), { prefix: "/api" });
  await app.register(websiteRoutes(ctx, opts.shift4SandboxTransport), { prefix: "/api" });
  await app.register(revenueRoutes(ctx, opts.marketFetch), { prefix: "/api" });
  await app.register(otaDirectRoutes(ctx), { prefix: "/api" });
  await app.register(settingsRoutes(ctx), { prefix: "/api" });
  await app.register(roomRoutes(ctx), { prefix: "/api" });
  await app.register(staffRoutes(ctx), { prefix: "/api" });
  await app.register(reservationRoutes(ctx), { prefix: "/api" });
  await app.register(guestRoutes(ctx), { prefix: "/api" });
  await app.register(nightAuditRoutes(ctx), { prefix: "/api" });
  await app.register(rateRoutes(ctx), { prefix: "/api" });
  await app.register(folioRoutes(ctx), { prefix: "/api" });
  await app.register(operationsRoutes(ctx), { prefix: "/api" });
  await app.register(reportRoutes(ctx), { prefix: "/api" });
  await app.register(calendarRoutes(ctx), { prefix: "/api" });
  await app.register(notificationRoutes(ctx), { prefix: "/api" });
  await app.register(importRoutes(ctx), { prefix: "/api" });
  await app.register(dashboardRoutes(ctx), { prefix: "/api" });
  await app.register(reservationSearchRoutes(ctx), { prefix: "/api" });
  await app.register(emailRoutes(ctx), { prefix: "/api" });
  await app.register(deviceRoutes(ctx), { prefix: "/api" });
  await app.register(captureRoutes(ctx), { prefix: "/api" });
  await app.register(stayGuestRoutes(ctx), { prefix: "/api" });
  await app.register(shift4Routes(ctx, opts.shift4Transport), { prefix: "/api" });
  await app.register(shift4SandboxRoutes(ctx, opts.shift4SandboxTransport), { prefix: "/api" });
  await app.register(documentRoutes(ctx), { prefix: "/api" });
  await app.register(settlementRoutes(ctx), { prefix: "/api" });
  await app.register(adminRoutes(ctx), { prefix: "/api" });
  await app.register(shrRoutes(ctx), { prefix: "/api" });
  await app.register(channelManagerRoutes(ctx), { prefix: "/api" });

  app.get("/api/health", async () => ({ ok: true }));
  await app.register(monitoringRoutes(ctx), { prefix: "/api" });

  // Addresses the app is also opened from (public URL, a tunnel that forwards as "localhost"): ONEPMS_PUBLIC_URL, ONEPMS_ALLOWED_ORIGINS (comma-separated).
  const trustedHosts = new Set([process.env.ONEPMS_PUBLIC_URL, ...(process.env.ONEPMS_ALLOWED_ORIGINS ?? "").split(",")]
    .map((u) => { try { return u?.trim() ? new URL(u.trim()).host.toLowerCase() : ""; } catch { return ""; } }).filter(Boolean));

  /** How security researchers report a problem (RFC 9116). */
  app.get("/.well-known/security.txt", async (req, reply) => {
    const site = await siteSettings(opts.db);
    // Only build URLs from our configured public URL or a Host we actually trust —
    // never reflect an arbitrary Host header into this publicly cached file.
    const reqHost = [req.headers["x-forwarded-host"], req.headers.host].flatMap((h) => String(h ?? "").split(","))
      .map((h) => h.trim().toLowerCase()).find((h) => trustedHosts.has(h));
    const base = (process.env.ONEPMS_PUBLIC_URL ?? "").replace(/\/+$/, "") || (reqHost ? `${req.protocol}://${reqHost}` : "");
    const expires = new Date(Date.now() + 365 * 86_400_000).toISOString();
    reply.type("text/plain; charset=utf-8").header("cache-control", "public, max-age=86400");
    return [
      ...(site.contactEmail ? [`Contact: mailto:${site.contactEmail}`] : []),
      ...(base ? [`Contact: ${base}/contact`, `Policy: ${base}/security`, `Canonical: ${base}/.well-known/security.txt`] : []),
      `Expires: ${expires}`, "Preferred-Languages: en", "",
    ].join("\n");
  });

  // Authenticated browser writes are same-origin only. Machine integrations
  // have no session cookie and use their own webhook/WS-Security controls.
  app.addHook("preHandler", async (req) => {
    if (!req.auth || ["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
    const origin = req.headers.origin;
    if (!origin) return;
    let originHost = "";
    try { originHost = new URL(origin).host.toLowerCase(); } catch { throw new HttpError(403, "Origin is not allowed"); }
    const hosts = [req.headers["x-forwarded-host"], req.headers.host].flatMap((h) => String(h ?? "").split(",")).map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (hosts.includes(originHost) || trustedHosts.has(originHost)) return;
    req.log.warn({ origin, hosts }, "write refused: page address doesn't match this server (add it to ONEPMS_ALLOWED_ORIGINS if it's yours)");
    throw new HttpError(403, "Origin is not allowed");
  });

  if (opts.webDist && existsSync(opts.webDist)) {
    // index: false so "/" is decided below, not by the static file server.
    await app.register(fastifyStatic, { root: opts.webDist, index: false });
    const page = (url: string) => url.split("?")[0]!.replace(/\/+$/, "") || "/";
    // The public domain always opens on the product website. Staff enter the
    // application through /login (also the installed app's start URL).
    app.get("/", (_req, reply) => reply.sendFile("site.html"));
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith("/api/") ? reply.status(404).send({ error: "Not found" })
        : req.url.startsWith("/h/") ? reply.sendFile("book.html")
          : SITE_PATHS.includes(page(req.url)) ? reply.sendFile("site.html")
            : reply.sendFile("index.html"),
    );
  }

  return app;
}

const routeLists = new WeakMap<object, { method: string; url: string }[]>();
/** All routes the app registered (tests). */
export const appRoutes = (app: object) => routeLists.get(app) ?? [];

/** The app's own context (database, mail sender, card processor, secrets), so background jobs use exactly the same services. */
const contexts = new WeakMap<object, Ctx>();
export function appContext(app: object): Ctx {
  const c = contexts.get(app);
  if (!c) throw new Error("not a OnePMS app");
  return c;
}

export type Ctx = {
  db: Db; setupCode: string | null; secureCookies: boolean; processor: PaymentProcessor; secrets: SecretBox; dataDir: string | null; mail: MailSender;
  /** Mandatory email sign-in code (always on in the real server; tests may switch it off). */
  emailLoginCode: boolean;
  /** OnePMS's own sender for sign-in codes (Resend, or SMTP). */
  platformMailer: PlatformMailer | null;
  /** No platform mail server on a development computer: print sign-in codes in the server window instead. */
  devPrintCodes: boolean;
  /** Bot check on sign-in, sign-up, forgot password and website forms (off when not set up). */
  captcha: { enabled: boolean; verify: CaptchaVerify };
};
