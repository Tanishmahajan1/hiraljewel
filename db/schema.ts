import { pgTable, serial, text, timestamp, integer, doublePrecision, boolean, index } from "drizzle-orm/pg-core";

export const admins = pgTable("admins", {
  id: serial().primaryKey(),
  username: text().notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Server-side admin sessions. The browser only holds a random token in an HttpOnly cookie;
// the database keeps its SHA-256 hash so sessions can be listed and revoked.
export const adminSessions = pgTable("admin_sessions", {
  id: serial().primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  adminId: integer("admin_id").notNull().references(() => admins.id, { onDelete: "cascade" }),
  userAgent: text("user_agent").notNull().default(""),
  ip: text().notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, t => [index("admin_sessions_admin_id_idx").on(t.adminId)]);

// Failed login counters used for rate limiting (keyed by IP, username, or both).
export const loginAttempts = pgTable("login_attempts", {
  key: text().primaryKey(),
  failures: integer().notNull().default(0),
  windowStart: timestamp("window_start", { withTimezone: true }).defaultNow().notNull(),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});

export const products = pgTable("products", {
  id: serial().primaryKey(),
  name: text().notNull(),
  category: text().notNull(),
  material: text().notNull().default(""),
  stone: text().notNull().default(""),
  price: doublePrecision().notNull().default(0),
  image: text().notNull().default(""),
  description: text().notNull().default(""),
  stock: integer().notNull().default(0),
  featured: integer().notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const enquiries = pgTable("enquiries", {
  id: serial().primaryKey(),
  name: text().notNull(),
  phone: text().notNull(),
  email: text().notNull().default(""),
  message: text().notNull().default(""),
  status: text().notNull().default("new"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
