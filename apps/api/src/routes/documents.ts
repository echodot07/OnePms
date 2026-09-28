/**
 * Document templates (with version history), previews, signing, signed
 * documents, folio and receipt printing, and the confirmation email.
 */
import { createHash } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq, max } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import { TEMPLATE_KINDS, type Db, type DocContent } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { canonicalJson, writeAudit } from "../audit.js";
import { MERGE_FIELDS, checkContent, fill, paymentData, renderDocumentHtml, reservationData, sampleData, type DocData, type DocSnapshot } from "../domain/documents.js";
import { readSecureFile, storeSecureFile } from "../domain/idScan.js";
import { renderDocumentPdf } from "../pdf.js";
import { emailSettingsOf, smtpConfig } from "../domain/reportMail.js";
import { explainMailError } from "../integrations/email.js";
import { logDevice, stationDevice } from "./devices.js";
import { getOrCreateFolio } from "../domain/folio.js";

const Id = z.object({ id: z.uuid() });
const Block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), text: z.string().max(200) }),
  z.object({ type: z.literal("text"), text: z.string().max(4000) }),
  z.object({ type: z.literal("fields"), title: z.string().max(80).optional(), fields: z.array(z.string()).max(40) }),
  z.object({ type: z.literal("checkbox"), id: z.string().regex(/^[a-z0-9_]{1,40}$/, "use lowercase letters, numbers and _"), label: z.string().min(1).max(600), required: z.boolean() }),
  z.object({ type: z.literal("signature"), label: z.string().max(80) }),
  z.object({ type: z.literal("employee"), label: z.string().max(80) }),
  z.object({ type: z.literal("charges"), taxesSeparate: z.boolean() }),
  z.object({ type: z.literal("totals") }),
  z.object({ type: z.literal("payment") }),
]);
const Content = z.object({
  title: z.string().trim().min(1).max(120),
  subject: z.string().max(200).optional(),
  showLogo: z.boolean(),
  showHotelContact: z.boolean(),
  footer: z.string().max(1000),
  blocks: z.array(Block).max(80),
});
const SIGNABLE = ["registration_card", "guest_agreement"];

export async function templateWithVersion(db: Db, propertyId: string, templateId: string, version?: number) {
  const [t] = await db.select().from(s.documentTemplates).where(and(eq(s.documentTemplates.id, templateId), eq(s.documentTemplates.propertyId, propertyId)));
  if (!t) throw new HttpError(404, "Template not found");
  const [v] = await db.select().from(s.documentTemplateVersions).where(and(eq(s.documentTemplateVersions.templateId, t.id), eq(s.documentTemplateVersions.version, version ?? t.currentVersion)));
  if (!v) throw new HttpError(404, "Template version not found");
  return { t, v, content: v.content as DocContent };
}

export async function defaultTemplate(db: Db, propertyId: string, kind: string) {
  const [t] = await db.select().from(s.documentTemplates).where(and(eq(s.documentTemplates.propertyId, propertyId), eq(s.documentTemplates.kind, kind), eq(s.documentTemplates.isActive, true))).orderBy(asc(s.documentTemplates.createdAt)).limit(1);
  if (!t) throw new HttpError(404, `No active ${TEMPLATE_KINDS[kind] ?? kind} template`);
  return templateWithVersion(db, propertyId, t.id);
}

const snapshotOf = (content: DocContent, data: DocData, version: number, extra: Partial<DocSnapshot> = {}): DocSnapshot => ({
  ...data, content, title: content.title, answers: {}, signerName: null, employee: data.values["employee.name"] || null, signedAt: null, testMode: false, templateVersion: version, ...extra,
});

export async function sendDocument(reply: FastifyReply, snap: DocSnapshot, format: string, fileName: string, signatureDataUrl: string | null = null) {
  if (format === "pdf") {
    const pdf = await renderDocumentPdf(snap, signatureDataUrl);
    return reply.type("application/pdf").header("content-disposition", `attachment; filename="${fileName}.pdf"`).send(pdf);
  }
  return reply.type("text/html; charset=utf-8").send(renderDocumentHtml(snap, { signatureDataUrl }));
}

/** Freezes the document with today's data and the guest's signature. */
export async function signDocument(ctx: Ctx, x: {
  propertyId: string; templateId: string; reservationId: string; signerName: string; answers: Record<string, boolean>; signatureDataUrl: string;
  method: "screen" | "pad" | "phone"; deviceId?: string | null; stationId?: string | null; collectedBy: string; employeeName: string | null; testMode: boolean; ip?: string;
}) {
  const { db } = ctx;
  const { t, v, content } = await templateWithVersion(db, x.propertyId, x.templateId);
  if (!SIGNABLE.includes(t.kind)) throw new HttpError(400, "Only registration cards and guest agreements are signed");
  const missing = content.blocks.filter((b) => b.type === "checkbox" && b.required && !x.answers[b.id]);
  if (missing.length) throw new HttpError(400, `Please check: ${missing.map((b: any) => b.label).join("; ")}`);
  const data = await reservationData(db, x.propertyId, x.reservationId, x.employeeName);
  const signedAt = new Date();
  const answers = Object.fromEntries(content.blocks.filter((b) => b.type === "checkbox").map((b: any) => [b.id, !!x.answers[b.id]]));
  const snap = snapshotOf(content, data, v.version, { answers, signerName: x.signerName, signedAt: signedAt.toISOString(), testMode: x.testMode });
  return db.transaction(async (tx) => {
    const sigId = await storeSecureFile(tx, ctx.secrets, { propertyId: x.propertyId, purpose: "signature", dataUrl: x.signatureDataUrl, createdBy: x.collectedBy });
    const [sig] = await tx.select({ sha: s.secureFiles.sha256 }).from(s.secureFiles).where(eq(s.secureFiles.id, sigId));
    const [res] = await tx.select({ guestId: s.reservations.primaryGuestId }).from(s.reservations).where(eq(s.reservations.id, x.reservationId));
    // Attach to the guest folio (created now if the stay has none yet).
    const folio = await getOrCreateFolio(tx, x.propertyId, x.reservationId);
    const sha256 = createHash("sha256").update(canonicalJson(snap)).update(sig!.sha).digest("hex");
    const [doc] = await tx.insert(s.signedDocuments).values({
      propertyId: x.propertyId, templateId: t.id, templateVersionId: v.id, templateVersion: v.version, kind: t.kind, title: fill(content.title, data.values),
      reservationId: x.reservationId, guestId: res?.guestId ?? null, folioId: folio?.id ?? null, snapshot: snap, signerName: x.signerName,
      signatureFileId: sigId, sha256, method: x.method, deviceId: x.deviceId ?? null, testMode: x.testMode, signedAt, collectedBy: x.collectedBy,
    }).returning();
    if (x.deviceId) await logDevice(tx, { propertyId: x.propertyId, deviceId: x.deviceId, stationId: x.stationId, event: "signature", message: `${t.name} signed by ${x.signerName}`, details: { reservationId: x.reservationId, documentId: doc!.id }, userId: x.collectedBy });
    await writeAudit(tx, { propertyId: x.propertyId, actorUserId: x.collectedBy, action: "document.signed", subjectType: "reservation", subjectId: x.reservationId, after: { documentId: doc!.id, template: t.name, version: v.version, signer: x.signerName, method: x.method, testMode: x.testMode }, ...(x.ip ? { ipAddress: x.ip } : {}) });
    return doc!;
  });
}

const SignBody = z.object({
  templateId: z.uuid(),
  signerName: z.string().trim().min(2).max(120),
  answers: z.record(z.string(), z.boolean()).default({}),
  signatureDataUrl: z.string().startsWith("data:image/png;base64,").max(700_000),
  method: z.enum(["screen", "pad"]),
  stationId: z.uuid().nullable().optional(),
});

export const documentRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, subjectType: string, subjectId: string, after: unknown, before?: unknown) =>
    ({ propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType, subjectId, before, after, ipAddress: req.ip });

  // ---------------------------------------------------------------- Templates
  app.get("/document-templates", async (req) => {
    const auth = requireAuth(req);
    const rows = await db.select().from(s.documentTemplates).where(eq(s.documentTemplates.propertyId, auth.propertyId)).orderBy(asc(s.documentTemplates.kind), asc(s.documentTemplates.name));
    return { kinds: TEMPLATE_KINDS, fields: MERGE_FIELDS, templates: rows };
  });

  app.get("/document-templates/:id", { preHandler: can("document.templates") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { t, content } = await templateWithVersion(db, auth.propertyId, id);
    const versions = await db.select({ version: s.documentTemplateVersions.version, note: s.documentTemplateVersions.note, createdAt: s.documentTemplateVersions.createdAt, by: s.users.displayName })
      .from(s.documentTemplateVersions).leftJoin(s.users, eq(s.users.id, s.documentTemplateVersions.createdBy))
      .where(eq(s.documentTemplateVersions.templateId, id)).orderBy(desc(s.documentTemplateVersions.version));
    const [signed] = await db.select({ n: max(s.signedDocuments.signedAt) }).from(s.signedDocuments).where(eq(s.signedDocuments.templateId, id));
    return { ...t, content, versions, lastSignedAt: signed?.n ?? null };
  });

  app.get("/document-templates/:id/versions/:version", { preHandler: can("document.templates") }, async (req) => {
    const auth = requireAuth(req);
    const p = z.object({ id: z.uuid(), version: z.coerce.number().int().min(1) }).parse(req.params);
    return (await templateWithVersion(db, auth.propertyId, p.id, p.version)).content;
  });

  app.post("/document-templates", { preHandler: can("document.templates") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({ kind: z.enum(Object.keys(TEMPLATE_KINDS) as [string, ...string[]]), name: z.string().trim().min(1).max(80), content: Content, copyFrom: z.uuid().optional() }).parse(req.body);
    try { checkContent(b.content as DocContent); } catch (e: any) { throw new HttpError(400, e.message); }
    return db.transaction(async (tx) => {
      const [t] = await tx.insert(s.documentTemplates).values({ propertyId: auth.propertyId, kind: b.kind, name: b.name }).returning();
      await tx.insert(s.documentTemplateVersions).values({ templateId: t!.id, version: 1, content: b.content, note: "Created", createdBy: auth.user.id });
      await writeAudit(tx, audit(auth, req, "document_template.created", "document_template", t!.id, { name: b.name, kind: b.kind }));
      return t;
    });
  });

  /** Saving makes a new version. Signed documents keep the version they were signed with. */
  app.put("/document-templates/:id", { preHandler: can("document.templates") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ name: z.string().trim().min(1).max(80).optional(), isActive: z.boolean().optional(), content: Content.optional(), note: z.string().trim().max(200).optional() }).parse(req.body);
    if (b.content) { try { checkContent(b.content as DocContent); } catch (e: any) { throw new HttpError(400, e.message); } }
    return db.transaction(async (tx) => {
      const { t, content } = await templateWithVersion(tx, auth.propertyId, id);
      let version = t.currentVersion;
      if (b.content && canonicalJson(b.content) !== canonicalJson(content)) {
        const [m] = await tx.select({ n: max(s.documentTemplateVersions.version) }).from(s.documentTemplateVersions).where(eq(s.documentTemplateVersions.templateId, id));
        version = (m?.n ?? 0) + 1;
        await tx.insert(s.documentTemplateVersions).values({ templateId: id, version, content: b.content, note: b.note || null, createdBy: auth.user.id });
      }
      const [row] = await tx.update(s.documentTemplates).set({ ...(b.name ? { name: b.name } : {}), ...(b.isActive !== undefined ? { isActive: b.isActive } : {}), currentVersion: version, updatedAt: new Date() }).where(eq(s.documentTemplates.id, id)).returning();
      await writeAudit(tx, audit(auth, req, "document_template.saved", "document_template", id, { name: row!.name, version, isActive: row!.isActive, note: b.note ?? null }, { name: t.name, version: t.currentVersion, isActive: t.isActive }));
      return row;
    });
  });

  /** Make an older version current again (as a new version, so history is kept). */
  app.post("/document-templates/:id/restore/:version", { preHandler: can("document.templates") }, async (req) => {
    const auth = requireAuth(req);
    const p = z.object({ id: z.uuid(), version: z.coerce.number().int().min(1) }).parse(req.params);
    return db.transaction(async (tx) => {
      const { content } = await templateWithVersion(tx, auth.propertyId, p.id, p.version);
      const [m] = await tx.select({ n: max(s.documentTemplateVersions.version) }).from(s.documentTemplateVersions).where(eq(s.documentTemplateVersions.templateId, p.id));
      const version = (m?.n ?? 0) + 1;
      await tx.insert(s.documentTemplateVersions).values({ templateId: p.id, version, content, note: `Restored version ${p.version}`, createdBy: auth.user.id });
      await tx.update(s.documentTemplates).set({ currentVersion: version, updatedAt: new Date() }).where(eq(s.documentTemplates.id, p.id));
      await writeAudit(tx, audit(auth, req, "document_template.restored", "document_template", p.id, { restored: p.version, version }));
      return { version };
    });
  });

  /** Preview a template (or unsaved content) with sample data or a real reservation. */
  app.post("/document-templates/preview", async (req, reply) => {
    const auth = requireAuth(req);
    const b = z.object({ content: Content, reservationId: z.uuid().nullable().optional(), paymentId: z.uuid().nullable().optional(), format: z.enum(["html", "pdf"]).default("html") }).parse(req.body);
    const data = b.paymentId ? await paymentData(db, auth.propertyId, b.paymentId, auth.user.displayName)
      : b.reservationId ? await reservationData(db, auth.propertyId, b.reservationId, auth.user.displayName) : await sampleData(db, auth.propertyId);
    return sendDocument(reply, snapshotOf(b.content as DocContent, data, 0, { testMode: !b.reservationId && !b.paymentId }), b.format, "preview");
  });

  // ---------------------------------------------------------------- Hotel details for documents (logo, phone, email, web)
  app.put("/property/branding", { preHandler: can("document.templates") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      phone: z.string().trim().max(40), email: z.string().trim().max(120), website: z.string().trim().max(120),
      logoDataUrl: z.string().regex(/^data:image\/(png|jpeg);base64,/, "PNG or JPEG only").max(400_000).nullable(),
    }).parse(req.body);
    return db.transaction(async (tx) => {
      const [p] = await tx.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
      // No new logo sent = keep the current one.
      const old = ((p!.settings as any)?.branding ?? {}) as { logoDataUrl?: string };
      const logo = b.logoDataUrl ?? old.logoDataUrl;
      const settings = { ...((p!.settings as object) ?? {}), branding: { phone: b.phone, email: b.email, website: b.website, ...(logo ? { logoDataUrl: logo } : {}) } };
      await tx.update(s.properties).set({ settings, updatedAt: new Date() }).where(eq(s.properties.id, auth.propertyId));
      await writeAudit(tx, audit(auth, req, "property.branding_changed", "property", auth.propertyId, { phone: b.phone, email: b.email, website: b.website, logoChanged: !!b.logoDataUrl }));
      return { ok: true };
    });
  });

  app.get("/property/branding", async (req) => {
    const auth = requireAuth(req);
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return ((p!.settings as any)?.branding ?? {});
  });

  // ---------------------------------------------------------------- Signing
  /** What the guest will sign: the filled-in document and its checkboxes (front desk). */
  app.get("/reservations/:id/documents/prepare", { preHandler: can("document.sign") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const q = z.object({ templateId: z.uuid().optional() }).parse(req.query);
    const signable = await db.select().from(s.documentTemplates).where(and(eq(s.documentTemplates.propertyId, auth.propertyId), eq(s.documentTemplates.isActive, true)))
      .then((rows) => rows.filter((r) => SIGNABLE.includes(r.kind)));
    const pick = signable.find((x) => x.id === q.templateId) ?? signable.find((x) => x.kind === "registration_card") ?? signable[0];
    if (!pick) throw new HttpError(404, "No registration card or guest agreement template is active.");
    const { v, content } = await templateWithVersion(db, auth.propertyId, pick.id);
    let data;
    try { data = await reservationData(db, auth.propertyId, id, auth.user.displayName); } catch { throw new HttpError(404, "Reservation not found"); }
    const snap = snapshotOf(content, data, v.version);
    return {
      templates: signable.map((x) => ({ id: x.id, name: x.name, kind: x.kind })), templateId: pick.id, version: v.version,
      html: renderDocumentHtml(snap), signerName: data.values["guest.name"],
      checkboxes: content.blocks.filter((b) => b.type === "checkbox").map((b: any) => ({ id: b.id, label: fill(b.label, data.values), required: b.required })),
    };
  });

  app.post("/reservations/:id/documents/sign", { preHandler: can("document.sign") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = SignBody.parse(req.body);
    const pad = b.method === "pad" ? await stationDevice(db, auth.propertyId, b.stationId, "signature_pad") : null;
    if (b.method === "pad" && !pad) throw new HttpError(409, "This station has no signature pad. Sign on screen or send a phone link.");
    const [res] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId)));
    if (!res) throw new HttpError(404, "Reservation not found");
    const doc = await signDocument(ctx, {
      propertyId: auth.propertyId, templateId: b.templateId, reservationId: id, signerName: b.signerName, answers: b.answers, signatureDataUrl: b.signatureDataUrl,
      method: b.method, deviceId: pad?.id ?? null, stationId: b.stationId ?? null, collectedBy: auth.user.id, employeeName: auth.user.displayName,
      testMode: pad?.adapter === "test", ip: req.ip,
    });
    return { id: doc.id, signedAt: doc.signedAt };
  });

  const listDocs = (where: any) => db.select({
    id: s.signedDocuments.id, title: s.signedDocuments.title, kind: s.signedDocuments.kind, templateVersion: s.signedDocuments.templateVersion,
    signerName: s.signedDocuments.signerName, signedAt: s.signedDocuments.signedAt, method: s.signedDocuments.method, testMode: s.signedDocuments.testMode,
    reservationId: s.signedDocuments.reservationId, confirmation: s.reservations.confirmationNumber, by: s.users.displayName,
  }).from(s.signedDocuments).leftJoin(s.users, eq(s.users.id, s.signedDocuments.collectedBy)).leftJoin(s.reservations, eq(s.reservations.id, s.signedDocuments.reservationId))
    .where(where).orderBy(desc(s.signedDocuments.signedAt));

  app.get("/reservations/:id/documents", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    return listDocs(and(eq(s.signedDocuments.propertyId, auth.propertyId), eq(s.signedDocuments.reservationId, id)));
  });

  app.get("/guests/:id/documents", { preHandler: can("guest.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    return listDocs(and(eq(s.signedDocuments.propertyId, auth.propertyId), eq(s.signedDocuments.guestId, id)));
  });

  app.get("/folios/:id/documents", { preHandler: can("folio.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    return listDocs(and(eq(s.signedDocuments.propertyId, auth.propertyId), eq(s.signedDocuments.folioId, id)));
  });

  /** The signed document exactly as signed (html or pdf). */
  app.get("/signed-documents/:id", { preHandler: can("reservation.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { format } = z.object({ format: z.enum(["html", "pdf", "json"]).default("html") }).parse(req.query);
    const [d] = await db.select().from(s.signedDocuments).where(and(eq(s.signedDocuments.id, id), eq(s.signedDocuments.propertyId, auth.propertyId)));
    if (!d) throw new HttpError(404, "Document not found");
    const sig = await readSecureFile(db, ctx.secrets, auth.propertyId, d.signatureFileId);
    const snap = d.snapshot as DocSnapshot;
    const check = createHash("sha256").update(canonicalJson(snap)).update(sig?.sha256 ?? "").digest("hex");
    if (format === "json") return { id: d.id, title: d.title, signerName: d.signerName, signedAt: d.signedAt, templateVersion: d.templateVersion, method: d.method, testMode: d.testMode, sha256: d.sha256, intact: check === d.sha256 };
    return sendDocument(reply, snap, format, `${d.kind}-${d.signerName.replace(/[^\w]+/g, "-")}-${d.signedAt.toISOString().slice(0, 10)}`, sig?.dataUrl ?? null);
  });

  // ---------------------------------------------------------------- Folio and receipt printing
  app.get("/reservations/:id/folio/print", { preHandler: can("folio.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const q = z.object({
      format: z.enum(["html", "pdf"]).default("html"), templateId: z.uuid().optional(),
      /** Lines left off this printout (unticked in Print folio), comma separated. */
      exclude: z.string().max(40_000).optional(),
    }).parse(req.query);
    const exclude = new Set((q.exclude ?? "").split(",").map((x) => x.trim()).filter((x) => /^[0-9a-f-]{36}$/i.test(x)));
    const tpl = q.templateId ? await templateWithVersion(db, auth.propertyId, q.templateId) : await defaultTemplate(db, auth.propertyId, "folio");
    const data = await reservationData(db, auth.propertyId, id, auth.user.displayName, { excludeEntries: exclude });
    return sendDocument(reply, snapshotOf(tpl.content, data, tpl.v.version), q.format, `folio-${data.values["stay.confirmation"]}`);
  });

  /** Print a document template (e.g. an unsigned registration card) for a reservation. */
  app.get("/reservations/:id/documents/print", { preHandler: can("reservation.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const q = z.object({ templateId: z.uuid(), format: z.enum(["html", "pdf"]).default("html") }).parse(req.query);
    const tpl = await templateWithVersion(db, auth.propertyId, q.templateId);
    const data = await reservationData(db, auth.propertyId, id, auth.user.displayName);
    return sendDocument(reply, snapshotOf(tpl.content, data, tpl.v.version), q.format, `${tpl.t.kind}-${data.values["stay.confirmation"]}`);
  });

  app.get("/payments/:id/receipt", { preHandler: can("folio.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { format } = z.object({ format: z.enum(["html", "pdf"]).default("html") }).parse(req.query);
    const tpl = await defaultTemplate(db, auth.propertyId, "receipt");
    let data;
    try { data = await paymentData(db, auth.propertyId, id, auth.user.displayName); } catch { throw new HttpError(404, "Payment not found"); }
    return sendDocument(reply, snapshotOf(tpl.content, data, tpl.v.version, { testMode: !!data.payment?.testMode }), format, `receipt-${id.slice(0, 8)}`);
  });

  // ---------------------------------------------------------------- Confirmation email
  app.post("/reservations/:id/send-confirmation", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ to: z.email().optional() }).parse(req.body ?? {});
    const tpl = await defaultTemplate(db, auth.propertyId, "confirmation_email");
    let data;
    try { data = await reservationData(db, auth.propertyId, id, auth.user.displayName); } catch { throw new HttpError(404, "Reservation not found"); }
    const to = b.to ?? data.values["guest.email"];
    if (!to) throw new HttpError(400, "This guest has no email address. Add one or type where to send it.");
    const cfg = smtpConfig(ctx, await emailSettingsOf(db, auth.propertyId));
    if (typeof cfg === "string") throw new HttpError(409, cfg);
    const snap = snapshotOf(tpl.content, data, tpl.v.version);
    const subject = fill(tpl.content.subject || tpl.content.title, data.values);
    try {
      await ctx.mail.send(cfg, { to: [to], subject, html: renderDocumentHtml(snap), text: `${subject}\n\n${Object.entries(data.values).filter(([k]) => k.startsWith("stay.")).map(([k, v]) => `${MERGE_FIELDS[k]?.label}: ${v}`).join("\n")}` });
    } catch (e) {
      throw new HttpError(502, explainMailError(e, cfg));
    }
    await db.transaction((tx) => writeAudit(tx, audit(auth, req, "reservation.confirmation_sent", "reservation", id, { to, template: tpl.t.name, version: tpl.v.version })));
    return { to };
  });
};
