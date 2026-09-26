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
import { smtpSender, type MailSender } from "./integrations/email.js";
import { createProcessor, type PaymentProcessor } from "./integrations/shift4.js";
import { SecretBox } from "./mfa.js";
import { randomBytes } from "node:crypto";

export interface AppOptions {
  db: Db;
  /** One-time code required to create the first owner account. */
  setupCode: string | null;
  /** Serve the built web app from this folder (production). */
  webDist?: string;
  secureCookies?: boolean;
  /** Card processor; defaults to the Shift4 connector (simulation until certified). */
  processor?: PaymentProcessor;
  /** 32-byte key that encrypts two-factor secrets. Tests get a random one. */
  secretKey?: Buffer;
  /** Where original import files are kept (never in git). */
  dataDir?: string;
  /** Outgoing email; defaults to real SMTP. Tests pass a fake. */
  mail?: MailSender;
}

export async function buildApp(opts: AppOptions) {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, trustProxy: true });
  await app.register(cookie);

  app.addHook("onRequest", async (req) => {
    if (req.url.startsWith("/api/")) req.auth = await loadAuth(opts.db, req);
  });

  // Hotel requires two-factor: until it's set up, only sign-in and setup screens work.
  const MFA_SETUP_ALLOWED = ["/api/me", "/api/auth/", "/api/setup/status", "/api/health"];
  app.addHook("preHandler", async (req) => {
    if (req.auth?.mfaSetupRequired && req.url.startsWith("/api/") && !MFA_SETUP_ALLOWED.some((p) => req.url.startsWith(p))) {
      throw new HttpError(403, "Set up two-factor sign-in first (required by the hotel).");
    }
  });

  // Block cross-site form posts: all API writes must be JSON.
  app.addHook("preHandler", async (req) => {
    if (req.method !== "GET" && req.url.startsWith("/api/") && req.body !== undefined) {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        throw new HttpError(415, "Expected JSON");
      }
    }
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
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
    return reply.status(500).send({ error: "Something went wrong. It has been logged." });
  });

  const ctx: Ctx = {
    db: opts.db, setupCode: opts.setupCode, secureCookies: !!opts.secureCookies, processor: opts.processor ?? createProcessor(),
    secrets: new SecretBox(opts.secretKey ?? randomBytes(32)),
    dataDir: opts.dataDir ?? null,
    mail: opts.mail ?? smtpSender,
  };
  await app.register(authRoutes(ctx), { prefix: "/api" });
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

  app.get("/api/health", async () => ({ ok: true }));

  if (opts.webDist && existsSync(opts.webDist)) {
    await app.register(fastifyStatic, { root: opts.webDist });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith("/api/") ? reply.status(404).send({ error: "Not found" }) : reply.sendFile("index.html"),
    );
  }

  return app;
}

export type Ctx = { db: Db; setupCode: string | null; secureCookies: boolean; processor: PaymentProcessor; secrets: SecretBox; dataDir: string | null; mail: MailSender };
