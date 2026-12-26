export const SELLERS = ["Aix", "Bix", "Cix", "Dix", "Eix"] as const;
export type Seller = (typeof SELLERS)[number];
export function normalizeSeller(value: unknown): Seller | null {
  if (typeof value !== "string") return null;
  const found = SELLERS.find((s) => s.toLowerCase() === value.trim().toLowerCase());
  return found ?? null;
}
const ensuredDbs = new WeakSet<object>();
export async function ensureSellerColumn(database: D1Database) {
  if (ensuredDbs.has(database)) return;
  const rows = await database.prepare("PRAGMA table_info(`order`)").all<{ name: string }>();
  if (!rows.results.some((r) => r.name === "seller")) {
    try { await database.prepare("ALTER TABLE `order` ADD COLUMN seller text").run(); } catch { /* concurrent add */ }
  }
  ensuredDbs.add(database);
}
