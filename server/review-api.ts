import type { Context, Hono } from "hono";
import { ensureManualProofColumns } from "@/lib/manual-proof";
import { PaymentFlowService } from "./payment/flow-service";
import { paymentRepository } from "./payment/repository";

// 受限审核接口：供外部审核助手（小莫）实时盯手动扫码付款的待审订单。
// 令牌明文不进仓库；服务端只存 SHA256 哈希（wrangler vars REVIEW_TOKEN_SHA256，
// 或 Cloudflare secret REVIEW_TOKEN 明文，二选一）。校验失败一律 401。

type Bindings = Record<string, unknown> & { DB: D1Database };
type Ctx = Context<{ Bindings: Bindings }>;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function presentedToken(context: Ctx): string {
  const header = context.req.header("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

async function authorized(context: Ctx): Promise<boolean> {
  const token = presentedToken(context);
  if (!token) return false;
  const plain = context.env.REVIEW_TOKEN;
  if (typeof plain === "string" && plain) return timingSafeEqual(token, plain);
  const expectedHash = context.env.REVIEW_TOKEN_SHA256;
  if (typeof expectedHash !== "string" || !expectedHash) return false;
  return timingSafeEqual(await sha256Hex(token), expectedHash.toLowerCase());
}

function unauthorized(context: Ctx) {
  return context.json({ ok: false, error: "UNAUTHORIZED" }, 401, { "Cache-Control": "no-store" });
}

export function registerReviewRoutes(app: Hono<{ Bindings: Bindings }>) {
  app.get("/api/review/pending", async (context) => {
    if (!(await authorized(context))) return unauthorized(context);
    await ensureManualProofColumns(context.env.DB);
    const rows = await context.env.DB.prepare(
      "SELECT id, orderNo, productNameSnapshot AS productName, productSkuNameSnapshot AS skuName, quantity, amount, baseAmount, currency, seller, paymentChannel, status, paymentStatus, manualProofStatus, manualProofImage, manualProofAt, createdAt FROM `order` WHERE paymentProvider='MANUAL_QR' AND manualProofStatus='PENDING_REVIEW' ORDER BY manualProofAt ASC, id ASC LIMIT 50",
    ).all<Record<string, unknown>>();
    const orders = rows.results.map((r) => ({
      orderId: r.id,
      orderNo: r.orderNo,
      productName: r.productName,
      skuName: r.skuName,
      quantity: r.quantity,
      amount: Number(r.baseAmount ?? r.amount ?? 0) / 100,
      currency: r.currency ?? "CNY",
      seller: r.seller ?? null,
      paymentChannel: r.paymentChannel,
      status: r.status,
      paymentStatus: r.paymentStatus,
      proofStatus: r.manualProofStatus,
      proofImage: r.manualProofImage,
      proofAt: r.manualProofAt ? new Date(Number(r.manualProofAt)).toISOString() : null,
      createdAt: r.createdAt ? new Date(Number(r.createdAt)).toISOString() : null,
    }));
    return context.json({ ok: true, count: orders.length, orders }, 200, { "Cache-Control": "no-store" });
  });

  const review = (approve: boolean) => async (context: Ctx) => {
    if (!(await authorized(context))) return unauthorized(context);
    let body: { orderNo?: unknown; note?: unknown } = {};
    try { body = await context.req.json(); } catch { /* empty */ }
    const orderNo = typeof body.orderNo === "string" ? body.orderNo.trim() : "";
    if (!orderNo) return context.json({ ok: false, error: "ORDER_NO_REQUIRED" }, 400);
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) || null : null;
    await ensureManualProofColumns(context.env.DB);
    const record = await context.env.DB.prepare(
      "SELECT id, orderNo, status, paymentStatus, paymentProvider, manualProofStatus FROM `order` WHERE orderNo = ? LIMIT 1",
    ).bind(orderNo).first<{ id: number; orderNo: string; status: string; paymentStatus: string; paymentProvider: string; manualProofStatus: string }>();
    if (!record) return context.json({ ok: false, error: "ORDER_NOT_FOUND" }, 404);
    if (record.paymentProvider !== "MANUAL_QR" || record.manualProofStatus !== "PENDING_REVIEW") {
      return context.json({ ok: false, error: "NOT_PENDING_REVIEW", proofStatus: record.manualProofStatus }, 409);
    }
    if (record.status !== "PENDING" || record.paymentStatus !== "UNPAID") {
      return context.json({ ok: false, error: "ORDER_NOT_PAYABLE" }, 409);
    }
    const now = Date.now();
    if (!approve) {
      await context.env.DB.prepare("UPDATE `order` SET manualProofStatus='REJECTED', manualProofNote=?, updatedAt=? WHERE id=? AND manualProofStatus='PENDING_REVIEW'")
        .bind(note, now, record.id).run();
      return context.json({ ok: true, orderNo, proofStatus: "REJECTED" });
    }
    await context.env.DB.prepare("UPDATE `order` SET manualProofStatus='APPROVED', manualProofNote=?, updatedAt=? WHERE id=? AND manualProofStatus='PENDING_REVIEW'")
      .bind(note, now, record.id).run();
    const attempt = await paymentRepository(context.env.DB).latestAttempt(record.id);
    const outcome = await new PaymentFlowService(context.env.DB, context.env).confirm(record.orderNo, "MANUAL_PROOF_APPROVED", undefined, attempt?.id);
    if (outcome === "NOT_PAYABLE" || outcome === "PAYMENT_EXCEPTION") {
      return context.json({ ok: false, error: "ORDER_PAYMENT_EXCEPTION", outcome }, 409);
    }
    return context.json({ ok: true, orderNo, proofStatus: "APPROVED", outcome });
  };

  app.post("/api/review/approve", review(true));
  app.post("/api/review/reject", review(false));
}
