import { NextResponse } from 'next/server';
import { initDb } from '@/lib/mongodb';
import { verifyWebhookSignature, getRazorpayCredentials, captureRazorpayPayment } from '@/lib/razorpay';
import { confirmOrderFromRazorpay } from '@/lib/order-confirmation';

export const dynamic = 'force-dynamic';

export async function POST(request) {
  try {
    const rawBody = await request.text();
    const signature = request.headers.get('x-razorpay-signature');

    const envSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    let keySecret = '';
    let credsMode = 'live';
    try {
      const creds = getRazorpayCredentials();
      keySecret = creds.keySecret;
      credsMode = creds.mode;
    } catch (e) {
      // Fallback
    }

    const candidateSecrets = [envSecret, keySecret].filter(Boolean);

    // 1. Strict Cryptographic Signature Verification
    if (!signature) {
      console.warn('[Razorpay Webhook] Request received without x-razorpay-signature header');
      return NextResponse.json({ error: 'Missing x-razorpay-signature header' }, { status: 400 });
    }
    if (candidateSecrets.length > 0) {
      const isValid = candidateSecrets.some((sec) => verifyWebhookSignature(rawBody, signature, sec));
      if (!isValid) {
        console.warn('[Razorpay Webhook] Invalid signature received from IP');
        return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 400 });
      }
    }

    const event = JSON.parse(rawBody);
    const eventName = event.event;
    const db = await initDb();

    console.log(`[Razorpay Webhook Received] Event: ${eventName} (ID: ${event.id || 'N/A'})`);

    // 2. Persist Webhook Event in Audit Collection
    try {
      await db.collection('razorpay_webhook_logs').insertOne({
        eventId: event.id || `evt_${Date.now()}`,
        event: eventName,
        createdAt: new Date(),
        accountId: event.account_id || null,
        payload: {
          paymentId: event.payload?.payment?.entity?.id || null,
          orderId: event.payload?.payment?.entity?.order_id || event.payload?.order?.entity?.id || null,
          amount: event.payload?.payment?.entity?.amount ? event.payload.payment.entity.amount / 100 : null,
          method: event.payload?.payment?.entity?.method || null,
          status: event.payload?.payment?.entity?.status || null,
          error: event.payload?.payment?.entity?.error_description || null,
        },
      });
    } catch (logErr) {
      console.warn('[Razorpay Webhook] Failed to log raw event to DB:', logErr.message);
    }

    // 3. Process Specific Webhook Events
    if (eventName === 'payment.captured' || eventName === 'order.paid') {
      const paymentEntity = event.payload?.payment?.entity;
      const orderEntity = event.payload?.order?.entity;
      const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id;
      const razorpayPaymentId = paymentEntity?.id;
      const amountCollected = paymentEntity?.amount ? paymentEntity.amount / 100 : null;

      if (razorpayOrderId) {
        const existingOrder = await db.collection('orders').findOne({
          $or: [
            { razorpayOrderId },
            { 'payment.razorpayOrderId': razorpayOrderId },
          ],
        });

        if (existingOrder && paymentEntity) {
          paymentEntity.gatewayMode = paymentEntity.gatewayMode || existingOrder.payment?.gatewayMode || credsMode;
          const result = await confirmOrderFromRazorpay({
            db,
            order: existingOrder,
            paymentEntity,
            eventSource: 'WEBHOOK_PAYMENT_CAPTURED',
            note: `Payment verified and recorded via Razorpay Webhook [${eventName}]`,
          });

          console.log(
            `[Razorpay Webhook] Order ${existingOrder.orderId} synced with payment ${razorpayPaymentId}. Confirmed: ${result.confirmed}`
          );
        } else {
          console.warn(`[Razorpay Webhook] Received ${eventName} for unknown Razorpay Order ID: ${razorpayOrderId}`);
        }
      }
    } else if (eventName === 'payment.failed') {
      const paymentEntity = event.payload?.payment?.entity;
      const razorpayOrderId = paymentEntity?.order_id;
      const razorpayPaymentId = paymentEntity?.id;
      const failureReason = paymentEntity?.error_description || paymentEntity?.error_reason || 'Payment failed';

      if (razorpayOrderId) {
        await db.collection('orders').updateOne(
          {
            $or: [
              { razorpayOrderId },
              { 'payment.razorpayOrderId': razorpayOrderId },
            ],
          },
          {
            $set: {
              'payment.status': 'PAYMENT_FAILED',
              'payment.failureReason': failureReason,
              updatedAt: new Date(),
            },
            $push: {
              paymentHistory: {
                event: 'WEBHOOK_PAYMENT_FAILED',
                status: 'PAYMENT_FAILED',
                razorpayPaymentId,
                razorpayOrderId,
                reason: failureReason,
                timestamp: new Date(),
                note: `Gateway reported transaction decline: ${failureReason}`,
              },
            },
          }
        );
        console.log(`[Razorpay Webhook] Recorded failure for order with Razorpay Order ID ${razorpayOrderId}: ${failureReason}`);
      }
    } else if (eventName === 'payment.authorized') {
      // Auto-capture authorized payments
      const paymentEntity = event.payload?.payment?.entity;
      if (paymentEntity?.id && paymentEntity?.status === 'authorized') {
        try {
          await captureRazorpayPayment(paymentEntity.id, paymentEntity.amount, paymentEntity.currency);
          console.log(`[Razorpay Webhook] Auto-captured authorized payment ${paymentEntity.id}`);
        } catch (capErr) {
          console.error(`[Razorpay Webhook] Auto-capture failed for ${paymentEntity.id}:`, capErr.message);
        }
      }
    }

    return NextResponse.json({ success: true, event: eventName, processedAt: new Date() });
  } catch (error) {
    console.error('[Razorpay Webhook Error]:', error);
    return NextResponse.json(
      { error: error.message || 'Webhook processing failed' },
      { status: 500 }
    );
  }
}
