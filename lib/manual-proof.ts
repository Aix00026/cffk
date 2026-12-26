export type ManualProofStatus = "PENDING_REVIEW" | "APPROVED" | "REJECTED";

const ensuredDbs = new WeakSet<object>();
/** Runtime self-migration, same pattern as ensureSellerColumn: the deployed
 * database predates these columns and Workers Builds does not run migrations. */
export async function ensureManualProofColumns(database: D1Database) {
  if (ensuredDbs.has(database)) return;
  const rows = await database.prepare("PRAGMA table_info(`order`)").all<{ name: string }>();
  const existing = new Set(rows.results.map((r) => r.name));
  const columns: Array<[string, string]> = [
    ["manualProofImage", "text"],
    ["manualProofStatus", "text"],
    ["manualProofNote", "text"],
    ["manualProofAt", "integer"],
  ];
  for (const [name, type] of columns) {
    if (!existing.has(name)) {
      try { await database.prepare(`ALTER TABLE \`order\` ADD COLUMN ${name} ${type}`).run(); } catch { /* concurrent add */ }
    }
  }
  ensuredDbs.add(database);
}

/** Accepts a data URL image (jpeg/png/webp) up to ~1.1MB of base64 payload. */
export function validateProofImage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length > 1_500_000) return null;
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(value);
  if (!match || match[2]!.length < 100) return null;
  return value;
}
