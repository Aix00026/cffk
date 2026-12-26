<template>
  <div class="grid w-full justify-items-center gap-4 text-center">
    <div class="w-full rounded-xl border-2 border-primary/35 px-5 py-4">
      <p class="text-sm font-medium">付款备注请填写订单号</p>
      <p class="mt-1 break-all font-mono text-2xl font-bold tracking-wide text-primary sm:text-3xl">{{ orderNo }}</p>
      <Button type="button" variant="outline" size="sm" class="mt-2" @click="copyOrderNo">复制订单号</Button>
      <p class="mt-2 text-sm">应付金额：<span class="font-bold">{{ amount }}</span> 元</p>
    </div>

    <div class="grid w-full gap-4 sm:grid-cols-2">
      <figure class="rounded-xl border p-3">
        <figcaption class="mb-2 font-medium">微信扫码付款</figcaption>
        <img :src="wechatSrc" alt="微信收款码" class="mx-auto w-full max-w-72 rounded-md" />
      </figure>
      <figure class="rounded-xl border p-3">
        <figcaption class="mb-2 font-medium">支付宝扫码付款</figcaption>
        <img :src="alipaySrc" alt="支付宝收款码" class="mx-auto w-full max-w-72 rounded-md" />
      </figure>
    </div>
    <p v-if="manual.instructions" class="text-sm text-muted-foreground">{{ manual.instructions }}</p>

    <Alert v-if="proofStatus === 'PENDING_REVIEW'" class="w-full text-left">
      <AlertTitle>付款截图已提交，等待审核</AlertTitle>
      <AlertDescription>审核通过后自动发卡，请稍后刷新订单查看卡密。如截图有误可重新上传。</AlertDescription>
    </Alert>
    <Alert v-else-if="proofStatus === 'REJECTED'" variant="destructive" class="w-full text-left">
      <AlertTitle>截图审核未通过</AlertTitle>
      <AlertDescription>{{ manual.proofNote || "请重新上传账单详情截图，确保能看清金额、支付成功、支付时间和交易单号，备注填订单号。" }}</AlertDescription>
    </Alert>

    <div class="grid w-full justify-items-center gap-2 border-t pt-4">
      <p class="font-medium">付款后上传账单详情截图</p>
      <p class="max-w-md text-sm leading-6 text-muted-foreground">请上传<strong class="text-foreground">账单详情页</strong>截图，必须能看清四项：<strong class="text-foreground">金额、支付成功状态、支付时间、交易单号</strong>；付款备注请填写订单号。看不清或缺项会被驳回。</p>
      <input ref="fileInput" type="file" accept="image/*" class="hidden" @change="onFile" />
      <Button type="button" :disabled="uploading" @click="fileInput?.click()">{{ uploading ? "上传中..." : proofStatus ? "重新上传账单截图" : "上传账单详情截图" }}</Button>
      <img v-if="preview" :src="preview" alt="付款截图预览" class="max-h-64 rounded-md border" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { toast } from "vue-sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { runTelefunc, userErrorMessage } from "@/lib/telefunc-client";
import { onSubmitManualProof } from "@/server/order/public.telefunc";
import { defaultAlipayQr, defaultWechatQr } from "@/lib/qr-images";

const props = defineProps<{
  orderNo: string;
  amount: string;
  email?: string;
  manual: { alipayQrUrl: string; wechatQrUrl: string; instructions: string; proofStatus: string | null; proofNote: string | null };
}>();
const emit = defineEmits<{ submitted: [] }>();

const fileInput = ref<HTMLInputElement | null>(null);
const uploading = ref(false);
const preview = ref("");
const proofStatus = ref(props.manual.proofStatus);
const wechatSrc = computed(() => props.manual.wechatQrUrl || defaultWechatQr);
const alipaySrc = computed(() => props.manual.alipayQrUrl || defaultAlipayQr);

async function copyOrderNo() {
  try { await navigator.clipboard.writeText(props.orderNo); toast.success("订单号已复制"); }
  catch { toast.info(props.orderNo); }
}

async function compress(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  let quality = 0.82;
  let dataUrl = canvas.toDataURL("image/jpeg", quality);
  while (dataUrl.length > 1_400_000 && quality > 0.4) { quality -= 0.15; dataUrl = canvas.toDataURL("image/jpeg", quality); }
  return dataUrl;
}

async function onFile(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file || uploading.value) return;
  uploading.value = true;
  try {
    const imageDataUrl = await compress(file);
    preview.value = imageDataUrl;
    await runTelefunc(() => onSubmitManualProof({ orderNo: props.orderNo, email: props.email, imageDataUrl }), { notifyError: false });
    proofStatus.value = "PENDING_REVIEW";
    toast.success("截图已提交，等待审核");
    emit("submitted");
  } catch (cause) {
    toast.error(userErrorMessage(cause, "截图上传失败，请重试"));
  } finally {
    uploading.value = false;
    if (fileInput.value) fileInput.value.value = "";
  }
}
</script>
