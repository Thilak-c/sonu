import { NextResponse } from 'next/server';
import { initDb } from '@/lib/mongodb';
import {
  createShiprocketOrder,
  assignShiprocketAWB,
  requestShiprocketPickup,
  generateShiprocketLabel,
  generateShiprocketManifest,
} from '@/lib/shiprocket';
import { sendMockWhatsAppMessage } from '@/lib/whatsapp';
import { sendShippingNotificationEmail } from '@/lib/email';

export const dynamic = 'force-dynamic';

/**
 * 1-Click Dispatch Pipeline:
 * 1. Ensures Shiprocket order exists
 * 2. Assigns cheapest Surface courier AWB using exact volume & weight
 * 3. Schedules courier pickup (today, or tomorrow if cutoff passed)
 * 4. Generates Shipping Label PDF & Pickup Manifest PDF
 * 5. Notifies customer & updates MongoDB cleanly
 */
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

    const customer = order.customer || {};
    const customerPhone = customer.mobile || order.address?.mobile || '';
    const customerName = customer.name || `${customer.firstName || ''} ${customer.lastName || ''}`.trim() || 'Customer';
    const isCod = order.payment?.method === 'partial_cod' || order.payment?.method === 'full_cod' || order.payment?.method === 'cod';

    // 1. Ensure Shiprocket Order & Shipment exist
    let shipmentId = order.shiprocket?.shipmentId;
    let srOrderId = order.shiprocket?.orderId;
    const isCancelled = order.shiprocket?.status === 'CANCELLED' || order.shiprocket?.status === 'CANCELED' || order.fulfillmentStatus === 'cancelled';

    if (!shipmentId || isCancelled) {
      const srOrder = await createShiprocketOrder(order);
      shipmentId = srOrder.shipment_id;
      srOrderId = srOrder.order_id;
    }

    // 2. Assign Cheapest Surface Courier AWB (unless already assigned on active shipment)
    let awbResult = null;
    if (order.shiprocket?.awbCode && !isCancelled) {
      awbResult = {
        awbCode: order.shiprocket.awbCode,
        courierName: order.shiprocket.courierName,
        courierCompanyId: order.shiprocket.courierCompanyId,
        routingCode: order.shiprocket.routingCode,
        rate: order.shiprocket.rate || order.shiprocket.deliveryPrice || null,
        freightCharge: order.shiprocket.freightCharge || null,
        codCharges: order.shiprocket.codCharges || null,
        chargeWeight: order.shiprocket.chargeWeight || null,
        volumetricWeight: order.shiprocket.volumetricWeight || null,
        dimensions: order.shiprocket.dimensions || null,
        etd: order.shiprocket.etd || null,
      };
    } else {
      awbResult = await assignShiprocketAWB(shipmentId, null, {
        ...order,
        shiprocket: { ...(order.shiprocket || {}), orderId: srOrderId },
        deliveryPincode: customer.address?.pincode || order.address?.pincode,
        isCod: isCod ? 1 : 0,
      });
    }

    // 3. Request Pickup (today, or auto-fallback tomorrow)
    const pickupResult = await requestShiprocketPickup(shipmentId, null, srOrderId);

    // 4. Generate Label PDF & Manifest PDF in parallel
    const [labelSettled, manifestSettled] = await Promise.allSettled([
      generateShiprocketLabel(shipmentId),
      generateShiprocketManifest(shipmentId, srOrderId),
    ]);

    const labelUrl = labelSettled.status === 'fulfilled' ? labelSettled.value?.labelUrl || null : null;
    const manifestUrl = manifestSettled.status === 'fulfilled' ? manifestSettled.value?.manifestUrl || null : null;

    // 5. Customer Notifications (non-blocking if SMTP/WA fails)
    let waResult = null;
    if (customerPhone) {
      try {
        waResult = await sendMockWhatsAppMessage({
          phone: customerPhone,
          recipientName: customerName,
          template: 'READY_TO_SHIP',
          orderId,
          courierName: awbResult.courierName,
          awbCode: awbResult.awbCode,
          totalAmount: order.totalAmount,
        });
      } catch (_) {}
    }

    let emailResult = null;
    if (customer.email) {
      try {
        emailResult = await sendShippingNotificationEmail(order, awbResult.awbCode, awbResult.courierName);
      } catch (emErr) {
        console.warn(`[1-Click Dispatch] Email warning for #${orderId}:`, emErr.message);
      }
    }

    const updateDoc = {
      fulfillmentStatus: 'pickup_scheduled',
      trackingNumber: awbResult.awbCode,
      'shiprocket.orderId': srOrderId,
      'shiprocket.shipmentId': shipmentId,
      'shiprocket.status': 'PICKUP SCHEDULED',
      'shiprocket.currentStatus': 'PICKUP SCHEDULED',
      'shiprocket.awbCode': awbResult.awbCode,
      'shiprocket.courierName': awbResult.courierName,
      'shiprocket.courierCompanyId': awbResult.courierCompanyId,
      'shiprocket.routingCode': awbResult.routingCode || null,
      ...(awbResult.rate ? { 'shiprocket.rate': awbResult.rate, 'shiprocket.deliveryPrice': awbResult.rate } : {}),
      ...(awbResult.freightCharge ? { 'shiprocket.freightCharge': awbResult.freightCharge } : {}),
      ...(awbResult.codCharges ? { 'shiprocket.codCharges': awbResult.codCharges } : {}),
      ...(awbResult.chargeWeight ? { 'shiprocket.chargeWeight': awbResult.chargeWeight } : {}),
      ...(awbResult.volumetricWeight ? { 'shiprocket.volumetricWeight': awbResult.volumetricWeight } : {}),
      ...(awbResult.dimensions ? { 'shiprocket.dimensions': awbResult.dimensions } : {}),
      ...(awbResult.etd ? { 'shiprocket.etd': awbResult.etd } : {}),
      'shiprocket.pickupToken': pickupResult.pickupToken,
      'shiprocket.pickupScheduledDate': pickupResult.pickupScheduledDate,
      'shiprocket.pickupDate': pickupResult.pickupScheduledDate,
      'shiprocket.pickupScheduledAt': new Date(),
      'shiprocket.pickupExceptionReason': null,
      ...(labelUrl ? { 'shiprocket.labelUrl': labelUrl } : {}),
      ...(manifestUrl ? { 'shiprocket.manifestUrl': manifestUrl } : {}),
      'shiprocket.lastSyncedAt': new Date(),
      'shiprocket.isSimulated': false,
      updatedAt: new Date(),
    };

    const pushOps = {
      timeline: {
        status: 'pickup_scheduled',
        title: 'Dispatched via Cheapest Surface Courier',
        description: `Assigned ${awbResult.courierName} (AWB: ${awbResult.awbCode}${awbResult.rate ? `, ₹${awbResult.rate}` : ''}). Pickup scheduled for ${pickupResult.pickupScheduledDate}.`,
        timestamp: new Date(),
      },
    };
    if (waResult) pushOps.whatsappLogs = waResult;
    if (emailResult) {
      pushOps.emailLogs = {
        type: 'DISPATCHED',
        sentAt: new Date(),
        to: customer.email,
        awbCode: awbResult.awbCode,
        courier: awbResult.courierName,
        success: emailResult.success !== false,
      };
    }

    await db.collection('orders').updateOne(
      { orderId },
      { $set: updateDoc, $push: pushOps }
    );

    const updatedOrder = await db.collection('orders').findOne({ orderId });

    return NextResponse.json({
      success: true,
      message: `Dispatched with ${awbResult.courierName} (${awbResult.rate ? `₹${awbResult.rate}` : 'Surface'}) — Pickup scheduled for ${pickupResult.pickupScheduledDate}`,
      awbCode: awbResult.awbCode,
      courierName: awbResult.courierName,
      rate: awbResult.rate,
      pickupDate: pickupResult.pickupScheduledDate,
      pickupToken: pickupResult.pickupToken,
      labelUrl,
      manifestUrl,
      order: updatedOrder,
    });
  } catch (error) {
    console.error('[1-Click Dispatch API Error]:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to dispatch order' },
      { status: 500 }
    );
  }
}
