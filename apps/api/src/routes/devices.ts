/**
 * Administration → Interfaces → Local Devices: stations, devices, their
 * history, connector settings, and the room-key workflow.
 */
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { ADAPTERS, DEVICE_KINDS, LOCK_PROVIDERS, TEST_CARDS, adapterFor, encodeKey, testConnection } from "../integrations/devices.js";
import { INTERFACES, INTERFACE_KINDS, interfaceConfig, type InterfaceKind } from "../domain/interfaces.js";
import { localInstant } from "../domain/dates.js";
import { requireSettlementUnlocked } from "../domain/settlementLock.js";

const Id = z.object({ id: z.uuid() });
const Kind = z.enum(Object.keys(DEVICE_KINDS) as [string, ...string[]]);
const DeviceBody = z.object({
  kind: Kind,
  name: z.string().trim().min(1).max(60),
  adapter: z.string().trim().min(1).max(40),
  stationId: z.uuid().nullable(),
  manufacturer: z.string().trim().max(60).nullable(),
  model: z.string().trim().max(60).nullable(),
  serialNumber: z.string().trim().max(60).nullable(),
  connection: z.enum(["usb", "network", "cloud", "bluetooth", "keyboard"]),
  address: z.string().trim().max(120).nullable(),
  isActive: z.boolean(),
});

export async function logDevice(db: Db, e: { propertyId: string; deviceId?: string | null | undefined; stationId?: string | null | undefined; event: string; ok?: boolean; message: string; details?: object; userId?: string | null | undefined }) {
  await db.insert(s.deviceEvents).values({ propertyId: e.propertyId, deviceId: e.deviceId ?? null, stationId: e.stationId ?? null, event: e.event, ok: e.ok ?? true, message: e.message, details: e.details ?? {}, userId: e.userId ?? null });
}

/** The device of a kind assigned to a station (active only). */
export async function stationDevice(db: Db, propertyId: string, stationId: string | null | undefined, kind: string) {
  if (!stationId) return null;
  const [d] = await db.select().from(s.devices).where(and(eq(s.devices.propertyId, propertyId), eq(s.devices.stationId, stationId), eq(s.devices.kind, kind), eq(s.devices.isActive, true)))
    .orderBy(asc(s.devices.createdAt)).limit(1);
  return d ?? null;
}

export const deviceRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, subjectType: string, subjectId: string, before: unknown, after: unknown) =>
    ({ propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType, subjectId, before, after, ipAddress: req.ip });

  // ---------------------------------------------------------------- Catalogue
  app.get("/device-adapters", async (req) => {
    requireAuth(req);
    return { kinds: DEVICE_KINDS, adapters: ADAPTERS, lockProviders: LOCK_PROVIDERS, testCards: TEST_CARDS };
  });

  // ---------------------------------------------------------------- Stations
  /** Every signed-in user can pick their station; device details are safe (no secrets). */
  app.get("/stations", async (req) => {
    const auth = requireAuth(req);
    const stations = await db.select().from(s.stations).where(eq(s.stations.propertyId, auth.propertyId)).orderBy(asc(s.stations.code));
    const devices = await db.select().from(s.devices).where(eq(s.devices.propertyId, auth.propertyId)).orderBy(asc(s.devices.kind), asc(s.devices.name));
    const withLabel = devices.map((d) => ({ ...d, adapterLabel: adapterFor(d.kind, d.adapter)?.label ?? d.adapter, adapterStatus: adapterFor(d.kind, d.adapter)?.status ?? "needs_vendor", testMode: d.adapter === "test" }));
    return {
      stations: stations.map((st) => ({ ...st, devices: withLabel.filter((d) => d.stationId === st.id) })),
      unassigned: withLabel.filter((d) => !d.stationId),
    };
  });

  app.post("/stations", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({ code: z.string().trim().toUpperCase().min(1).max(10), name: z.string().trim().min(1).max(60), location: z.string().trim().max(80).nullable().optional() }).parse(req.body);
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.stations).values({ ...b, location: b.location ?? null, propertyId: auth.propertyId }).returning();
      await logDevice(tx, { propertyId: auth.propertyId, stationId: row!.id, event: "created", message: `Station ${row!.name} created`, userId: auth.user.id });
      await writeAudit(tx, audit(auth, req, "station.created", "station", row!.id, null, row));
      return row;
    });
  });

  app.patch("/stations/:id", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ name: z.string().trim().min(1).max(60), location: z.string().trim().max(80).nullable(), isActive: z.boolean() }).partial().strict().parse(req.body);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.stations).where(and(eq(s.stations.id, id), eq(s.stations.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Station not found");
      const [row] = await tx.update(s.stations).set({ ...b, updatedAt: new Date() }).where(eq(s.stations.id, id)).returning();
      await logDevice(tx, { propertyId: auth.propertyId, stationId: id, event: "updated", message: `Station ${row!.name} updated`, userId: auth.user.id });
      await writeAudit(tx, audit(auth, req, "station.updated", "station", id, before, row));
      return row;
    });
  });

  /** Adds clearly-labelled simulators for every kind the station doesn't have yet. */
  app.post("/stations/:id/test-devices", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [st] = await db.select().from(s.stations).where(and(eq(s.stations.id, id), eq(s.stations.propertyId, auth.propertyId)));
    if (!st) throw new HttpError(404, "Station not found");
    return db.transaction(async (tx) => {
      const have = new Set((await tx.select({ kind: s.devices.kind }).from(s.devices).where(and(eq(s.devices.stationId, id), eq(s.devices.isActive, true)))).map((d) => d.kind));
      const add = ADAPTERS.filter((a) => a.status === "test" && !have.has(a.kind));
      for (const a of add) {
        const [d] = await tx.insert(s.devices).values({
          propertyId: auth.propertyId, stationId: id, kind: a.kind, adapter: "test", name: `${st.code} test ${DEVICE_KINDS[a.kind]!.toLowerCase()}`,
          manufacturer: "OnePMS", model: "Simulator", connection: "usb", status: "test",
        }).returning();
        await logDevice(tx, { propertyId: auth.propertyId, deviceId: d!.id, stationId: id, event: "created", message: `Test mode simulator added to ${st.name}`, userId: auth.user.id });
      }
      await writeAudit(tx, audit(auth, req, "station.test_devices_added", "station", id, null, { kinds: add.map((a) => a.kind) }));
      return { added: add.length };
    });
  });

  // ---------------------------------------------------------------- Devices
  const checkAdapter = (kind: string, adapter: string) => {
    if (!adapterFor(kind, adapter)) throw new HttpError(400, `"${adapter}" isn't a connector for a ${DEVICE_KINDS[kind]?.toLowerCase() ?? kind}.`);
  };

  app.post("/devices", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const b = DeviceBody.parse(req.body);
    checkAdapter(b.kind, b.adapter);
    return db.transaction(async (tx) => {
      const [d] = await tx.insert(s.devices).values({ ...b, propertyId: auth.propertyId, status: b.adapter === "test" ? "test" : "not_verified" }).returning();
      await logDevice(tx, { propertyId: auth.propertyId, deviceId: d!.id, stationId: d!.stationId, event: "created", message: `${d!.name} added`, userId: auth.user.id });
      await writeAudit(tx, audit(auth, req, "device.created", "device", d!.id, null, d));
      return d;
    });
  });

  app.patch("/devices/:id", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = DeviceBody.partial().strict().parse(req.body);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.devices).where(and(eq(s.devices.id, id), eq(s.devices.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Device not found");
      checkAdapter(b.kind ?? before.kind, b.adapter ?? before.adapter);
      if (b.stationId) {
        const [st] = await tx.select().from(s.stations).where(and(eq(s.stations.id, b.stationId), eq(s.stations.propertyId, auth.propertyId)));
        if (!st) throw new HttpError(400, "Unknown station");
      }
      const adapterChanged = b.adapter && b.adapter !== before.adapter;
      const [d] = await tx.update(s.devices).set({ ...b, ...(adapterChanged ? { status: b.adapter === "test" ? "test" : "not_verified", lastError: null } : {}), updatedAt: new Date() }).where(eq(s.devices.id, id)).returning();
      if (b.stationId !== undefined && b.stationId !== before.stationId) {
        const names = new Map((await tx.select().from(s.stations).where(eq(s.stations.propertyId, auth.propertyId))).map((x) => [x.id, x.name]));
        if (before.stationId) await logDevice(tx, { propertyId: auth.propertyId, deviceId: id, stationId: before.stationId, event: "unassigned", message: `${d!.name} removed from ${names.get(before.stationId)}`, userId: auth.user.id });
        if (b.stationId) await logDevice(tx, { propertyId: auth.propertyId, deviceId: id, stationId: b.stationId, event: "assigned", message: `${d!.name} assigned to ${names.get(b.stationId)}`, userId: auth.user.id });
      } else {
        await logDevice(tx, { propertyId: auth.propertyId, deviceId: id, stationId: d!.stationId, event: "updated", message: `${d!.name} settings changed`, userId: auth.user.id });
      }
      await writeAudit(tx, audit(auth, req, "device.updated", "device", id, before, d));
      return d;
    });
  });

  app.post("/devices/:id/test", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [d] = await db.select().from(s.devices).where(and(eq(s.devices.id, id), eq(s.devices.propertyId, auth.propertyId)));
    if (!d) throw new HttpError(404, "Device not found");
    const r = testConnection(d.kind, d.adapter);
    await db.transaction(async (tx) => {
      await tx.update(s.devices).set({ status: r.ok ? r.status : "error", lastCheckedAt: new Date(), lastError: r.ok ? null : r.message }).where(eq(s.devices.id, id));
      await logDevice(tx, { propertyId: auth.propertyId, deviceId: id, stationId: d.stationId, event: r.ok ? "test" : "error", ok: r.ok, message: r.message, userId: auth.user.id });
    });
    return r;
  });

  app.get("/device-events", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ deviceId: z.uuid().optional(), stationId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return db.select({ e: s.deviceEvents, device: s.devices.name, station: s.stations.name, by: s.users.displayName }).from(s.deviceEvents)
      .leftJoin(s.devices, eq(s.devices.id, s.deviceEvents.deviceId))
      .leftJoin(s.stations, eq(s.stations.id, s.deviceEvents.stationId))
      .leftJoin(s.users, eq(s.users.id, s.deviceEvents.userId))
      .where(and(eq(s.deviceEvents.propertyId, auth.propertyId), q.deviceId ? eq(s.deviceEvents.deviceId, q.deviceId) : undefined, q.stationId ? eq(s.deviceEvents.stationId, q.stationId) : undefined))
      .orderBy(desc(s.deviceEvents.createdAt)).limit(q.limit)
      .then((rows) => rows.map((r) => ({ ...r.e, device: r.device, station: r.station, by: r.by })));
  });

  // ---------------------------------------------------------------- Connector settings
  app.get("/interfaces", async (req) => {
    const auth = requireAuth(req);
    const out: Record<string, unknown> = {};
    for (const k of INTERFACE_KINDS) out[k] = { label: INTERFACES[k].label, ...(await interfaceConfig(db, auth.propertyId, k)) };
    return out;
  });

  app.put("/interfaces/:kind", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const { kind } = z.object({ kind: z.enum(INTERFACE_KINDS as [InterfaceKind, ...InterfaceKind[]]) }).parse(req.params);
    const b = z.object({ provider: z.string().trim().max(40).optional(), settings: z.record(z.string(), z.unknown()) }).parse(req.body);
    const settings = INTERFACES[kind].schema.parse(b.settings);
    if (kind === "settlement") {
      // Settlement settings need Settlement unlocked; the Night Audit page's "close the batch" switch alone doesn't.
      const now = (await interfaceConfig(db, auth.propertyId, "settlement")).settings as Record<string, unknown>;
      const changed = Object.keys(settings).filter((k) => JSON.stringify((settings as Record<string, unknown>)[k]) !== JSON.stringify(now[k]));
      if (changed.some((k) => k !== "closeBatchAtNightAudit")) await requireSettlementUnlocked(db, auth);
    }
    let provider = b.provider ?? (await interfaceConfig(db, auth.propertyId, kind)).provider;
    let mode = "off";
    if (kind === "keys") {
      const p = LOCK_PROVIDERS.find((x) => x.id === provider);
      if (!p) throw new HttpError(400, "Unknown lock system");
      if (p.status === "needs_vendor") throw new HttpError(400, `${p.label} can't be turned on yet. ${p.note}`);
      mode = provider === "test" ? "test" : "off";
    } else if (kind === "signatures") {
      if (!["screen", "test"].includes(provider)) throw new HttpError(400, "Signature pads from a vendor need their SDK first. Use the touch screen / tablet or phone link.");
      mode = provider === "test" ? "test" : "live";
    } else if (kind === "call_accounting") {
      if (provider !== "none") throw new HttpError(400, "No call accounting connector exists yet. Send the phone system make, model and call-record format.");
      provider = "none";
    } else {
      mode = "live";
    }
    return db.transaction(async (tx) => {
      const before = await interfaceConfig(tx, auth.propertyId, kind);
      await tx.insert(s.interfaceSettings).values({ propertyId: auth.propertyId, kind, provider, mode, settings, updatedBy: auth.user.id })
        .onConflictDoUpdate({ target: [s.interfaceSettings.propertyId, s.interfaceSettings.kind], set: { provider, mode, settings, updatedBy: auth.user.id, updatedAt: new Date() } });
      await writeAudit(tx, audit(auth, req, "interface.updated", "interface", kind, { provider: before.provider, mode: before.mode, settings: before.settings }, { provider, mode, settings }));
      return interfaceConfig(tx, auth.propertyId, kind);
    });
  });

  // ---------------------------------------------------------------- Room keys
  async function currentRoom(tx: Db, reservationId: string) {
    const [rr] = await tx.select({ roomId: s.reservationRooms.roomId, number: s.rooms.number }).from(s.reservationRooms)
      .innerJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .where(and(eq(s.reservationRooms.reservationId, reservationId), eq(s.reservationRooms.state, "active")))
      .orderBy(desc(s.reservationRooms.startDate)).limit(1);
    return rr ?? null;
  }

  app.get("/reservations/:id/keys", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const cfg = await interfaceConfig(db, auth.propertyId, "keys");
    const events = await db.select({ e: s.keyEvents, room: s.rooms.number, by: s.users.displayName, device: s.devices.name }).from(s.keyEvents)
      .innerJoin(s.rooms, eq(s.rooms.id, s.keyEvents.roomId))
      .leftJoin(s.users, eq(s.users.id, s.keyEvents.issuedBy))
      .leftJoin(s.devices, eq(s.devices.id, s.keyEvents.deviceId))
      .where(and(eq(s.keyEvents.propertyId, auth.propertyId), eq(s.keyEvents.reservationId, id))).orderBy(desc(s.keyEvents.createdAt));
    // Cards still valid: made since the last cancel, for the current room.
    const room = await currentRoom(db, id);
    let active = 0;
    for (const ev of [...events].reverse()) {
      if (!ev.e.ok) continue;
      if (ev.e.action === "revoke" || ev.e.roomId !== room?.roomId) active = 0;
      if (ev.e.action === "new") active = ev.e.keyCount;
      if (ev.e.action === "duplicate") active += ev.e.keyCount;
    }
    return { enabled: cfg.mode !== "off", testMode: cfg.mode === "test", provider: cfg.provider, settings: cfg.settings, room: room?.number ?? null, activeKeys: room ? active : 0, events: events.map((r) => ({ ...r.e, room: r.room, by: r.by, device: r.device })) };
  });

  app.post("/reservations/:id/keys", { preHandler: can("key.issue") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      action: z.enum(["new", "duplicate", "extend", "revoke"]),
      count: z.number().int().min(0).max(6).default(1),
      stationId: z.uuid().nullable().optional(),
      trigger: z.enum(["check_in", "room_move", "extension", "check_out", "manual"]).default("manual"),
      roomId: z.uuid().optional(),
    }).parse(req.body);
    const cfg = await interfaceConfig(db, auth.propertyId, "keys");
    if (cfg.mode === "off") throw new HttpError(409, "Electronic keys are off. Turn them on in Administration → Interfaces → Electronic Keys.");
    const [res] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId)));
    if (!res) throw new HttpError(404, "Reservation not found");
    if (b.action !== "revoke" && res.status !== "checked_in") throw new HttpError(409, "Keys are made for checked-in guests.");
    const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    // Revoking after a move or check-out targets the room the keys were made for.
    let room = await currentRoom(db, id);
    if (b.roomId) {
      const [r] = await db.select({ roomId: s.rooms.id, number: s.rooms.number }).from(s.rooms).where(and(eq(s.rooms.id, b.roomId), eq(s.rooms.propertyId, auth.propertyId)));
      room = r ?? null;
    } else if (b.action === "revoke" && !room) {
      const [last] = await db.select({ roomId: s.keyEvents.roomId, number: s.rooms.number }).from(s.keyEvents).innerJoin(s.rooms, eq(s.rooms.id, s.keyEvents.roomId))
        .where(eq(s.keyEvents.reservationId, id)).orderBy(desc(s.keyEvents.createdAt)).limit(1);
      room = last ?? null;
    }
    if (!room?.roomId) throw new HttpError(409, "Assign a room first.");
    const encoder = await stationDevice(db, auth.propertyId, b.stationId, "key_encoder");
    const expiresAt = localInstant(res.departureDate, prop!.checkOutTime ?? "11:00", prop!.timezone);
    const count = b.action === "revoke" ? 0 : Math.max(1, b.count);
    const r = await encodeKey(cfg.provider, { room: room.number, action: b.action, count, validFrom: new Date(), expiresAt });
    return db.transaction(async (tx) => {
      const [ev] = await tx.insert(s.keyEvents).values({
        propertyId: auth.propertyId, reservationId: id, roomId: room!.roomId!, deviceId: encoder?.id ?? null, stationId: b.stationId ?? null,
        action: b.action, trigger: b.trigger, keyCount: count, validFrom: new Date(), expiresAt: b.action === "revoke" ? null : expiresAt,
        ok: r.ok, provider: cfg.provider, providerRef: r.providerRef, message: r.message, testMode: cfg.mode === "test", issuedBy: auth.user.id,
      }).returning();
      if (encoder) await logDevice(tx, { propertyId: auth.propertyId, deviceId: encoder.id, stationId: b.stationId, event: "key", ok: r.ok, message: r.message, details: { reservationId: id, room: room!.number, action: b.action }, userId: auth.user.id });
      await writeAudit(tx, audit(auth, req, `key.${b.action}`, "reservation", id, null, { room: room!.number, count, ok: r.ok, trigger: b.trigger, testMode: cfg.mode === "test", message: r.message }));
      if (!r.ok) return { ...ev!, error: r.message };
      return ev!;
    });
  });

  /** Station summary for the top bar: which hardware the current station has. */
  app.get("/stations/:id/summary", async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [st] = await db.select().from(s.stations).where(and(eq(s.stations.id, id), eq(s.stations.propertyId, auth.propertyId)));
    if (!st) throw new HttpError(404, "Station not found");
    const devs = await db.select().from(s.devices).where(and(eq(s.devices.stationId, id), eq(s.devices.isActive, true)));
    const pick = (k: string) => { const d = devs.find((x) => x.kind === k); return d ? { id: d.id, name: d.name, adapter: d.adapter, testMode: d.adapter === "test", status: d.status, label: adapterFor(d.kind, d.adapter)?.label ?? d.adapter } : null; };
    return { ...st, terminal: pick("payment_terminal"), idScanner: pick("id_scanner"), signaturePad: pick("signature_pad"), keyEncoder: pick("key_encoder"), printer: pick("printer") };
  });

  void sql;
};
