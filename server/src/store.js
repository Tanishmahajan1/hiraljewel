import { and, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { db } from '../../db/index.ts';
import { admins, adminSessions, loginAttempts, products, enquiries } from '../../db/schema.ts';
import { ADMIN_PASSWORD, ADMIN_USERNAME, IS_DEPLOYED, isWeakPassword, passwordProblems } from './config.js';

export const BCRYPT_ROUNDS = 12;

export class AdminNotConfiguredError extends Error {}

const seedProducts = [
  { name: 'Aurora Chandelier', category: 'Earrings', material: '18K Gold', stone: 'Natural Diamonds', price: 185000, image: 'https://images.unsplash.com/photo-1535632787350-4e68ef0ac584?auto=format&fit=crop&w=1000&q=85', description: 'A refined chandelier silhouette for evening occasions.', stock: 8, featured: 1 },
  { name: 'Meher Polki Jhumka', category: 'Jhumkas', material: '22K Gold', stone: 'Polki & Pearls', price: 240000, image: 'https://images.unsplash.com/photo-1617038260897-41a1f14a8ca0?auto=format&fit=crop&w=1000&q=85', description: 'Heritage-inspired polki craftsmanship with a contemporary finish.', stock: 5, featured: 1 },
  { name: 'Vanya Leaf Drops', category: 'Earrings', material: '18K Gold', stone: 'Cubic Zirconia', price: 78000, image: 'https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?auto=format&fit=crop&w=1000&q=85', description: 'A sculptural everyday drop with a delicate leaf profile.', stock: 12, featured: 0 }
];

// On a fresh database, create the first admin and the starter catalogue once.
// In deployed environments the admin is only created from a strong ADMIN_PASSWORD; the
// development default is never used there.
let ready;
let adminMissing = false;
function ensureSeeded() {
  ready ??= (async () => {
    const existing = await db.select({ id: admins.id }).from(admins).limit(1);
    if (existing.length) { adminMissing = false; return; }
    if (IS_DEPLOYED && (!ADMIN_PASSWORD || isWeakPassword(ADMIN_PASSWORD, ADMIN_USERNAME))) {
      adminMissing = true;
      console.error('[config] No admin account exists and ADMIN_PASSWORD is missing or too weak, so none was created.',
        ADMIN_PASSWORD ? passwordProblems(ADMIN_PASSWORD, ADMIN_USERNAME).join(' ') : '');
      ready = undefined; // re-check on the next request once the variable is set
      return;
    }
    const inserted = await db.insert(admins)
      .values({ username: ADMIN_USERNAME, passwordHash: await bcrypt.hash(ADMIN_PASSWORD, BCRYPT_ROUNDS), mustChangePassword: isWeakPassword(ADMIN_PASSWORD, ADMIN_USERNAME) })
      .onConflictDoNothing().returning();
    if (inserted.length) await db.insert(products).values(seedProducts);
  })().catch(err => { ready = undefined; throw err; });
  return ready;
}

const toAdmin = a => ({ id:a.id, username:a.username, password_hash:a.passwordHash, mustChangePassword:a.mustChangePassword, passwordChangedAt:a.passwordChangedAt });
const toProduct = r => r && ({ id:r.id, name:r.name, category:r.category, material:r.material, stone:r.stone, price:r.price, image:r.image, description:r.description, stock:r.stock, featured:r.featured, created_at:r.createdAt, updated_at:r.updatedAt });
const toEnquiry = r => r && ({ id:r.id, name:r.name, phone:r.phone, email:r.email, message:r.message, status:r.status, created_at:r.createdAt });
const productFields = p => ({ name:p.name, category:p.category, material:p.material||'', stone:p.stone||'', price:Number(p.price)||0, image:p.image||'', description:p.description||'', stock:Number(p.stock)||0, featured:p.featured?1:0 });
const toId = id => { const n = Number(id); return Number.isInteger(n) && n > 0 ? n : null; };

export const store = {
  async findAdmin(username) {
    await ensureSeeded();
    if (adminMissing) throw new AdminNotConfiguredError('Admin account is not configured');
    const [a] = await db.select().from(admins).where(eq(admins.username, String(username||'').trim()));
    return a ? toAdmin(a) : null;
  },
  async getAdminById(id) {
    const [a] = await db.select().from(admins).where(eq(admins.id, id));
    return a ? toAdmin(a) : null;
  },
  async setMustChangePassword(id, value) {
    await db.update(admins).set({ mustChangePassword: value }).where(eq(admins.id, id));
  },
  // Stores the new hash and revokes every session except `keepSessionId`.
  async updateAdminPassword(id, passwordHash, keepSessionId) {
    await db.update(admins).set({ passwordHash, mustChangePassword: false, passwordChangedAt: new Date() }).where(eq(admins.id, id));
    await this.revokeSessions(id, { exceptId: keepSessionId });
  },

  // ---- Sessions ----
  async createSession({ tokenHash, adminId, userAgent, ip, maxAgeSeconds }) {
    // Housekeeping: drop sessions that ended more than a day ago.
    await db.delete(adminSessions).where(or(
      lt(adminSessions.expiresAt, sql`now() - interval '1 day'`),
      lt(adminSessions.revokedAt, sql`now() - interval '1 day'`)
    ));
    const [row] = await db.insert(adminSessions).values({
      tokenHash, adminId, userAgent, ip,
      expiresAt: sql`now() + make_interval(secs => ${maxAgeSeconds})`
    }).returning({ id: adminSessions.id });
    return row;
  },
  async findActiveSession(tokenHash, idleSeconds) {
    const [row] = await db.select({
      id: adminSessions.id, adminId: adminSessions.adminId, lastSeenAt: adminSessions.lastSeenAt,
      username: admins.username, mustChangePassword: admins.mustChangePassword
    }).from(adminSessions).innerJoin(admins, eq(admins.id, adminSessions.adminId)).where(and(
      eq(adminSessions.tokenHash, tokenHash),
      isNull(adminSessions.revokedAt),
      gt(adminSessions.expiresAt, sql`now()`),
      gt(adminSessions.lastSeenAt, sql`now() - make_interval(secs => ${idleSeconds})`)
    ));
    if (!row) return null;
    // Refresh the idle timer at most once a minute.
    await db.update(adminSessions).set({ lastSeenAt: sql`now()` })
      .where(and(eq(adminSessions.id, row.id), lt(adminSessions.lastSeenAt, sql`now() - interval '1 minute'`)));
    return row;
  },
  async listSessions(adminId) {
    return db.select({
      id: adminSessions.id, userAgent: adminSessions.userAgent, ip: adminSessions.ip,
      createdAt: adminSessions.createdAt, lastSeenAt: adminSessions.lastSeenAt, expiresAt: adminSessions.expiresAt
    }).from(adminSessions).where(and(
      eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt), gt(adminSessions.expiresAt, sql`now()`)
    )).orderBy(desc(adminSessions.lastSeenAt));
  },
  async revokeSession(adminId, sessionId) {
    const rows = await db.update(adminSessions).set({ revokedAt: sql`now()` })
      .where(and(eq(adminSessions.id, sessionId), eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)))
      .returning({ id: adminSessions.id });
    return rows.length > 0;
  },
  async revokeSessionByHash(tokenHash) {
    await db.update(adminSessions).set({ revokedAt: sql`now()` })
      .where(and(eq(adminSessions.tokenHash, tokenHash), isNull(adminSessions.revokedAt)));
  },
  async revokeSessions(adminId, { exceptId } = {}) {
    const conds = [eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)];
    if (exceptId) conds.push(ne(adminSessions.id, exceptId));
    const rows = await db.update(adminSessions).set({ revokedAt: sql`now()` }).where(and(...conds)).returning({ id: adminSessions.id });
    return rows.length;
  },

  // ---- Login rate limiting ----
  // Returns the latest lock expiry (as a Date) among the keys, or null when none is locked.
  async getLockout(keys) {
    const rows = await db.select({ lockedUntil: loginAttempts.lockedUntil }).from(loginAttempts)
      .where(and(inArray(loginAttempts.key, keys), gt(loginAttempts.lockedUntil, sql`now()`)));
    if (!rows.length) return null;
    return new Date(Math.max(...rows.map(r => new Date(r.lockedUntil).getTime())));
  },
  // Counts a failure for each rule; locks a key once it reaches its limit within the window.
  async recordLoginFailure(rules) {
    for (const { key, max, windowSeconds, lockSeconds } of rules) {
      const expired = sql`${loginAttempts.windowStart} < now() - make_interval(secs => ${windowSeconds})`;
      const [row] = await db.insert(loginAttempts).values({ key, failures: 1 })
        .onConflictDoUpdate({ target: loginAttempts.key, set: {
          failures: sql`case when ${expired} then 1 else ${loginAttempts.failures} + 1 end`,
          windowStart: sql`case when ${expired} then now() else ${loginAttempts.windowStart} end`
        } }).returning({ failures: loginAttempts.failures });
      if (row && row.failures >= max) {
        await db.update(loginAttempts).set({ lockedUntil: sql`now() + make_interval(secs => ${lockSeconds})`, failures: 0, windowStart: sql`now()` })
          .where(eq(loginAttempts.key, key));
      }
    }
    // Housekeeping: forget stale counters.
    await db.delete(loginAttempts).where(and(
      lt(loginAttempts.windowStart, sql`now() - interval '1 day'`),
      or(isNull(loginAttempts.lockedUntil), lt(loginAttempts.lockedUntil, sql`now()`))
    ));
  },
  async clearLoginFailures(keys) {
    await db.delete(loginAttempts).where(inArray(loginAttempts.key, keys));
  },
  async getProducts() {
    await ensureSeeded();
    return (await db.select().from(products).orderBy(desc(products.featured), desc(products.id))).map(toProduct);
  },
  async getProduct(id) {
    await ensureSeeded(); const n = toId(id); if (!n) return null;
    const [p] = await db.select().from(products).where(eq(products.id, n)); return toProduct(p) || null;
  },
  async createProduct(p) {
    await ensureSeeded();
    const [item] = await db.insert(products).values(productFields(p)).returning(); return toProduct(item);
  },
  async updateProduct(id, p) {
    const n = toId(id); if (!n) return null;
    const [item] = await db.update(products).set({ ...productFields(p), updatedAt:new Date() }).where(eq(products.id, n)).returning();
    return toProduct(item) || null;
  },
  async deleteProduct(id) {
    const n = toId(id); if (!n) return false;
    return (await db.delete(products).where(eq(products.id, n)).returning({ id:products.id })).length > 0;
  },
  async createEnquiry({name,phone,email,message}) {
    const [item] = await db.insert(enquiries).values({ name, phone, email:email||'', message:message||'' }).returning(); return toEnquiry(item);
  },
  async getEnquiries() { return (await db.select().from(enquiries).orderBy(desc(enquiries.createdAt), desc(enquiries.id))).map(toEnquiry); },
  async updateEnquiryStatus(id,status) {
    const n = toId(id); if (!n) return null;
    const [item] = await db.update(enquiries).set({ status }).where(eq(enquiries.id, n)).returning(); return toEnquiry(item) || null;
  }
};
