/**
 * Automation Engine setup: list the available triggers/actions and let a
 * manager create, change, turn on/off and delete rules. Running the rules
 * lives in domain/automations.ts; this is only configuration.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { ACTIONS, TRIGGERS, validateConfig } from "../domain/automations.js";

const TRIGGER_IDS = TRIGGERS.map((t) => t.id) as [string, ...string[]];
const ACTION_IDS = ACTIONS.map((a) => a.id) as [string, ...string[]];

export const automationRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  app.get("/automations", { preHandler: can("automation.manage") }, async (req) => {
    const auth = requireAuth(req);
    const rows = await db.select().from(s.automations).where(eq(s.automations.propertyId, auth.propertyId)).orderBy(desc(s.automations.createdAt));
    return { automations: rows, triggers: TRIGGERS, actions: ACTIONS };
  });

  app.post("/automations", { preHandler: can("automation.manage") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      name: z.string().trim().min(1).max(120),
      trigger: z.enum(TRIGGER_IDS),
      action: z.enum(ACTION_IDS),
      enabled: z.boolean().default(true),
      config: z.record(z.string(), z.unknown()).default({}),
    }).parse(req.body);
    let config: Record<string, unknown>;
    try { config = validateConfig(b.action, b.config); } catch (e: any) { throw new HttpError(400, e?.message ?? "Invalid automation settings"); }
    const [row] = await db.insert(s.automations).values({
      propertyId: auth.propertyId, name: b.name, trigger: b.trigger, action: b.action, enabled: b.enabled, config, createdBy: auth.user.id,
    }).returning();
    return row;
  });

  app.patch("/automations/:id", { preHandler: can("automation.manage") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({
      name: z.string().trim().min(1).max(120).optional(),
      enabled: z.boolean().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
    }).parse(req.body);
    const [existing] = await db.select().from(s.automations).where(and(eq(s.automations.id, id), eq(s.automations.propertyId, auth.propertyId)));
    if (!existing) throw new HttpError(404, "Automation not found");
    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (b.name !== undefined) set.name = b.name;
    if (b.enabled !== undefined) set.enabled = b.enabled;
    if (b.config !== undefined) { try { set.config = validateConfig(existing.action, b.config); } catch (e: any) { throw new HttpError(400, e?.message ?? "Invalid automation settings"); } }
    const [row] = await db.update(s.automations).set(set).where(eq(s.automations.id, id)).returning();
    return row;
  });

  app.delete("/automations/:id", { preHandler: can("automation.manage") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const r = await db.delete(s.automations).where(and(eq(s.automations.id, id), eq(s.automations.propertyId, auth.propertyId))).returning({ id: s.automations.id });
    if (!r.length) throw new HttpError(404, "Automation not found");
    return { ok: true };
  });
};
