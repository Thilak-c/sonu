import { NextResponse } from 'next/server';
import { initDb } from '@/lib/mongodb';
import { requestShiprocketPickup, generateShiprocketLabel, generateShiprocketManifest, createShiprocketOrder } from '@/lib/shiprocket';
import { sendMockWhatsAppMessage } from '@/lib/whatsapp';
import { sendOrderStatusEmail } from '@/lib/email';

export const dynamic = 'force-dynamic';

export async function POST(request, context) {
  try {
    const params = await context.params;
    const orderId = params.id;

    if (!orderId) {
      return NextResponse.json({ error: 'Order ID is required' }, { status: 400 });
    }

    const db = await initDb();
    const order = await db.collection('orders').findOne({ orderId });

    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    let shipmentId = order.shiprocket?.shipmentId;
    let srOrderId = order.shiprocket?.orderId;
    const isCancelled = order.shiprocket?.status === 'CANCELLED' || order.fulfillmentStatus === 'cancelled';
    if (!shipmentId || isCancelled) {
      try {
        const srOrder = await createShiprocketOrder(order);
        shipmentId = srOrder.shipment_id;
        srOrderId = srOrder.order_id;
      } catch (srErr) {
        console.error('[Shiprocket Create Order in Request-Pickup Error]:', srErr.message);
        throw srErr;
      }
    }

    // 1. Request pickup from Shiprocket Production
    const pickupResult = await requestShiprocketPickup(shipmentId, null, srOrderId);

    // 2. Generate shipping label PDF link from Shiprocket Production
    const labelResult = await generateShiprocketLabel(shipmentId);

    // 2b. Generate pickup manifest PDF link from Shiprocket Production
    let manifestResult = null;
    try {
      manifestResult = await generateShiprocketManifest(shipmentId, srOrderId);
    } catch (mErr) {
      console.warn(`[Shiprocket Manifest] Warning for #${orderId}:`, mErr.message);
    }

    // 3. Trigger Mock WhatsApp Notification
    const customer = order.customer || {};
    const customerPhone = customer.mobile || order.address?.mobile || '8008439762';
    const customerName = customer.name || `${customer.firstName || ''} ${customer.lastName || ''}`.trim() || 'Valued Runner';

    const waResult = await sendMockWhatsAppMessage({
      phone: customerPhone,
      recipientName: customerName,
      template: 'PICKUP_SCHEDULED',
      orderId,
      courierName: order.shiprocket?.courierName || 'Delhivery Surface Express',
      awbCode: order.shiprocket?.awbCode || 'Pending',
      totalAmount: order.totalAmount,
    });

    // 4. Dispatch Pickup Scheduled Email via Hostinger SMTP
    let emailResult = null;
    if (customer.email) {
      try {
        emailResult = await sendOrderStatusEmail(order, 'PICKUP_SCHEDULED');
      } catch (emErr) {
        console.warn(`[Email Service] Failed sending pickup email for #${orderId}:`, emErr);
      }
    }

    const updateDoc = {
      fulfillmentStatus: 'pickup_scheduled',
      'shiprocket.shipmentId': shipmentId,
      ...(srOrderId ? { 'shiprocket.orderId': srOrderId } : {}),
      'shiprocket.status': 'PICKUP_SCHEDULED',
      'shiprocket.pickupToken': pickupResult.pickupToken,
      'shiprocket.pickupScheduledDate': pickupResult.pickupScheduledDate,
      'shiprocket.pickupScheduledAt': new Date(),
      'shiprocket.pickupExceptionReason': null,
      'shiprocket.labelUrl': labelResult?.labelUrl || order.shiprocket?.labelUrl || null,
      'shiprocket.manifestUrl': manifestResult?.manifestUrl || order.shiprocket?.manifestUrl || null,
      ...(order.shiprocket?.awbCode && !order.trackingNumber
        ? { trackingNumber: order.shiprocket.awbCode }
        : {}),
      updatedAt: new Date(),
    };

    const pushOps = { whatsappLogs: waResult };
    if (emailResult) {
      pushOps.emailLogs = {
        type: 'PICKUP_SCHEDULED',
        sentAt: new Date(),
        to: customer.email,
        pickupToken: pickupResult.pickupToken,
        success: emailResult.success !== false,
      };
    }

    await db.collection('orders').updateOne(
      { orderId },
      {
        $set: updateDoc,
        $push: pushOps,
      }
    );

    const updatedOrder = await db.collection('orders').findOne({ orderId });

    return NextResponse.json({
      success: true,
      message: 'Shiprocket pickup scheduled successfully & Email notification sent',
      pickupToken: pickupResult.pickupToken,
      pickupDate: pickupResult.pickupScheduledDate,
      labelUrl: labelResult?.labelUrl,
      whatsapp: waResult,
      email: emailResult,
      order: updatedOrder,
    });
  } catch (error) {
    console.error('[Request Pickup API Error]:', error);
    return NextResponse.json(
      { error: 'Failed to schedule pickup', details: error.message },
      { status: 500 }
    );
  }
}
