import { betterAuthHandler, betterAuthSessionMiddleware } from "./better-auth-handler";
import { PaymentCallbackService } from "./payment/callback-service";
import { MAX_PAYMENT_CALLBACK_BYTES, normalizePaymentCallbackPayload } from "./payment/callback-payload";
import { reportUnexpectedRequestError } from "./error-handling";
import { registerMediaRoutes } from "./media/routes";
import { telefuncHandler } from "./telefunc-handler";
import vike from "@vikejs/hono";
import { Hono, type Context } from "hono";
import type { PaymentProviderKind } from "./payment/registry";
import { PaymentLogService } from "./payment/log-service";
import { getTurnstileConfig } from "@/lib/turnstile-config";
import { eq } from "drizzle-orm";
import { createDrizzleDb } from "@/database/drizzle";
import { siteSetting } from "@/database/drizzle/schema";
import { env } from "./env";
import { handleDujiaoSupplierCallback } from "./supplier/callback";
import { ensureSellerColumn, SELLERS } from "@/lib/seller";
import { registerReviewRoutes } from "./review-api";

function getWaitUntil(context: Context): ((promise: Promise<unknown>) => void) | undefined {
  try {
    const executionCtx = context.executionCtx;
    return (promise) => executionCtx.waitUntil(promise);
  } catch {
    return undefined;
  }
}

function getApp() {
  const app = new Hono<{ Bindings: Record<string, unknown> & { DB: D1Database } }>();
  app.onError(async (error, context) => {
    await reportUnexpectedRequestError("hono", error, context.req.raw);
    if (context.req.path.startsWith("/api/payments/")) return context.text("failure", 500);
    if (context.req.path.startsWith("/api/")) return context.json({ code: "INTERNAL_ERROR", message: "接口异常，请稍后重试。", data: null }, 500);
    return context.text("Internal Server Error", 500);
  });
  for (const [provider, path] of [["ALIPAY", "/api/payments/alipay/notify"], ["EPAY", "/api/payments/epay/notify"], ["BEPUSDT", "/api/payments/bepusdt/notify"], ["STRIPE", "/api/payments/stripe/notify"], ["HASHPAY", "/api/payments/hashpay/notify"], ["PERPAY", "/api/payments/perpay/notify"]] as const) {
    const createPaymentCallbackHandler = (useInstance: boolean) => async (context: Context<{ Bindings: Record<string, unknown> & { DB: D1Database } }>) => {
      const contentLength = Number(context.req.header("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_PAYMENT_CALLBACK_BYTES) {
        await new PaymentLogService(context.env.DB).writeBestEffort({ provider, eventType: "NOTIFY", verifyStatus: "FAILED", message: "PAYMENT_CALLBACK_TOO_LARGE" });
        return context.text("failure", 400);
      }
      const rawBodyBytes = provider === "PERPAY" ? new Uint8Array(await context.req.raw.arrayBuffer()) : undefined;
      const rawBody = rawBodyBytes ? new TextDecoder().decode(rawBodyBytes) : await context.req.text();
      let payload: Record<string, string>;
      try {
        payload = normalizePaymentCallbackPayload(context.req.method, context.req.url, rawBody, provider);
      } catch (cause) {
        await new PaymentLogService(context.env.DB).writeBestEffort({ provider, eventType: "NOTIFY", verifyStatus: "FAILED", message: "PAYMENT_CALLBACK_PAYLOAD_INVALID" });
        throw cause;
      }
      const instanceKey = useInstance ? context.req.param("instanceKey") : undefined;
      const result = await new PaymentCallbackService(context.env.DB, context.env, getWaitUntil(context)).handle(provider as PaymentProviderKind, { payload, rawBody, rawBodyBytes, headers: context.req.raw.headers }, instanceKey);
      return context.body(result.body, result.status as 200 | 400, { "content-type": result.contentType });
    };
    if (provider === "ALIPAY" || provider === "EPAY") {
      app.on(["GET", "POST"], path, createPaymentCallbackHandler(false));
      app.on(["GET", "POST"], `${path}/:instanceKey`, createPaymentCallbackHandler(true));
    } else {
      app.post(path, createPaymentCallbackHandler(false));
      app.post(`${path}/:instanceKey`, createPaymentCallbackHandler(true));
    }
  }
  app.post("/api/suppliers/dujiao-next/callback/:accountId", async (context) => handleDujiaoSupplierCallback(context.env.DB, context.req.param("accountId"), context.req.raw));
  registerMediaRoutes(app);
  app.get("/api/security/turnstile", async (context) => {
    const config = getTurnstileConfig(env);
    if (!config.enabled) return context.json({ enabled: false, siteKey: null, checkoutEnabled: false });
    const [record] = await createDrizzleDb(context.env.DB)
      .select({ checkoutEnabled: siteSetting.checkoutTurnstileEnabled })
      .from(siteSetting)
      .where(eq(siteSetting.id, 1))
      .limit(1);
    return context.json({ enabled: true, siteKey: config.siteKey, checkoutEnabled: record?.checkoutEnabled === true });
  });
  // 只读卖家统计：仅五卖家订单数/已付单数/已付金额，不含买家信息与卡密
  app.get("/api/seller-stats", async (context) => {
    await ensureSellerColumn(context.env.DB);
    // 商品说明文案修正（幂等）：手动扫码付款已上线
    await context.env.DB.prepare(
      "UPDATE product_v2 SET description = REPLACE(description, '支付开通中。', '微信/支付宝扫码付款，备注订单号，上传付款截图，审核通过自动发卡。'), purchaseNote = REPLACE(purchaseNote, '支付开通中。', '微信/支付宝扫码付款，备注订单号，上传付款截图，审核通过自动发卡。'), popupNotice = REPLACE(popupNotice, '支付开通中。', '微信/支付宝扫码付款，备注订单号，上传付款截图，审核通过自动发卡。'), manualDeliveryHint = REPLACE(manualDeliveryHint, '支付开通中。', '微信/支付宝扫码付款，备注订单号，上传付款截图，审核通过自动发卡。'), translationsJson = REPLACE(translationsJson, '支付开通中。', '微信/支付宝扫码付款，备注订单号，上传付款截图，审核通过自动发卡。') WHERE description LIKE '%支付开通中%' OR purchaseNote LIKE '%支付开通中%' OR popupNotice LIKE '%支付开通中%' OR manualDeliveryHint LIKE '%支付开通中%' OR translationsJson LIKE '%支付开通中%'",
    ).run();
    const rows = await context.env.DB.prepare(
      "SELECT seller, COUNT(*) AS orders, SUM(CASE WHEN paymentStatus='PAID' THEN 1 ELSE 0 END) AS paidOrders, SUM(CASE WHEN paymentStatus='PAID' THEN baseAmount ELSE 0 END) AS paidMinor FROM `order` WHERE seller IN ('Aix','Bix','Cix','Dix','Eix') GROUP BY seller",
    ).all<{ seller: string; orders: number; paidOrders: number; paidMinor: number }>();
    const bySeller = new Map(rows.results.map((r) => [r.seller, r]));
    const sellers = SELLERS.map((seller) => {
      const r = bySeller.get(seller);
      const paidMinor = Number(r?.paidMinor ?? 0);
      return { seller, orders: Number(r?.orders ?? 0), paidOrders: Number(r?.paidOrders ?? 0), paidAmount: paidMinor / 100 };
    });
    return context.json(
      { sellers, totals: { orders: sellers.reduce((a, s) => a + s.orders, 0), paidOrders: sellers.reduce((a, s) => a + s.paidOrders, 0), paidAmount: sellers.reduce((a, s) => a + s.paidAmount, 0) }, currency: "CNY" },
      200,
      { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
    );
  });
  registerReviewRoutes(app);
  vike(app, [betterAuthSessionMiddleware, betterAuthHandler, telefuncHandler]);
  return app;
}
export const app = getApp();
