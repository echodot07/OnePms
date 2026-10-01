import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, hashPassword, passwordProblem, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";

/** The Owner role always keeps every permission, so nobody can lock the owner out. */
const LOCKED_ROLE = "Owner";

export const staffRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  const orgId = async (propertyId: string) =>
    (await db.select({ id: s.properties.organizationId }).from(s.properties).where(eq(s.properties.id, propertyId)))[0]!.id;

  // ---------------------------------------------------------------- Roles & permissions
  app.get("/permissions", { preHandler: can("settings.users") }, async () =>
    db.select().from(s.permissions).orderBy(asc(s.permissions.code)));

  app.get("/roles", { preHandler: can("settings.users") }, async (req) => {
    const auth = requireAuth(req);
    const roles = await db.select().from(s.roles).where(eq(s.roles.organizationId, await orgId(auth.propertyId))).orderBy(asc(s.roles.name));
    const perms = roles.length
      ? await db.select().from(s.rolePermissions).where(inArray(s.rolePermissions.roleId, roles.map((r) => r.id)))
      : [];
    return roles.map((r) => ({
      ...r,
      locked: r.name === LOCKED_ROLE,
      permissions: perms.filter((p) => p.roleId === r.id).map((p) => p.permissionCode).sort(),
    }));
  });

  app.post("/roles", { preHandler: can("settings.users") }, async (req) => {
    const auth = requireAuth(req);
    const body = z.object({ name: z.string().trim().min(1).max(40), description: z.string().trim().nullable().optional() }).parse(req.body);
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.roles).values({ organizationId: await orgId(auth.propertyId), name: body.name, description: body.description ?? null }).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "role.created", subjectType: "role", subjectId: row!.id, after: row, ipAddress: req.ip });
      return { ...row, locked: false, permissions: [] };
    });
  });

  app.put("/roles/:id/permissions", { preHandler: can("settings.users") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { codes } = z.object({ codes: z.array(z.string()) }).parse(req.body);
    const org = await orgId(auth.propertyId);
    return db.transaction(async (tx) => {
      const [role] = await tx.select().from(s.roles).where(and(eq(s.roles.id, id), eq(s.roles.organizationId, org)));
      if (!role) throw new HttpError(404, "Role not found");
      if (role.name === LOCKED_ROLE) throw new HttpError(400, "The Owner role always has every permission.");
      const valid = new Set((await tx.select({ code: s.permissions.code }).from(s.permissions)).map((p) => p.code));
      const bad = codes.filter((c) => !valid.has(c));
      if (bad.length) throw new HttpError(400, `Unknown permission: ${bad.join(", ")}`);
      const before = (await tx.select().from(s.rolePermissions).where(eq(s.rolePermissions.roleId, id))).map((p) => p.permissionCode).sort();
      await tx.delete(s.rolePermissions).where(eq(s.rolePermissions.roleId, id));
      const unique = [...new Set(codes)].sort();
      if (unique.length) await tx.insert(s.rolePermissions).values(unique.map((permissionCode) => ({ roleId: id, permissionCode })));
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "role.permissions_changed", subjectType: "role", subjectId: id, before, after: unique, ipAddress: req.ip });
      return { ok: true, permissions: unique };
    });
  });

  // ---------------------------------------------------------------- Staff accounts
  app.get("/users", { preHandler: can("settings.users") }, async (req) => {
    const auth = requireAuth(req);
    return db.select({
      id: s.users.id, email: s.users.email, displayName: s.users.displayName, isActive: s.users.isActive,
      lastLoginAt: s.users.lastLoginAt, mfaEnabled: s.users.mfaEnabled, roleId: s.roles.id, roleName: s.roles.name, membershipActive: s.memberships.isActive,
    }).from(s.memberships)
      .innerJoin(s.users, eq(s.users.id, s.memberships.userId))
      .innerJoin(s.roles, eq(s.roles.id, s.memberships.roleId))
      .where(eq(s.memberships.propertyId, auth.propertyId))
      .orderBy(asc(s.users.displayName));
  });

  app.post("/users", { preHandler: can("settings.users") }, async (req) => {
    const auth = requireAuth(req);
    const body = z.object({
      email: z.string().trim().toLowerCase().pipe(z.email()),
      displayName: z.string().trim().min(1),
      roleId: z.uuid(),
      password: z.string(),
    }).parse(req.body);
    const problem = await passwordProblem(body.password, body.email);
    if (problem) throw new HttpError(400, problem);
    const [role] = await db.select().from(s.roles).where(and(eq(s.roles.id, body.roleId), eq(s.roles.organizationId, await orgId(auth.propertyId))));
    if (!role) throw new HttpError(400, "Unknown role");
    return db.transaction(async (tx) => {
      const [u] = await tx.insert(s.users).values({ email: body.email, displayName: body.displayName, passwordHash: await hashPassword(body.password) }).returning();
      await tx.insert(s.memberships).values({ userId: u!.id, propertyId: auth.propertyId, roleId: role.id });
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "user.created", subjectType: "user", subjectId: u!.id, after: { email: u!.email, displayName: u!.displayName, role: role.name }, ipAddress: req.ip });
      return { id: u!.id };
    });
  });

  app.patch("/users/:id", { preHandler: can("settings.users") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const body = z.object({
      displayName: z.string().trim().min(1),
      roleId: z.uuid(),
      isActive: z.boolean(),
      password: z.string(),
      /** Lost phone: turn off their two-factor so they set it up again at next sign-in. */
      resetMfa: z.literal(true),
    }).partial().strict().parse(req.body);
    if (id === auth.user.id && (body.isActive === false || body.roleId)) {
      throw new HttpError(400, "You can't deactivate yourself or change your own role.");
    }
    if (body.password) {
      const problem = await passwordProblem(body.password);
      if (problem) throw new HttpError(400, problem);
    }
    return db.transaction(async (tx) => {
      const [m] = await tx.select().from(s.memberships).where(and(eq(s.memberships.userId, id), eq(s.memberships.propertyId, auth.propertyId)));
      if (!m) throw new HttpError(404, "Staff member not found");
      if (body.roleId) {
        const [role] = await tx.select().from(s.roles).where(and(eq(s.roles.id, body.roleId), eq(s.roles.organizationId, await orgId(auth.propertyId))));
        if (!role) throw new HttpError(400, "Unknown role");
        await tx.update(s.memberships).set({ roleId: role.id }).where(eq(s.memberships.id, m.id));
      }
      const userSet: Partial<typeof s.users.$inferInsert> = {};
      if (body.displayName) userSet.displayName = body.displayName;
      if (body.isActive !== undefined) userSet.isActive = body.isActive;
      if (body.password) userSet.passwordHash = await hashPassword(body.password);
      if (body.resetMfa) {
        Object.assign(userSet, { mfaEnabled: false, mfaTotpSecretEnc: null, mfaPendingSecretEnc: null, mfaLastStep: null });
        await tx.delete(s.mfaRecoveryCodes).where(eq(s.mfaRecoveryCodes.userId, id));
      }
      if (Object.keys(userSet).length) await tx.update(s.users).set({ ...userSet, updatedAt: new Date() }).where(eq(s.users.id, id));
      // Deactivating or resetting a password or 2FA signs that person out everywhere.
      if (body.isActive === false || body.password || body.resetMfa) {
        await tx.update(s.sessions).set({ revokedAt: new Date() }).where(eq(s.sessions.userId, id));
      }
      await writeAudit(tx, {
        propertyId: auth.propertyId, actorUserId: auth.user.id, action: "user.updated", subjectType: "user", subjectId: id,
        after: { ...body, password: body.password ? "(reset)" : undefined, resetMfa: body.resetMfa ? "(two-factor reset)" : undefined }, ipAddress: req.ip,
      });
      return { ok: true };
    });
  });
};
