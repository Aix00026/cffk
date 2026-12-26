import { and, desc, eq, isNull } from "drizzle-orm";
import { getContext } from "telefunc";
import { createDrizzleDb } from "@/database/drizzle";
import { order } from "@/database/drizzle/schema";
import { appError } from "@/lib/app-error";
import { formatMinor, isCurrencyCode } from "@/lib/money";
import { PaymentFlowService } from "@/server/payment/flow-service";
import { enforceOrderRequestRateLimit } from "@/server/order/rate-limit";
import { telefuncAction } from "@/server/telefunc-action";
import { requireUser, type TelefuncContext } from "@/server/telefunc-context";
import { normalizeOrderEmail } from "@/lib/local-orders";
import { ensureManualProofColumns, validateProofImage } from "@/lib/manual-proof";


export type PublicOrder = NonNullable<Awaited<ReturnType<PaymentFlowService["query"]>>>;

export type AccountOrderSummary = {
  orderNo: string;
  productName: string;
  skuName: string | null;
  amount: string;
  currency: string;
  status: PublicOrder["status"];
  paymentStatus: PublicOrder["paymentStatus"];
  deliveryStatus: PublicOrder["deliveryStatus"];
  createdAt: Date;
};

export type AccountOrderList = {
  orders: AccountOrderSummary[];
  truncated: boolean;
};

async function internalOnListAccountOrders(): Promise<AccountOrderList> {
  const { database, user } = requireUser();
  const records = await createDrizzleDb(database).select({
    orderNo: order.orderNo,
    productName: order.productNameSnapshot,
    skuName: order.productSkuNameSnapshot,
    amount: order.amount,
    currency: order.currency,
    status: order.status,
    paymentStatus: order.paymentStatus,
    deliveryStatus: order.deliveryStatus,
    createdAt: order.createdAt,
  }).from(order)
    .where(eq(order.ownerUserId, user.id))
    .orderBy(desc(order.createdAt), desc(order.id))
    .limit(51);

  return {
    orders: records.slice(0, 50).map(record => ({
      ...record,
      skuName: record.skuName?.trim() || null,
      amount: formatMinor(record.amount, isCurrencyCode(record.currency) ? record.currency : "CNY"),
    })),
    truncated: records.length > 50,
  };
}

async function internalOnResumeOrderPayment(input: {
  orderNo: string;
  email?: string;
}) {
  const context = getContext<TelefuncContext>();
  if (!context.env?.DB) appError("DATABASE_UNAVAILABLE");
  const userId = context.user?.id ?? null;
  await enforceOrderRequestRateLimit(context.env.DB, {
    action: "RESUME",
    userId,
    clientIp: context.clientIp,
  });

  return new PaymentFlowService(context.env.DB, context.env).resume(input.orderNo, userId, input.email, context.locale, context.clientIp);
}

async function internalOnQueryOrder(input: {
  orderNo: string;
  email?: string;
}): Promise<PublicOrder | null> {
  const context = getContext<TelefuncContext>();
  if (!context.env?.DB) appError("DATABASE_UNAVAILABLE");
  const userId = context.user?.id ?? null;
  await enforceOrderRequestRateLimit(context.env.DB, {
    action: "QUERY",
    userId,
    clientIp: context.clientIp,
  });

  const waitUntil = typeof context.ctx?.waitUntil === "function"
    ? (promise: Promise<unknown>) => context.ctx!.waitUntil(promise)
    : undefined;
  return new PaymentFlowService(context.env.DB, context.env, waitUntil).query(input.orderNo, userId, input.email);
}

async function internalOnSubmitManualProof(input: { orderNo: string; email?: string; imageDataUrl: string }) {
  const context = getContext<TelefuncContext>();
  if (!context.env?.DB) appError("DATABASE_UNAVAILABLE");
  const database = context.env.DB;
  const userId = context.user?.id ?? null;
  await enforceOrderRequestRateLimit(database, { action: "SUBMIT_PROOF", userId, clientIp: context.clientIp });
  const image = validateProofImage(input?.imageDataUrl);
  if (!image) appError("MANUAL_PROOF_IMAGE_INVALID");
  const orderNo = String(input?.orderNo ?? "").trim();
  const email = normalizeOrderEmail(input?.email ?? "");
  const access = email
    ? and(isNull(order.ownerUserId), eq(order.contactType, "EMAIL"), eq(order.contactEmailNormalized, email))
    : userId ? eq(order.ownerUserId, userId) : null;
  if (!orderNo || !access) appError("ORDER_NOT_FOUND");
  await ensureManualProofColumns(database);
  const db = createDrizzleDb(database);
  const [record] = await db.select({ id: order.id, status: order.status, paymentStatus: order.paymentStatus, paymentProvider: order.paymentProvider })
    .from(order).where(and(eq(order.orderNo, orderNo), access)).limit(1);
  if (!record) appError("ORDER_NOT_FOUND");
  if (record.paymentProvider !== "MANUAL_QR") appError("MANUAL_PROOF_NOT_SUPPORTED");
  if (record.status !== "PENDING" || record.paymentStatus !== "UNPAID") appError("ORDER_NOT_PAYABLE");
  const now = new Date();
  await db.update(order).set({ manualProofImage: image, manualProofStatus: "PENDING_REVIEW", manualProofNote: null, manualProofAt: now, updatedAt: now }).where(eq(order.id, record.id));
  return { orderNo, proofStatus: "PENDING_REVIEW" as const };
}

export const onSubmitManualProof = telefuncAction(internalOnSubmitManualProof);
export const onListAccountOrders = telefuncAction(internalOnListAccountOrders);
export const onResumeOrderPayment = telefuncAction(internalOnResumeOrderPayment);
export const onQueryOrder = telefuncAction(internalOnQueryOrder);
