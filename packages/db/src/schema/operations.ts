import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, tstz, updatedAt } from "./common.js";
import { properties, users } from "./org.js";
import { rooms } from "./rooms.js";
import { reservations } from "./reservations.js";
import { guests } from "./guests.js";

export const taskStatus = pgEnum("task_status", [
  "open",
  "assigned",
  "in_progress",
  "done",
  "cancelled",
]);

export const housekeepingTasks = pgTable(
  "housekeeping_tasks",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    taskDate: date("task_date", { mode: "string" }).notNull(),
    taskType: text("task_type").notNull(), // checkout_clean, stayover, deep_clean, linen_change
    status: taskStatus("status").notNull().default("open"),
    assignedTo: uuid("assigned_to").references(() => users.id),
    priority: integer("priority").notNull().default(0),
    notes: text("notes"),
    startedAt: tstz("started_at"),
    completedAt: tstz("completed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("housekeeping_tasks_date_idx").on(t.propertyId, t.taskDate, t.status),
    // "Generate today's list" can run many times without duplicates.
    uniqueIndex("housekeeping_tasks_room_day_type_uq").on(t.roomId, t.taskDate, t.taskType),
  ],
);

export const inspections = pgTable("inspections", {
  id: id(),
  housekeepingTaskId: uuid("housekeeping_task_id").references(() => housekeepingTasks.id),
  roomId: uuid("room_id").notNull().references(() => rooms.id),
  inspectorId: uuid("inspector_id").notNull().references(() => users.id),
  passed: boolean("passed").notNull(),
  checklist: jsonb("checklist").notNull().default({}),
  notes: text("notes"),
  createdAt: createdAt(),
});

export const maintenanceTickets = pgTable(
  "maintenance_tickets",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    roomId: uuid("room_id").references(() => rooms.id), // null = common area
    location: text("location"),
    category: text("category").notNull(), // hvac, plumbing, electrical, appliance ...
    description: text("description").notNull(),
    priority: text("priority").notNull().default("normal"), // low | normal | urgent
    status: taskStatus("status").notNull().default("open"),
    assignedTo: uuid("assigned_to").references(() => users.id),
    reportedBy: uuid("reported_by").references(() => users.id),
    resolution: text("resolution"),
    costCents: integer("cost_cents"),
    completedAt: tstz("completed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("maintenance_tickets_status_idx").on(t.propertyId, t.status)],
);

/** Takes a room out of inventory for a date range (out of order / owner hold). */
export const roomBlocks = pgTable(
  "room_blocks",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    reason: text("reason").notNull(), // out_of_order, renovation, owner_hold
    maintenanceTicketId: uuid("maintenance_ticket_id").references(() => maintenanceTickets.id),
    releasedAt: tstz("released_at"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("room_blocks_room_idx").on(t.roomId, t.startDate)],
);

export const incidents = pgTable("incidents", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  reservationId: uuid("reservation_id").references(() => reservations.id),
  guestId: uuid("guest_id").references(() => guests.id),
  roomId: uuid("room_id").references(() => rooms.id),
  category: text("category").notNull(), // damage, noise, smoking, police, injury ...
  description: text("description").notNull(),
  occurredAt: tstz("occurred_at").notNull(),
  reportedBy: uuid("reported_by").references(() => users.id),
  status: text("status").notNull().default("open"),
  createdAt: createdAt(),
});

/** Files (ID scans, signed reg cards, photos). Stored in object storage, not the DB. */
export const documents = pgTable(
  "documents",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    subjectType: text("subject_type").notNull(), // guest | reservation | incident | chargeback ...
    subjectId: uuid("subject_id").notNull(),
    kind: text("kind").notNull(), // id_scan, registration_card, photo, invoice
    storageKey: text("storage_key").notNull(),
    fileName: text("file_name").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    retainUntil: date("retain_until", { mode: "string" }),
    uploadedBy: uuid("uploaded_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("documents_subject_idx").on(t.subjectType, t.subjectId)],
);

export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    /** Null = everyone with the permission in audience. */
    userId: uuid("user_id").references(() => users.id),
    audiencePermission: text("audience_permission"),
    severity: text("severity").notNull().default("info"), // info | warning | critical
    title: text("title").notNull(),
    body: text("body"),
    linkPath: text("link_path"),
    readAt: tstz("read_at"),
    createdAt: createdAt(),
  },
  (t) => [index("notifications_user_idx").on(t.propertyId, t.userId, t.readAt)],
);

/**
 * Task Center: assignable to-dos for the team. A task goes to one person
 * (assignedUserId) or to everyone holding a permission (audiencePermission),
 * mirroring how notifications are addressed. `source` is "manual" or "automation"
 * so the Automation Engine can open tasks without a person creating them.
 */
export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    title: text("title").notNull(),
    detail: text("detail"),
    /** front_desk | housekeeping | maintenance | manager | general */
    category: text("category").notNull().default("general"),
    /** low | normal | high | urgent */
    priority: text("priority").notNull().default("normal"),
    status: taskStatus("status").notNull().default("open"),
    assignedUserId: uuid("assigned_user_id").references(() => users.id),
    /** When not assigned to one person, the role (permission) whose holders see it. */
    audiencePermission: text("audience_permission"),
    dueAt: tstz("due_at"),
    reservationId: uuid("reservation_id").references(() => reservations.id),
    roomId: uuid("room_id").references(() => rooms.id),
    /** manual | automation */
    source: text("source").notNull().default("manual"),
    createdBy: uuid("created_by").references(() => users.id),
    completedBy: uuid("completed_by").references(() => users.id),
    completedAt: tstz("completed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("tasks_property_idx").on(t.propertyId, t.status, t.dueAt),
    index("tasks_assignee_idx").on(t.assignedUserId, t.status),
  ],
);

/**
 * Automation Engine: "when X happens, do Y" rules a hotel turns on.
 * `trigger` is an event (reservation.created, reservation.checked_out) or the
 * scheduled "daily" pass. `action` is create_task or notify, and `config` holds
 * that action's settings (title/category/priority/audience…), with {{guest}},
 * {{room}} and {{confirmation}} filled in from the event.
 */
export const automations = pgTable(
  "automations",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    name: text("name").notNull(),
    /** reservation.created | reservation.checked_out | daily */
    trigger: text("trigger").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** create_task | notify */
    action: text("action").notNull(),
    config: jsonb("config").notNull().default({}),
    lastRunAt: tstz("last_run_at"),
    /** For the daily trigger: the hotel-local date it last ran, so it runs once a day. */
    lastRunDate: text("last_run_date"),
    runCount: integer("run_count").notNull().default(0),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("automations_trigger_idx").on(t.propertyId, t.trigger, t.enabled)],
);
