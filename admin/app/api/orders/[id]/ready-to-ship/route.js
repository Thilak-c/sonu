import { NextResponse } from 'next/server';
import { initDb } from '@/lib/mongodb';
import { assignShiprocketAWB, createShiprocketOrder } from '@/lib/shiprocket';
import { sendMockWhatsAppMessage } from '@/lib/whatsapp';
import { sendShippingNotificationEmail } from '@/lib/email';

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
        console.error('[Shiprocket Create Order in Ready-To-Ship Error]:', srErr.message);
        throw srErr;
      }
    }

    // Trigger WhatsApp notification if customer phone exists
    const customer = order.customer || {};
    const customerPhone = customer.mobile || order.address?.mobile || '';
    const customerName = customer.name || `${customer.firstName || ''} ${customer.lastName || ''}`.trim() || 'Valued Runner';
    const isCod = order.payment?.method === 'partial_cod' || order.payment?.method === 'full_cod';

    // Call Shiprocket Production to assign strictly cheapest Surface courier & generate real AWB
    const awbResult = await assignShiprocketAWB(shipmentId, null, {
      ...order,
      shiprocket: { ...(order.shiprocket || {}), orderId: srOrderId },
      deliveryPincode: customer.address?.pincode || order.address?.pincode,
      isCod: isCod ? 1 : 0,
    });

    let waResult = null;
    if (customerPhone) {
      waResult = await sendMockWhatsAppMessage({
        phone: customerPhone,
        recipientName: customerName,
        template: 'READY_TO_SHIP',
        orderId,
        courierName: awbResult.courierName,
        awbCode: awbResult.awbCode,
        totalAmount: order.totalAmount,
      });
    }

    // Dispatch Shipping Notification Email via Hostinger SMTP
    let emailResult = null;
    if (customer.email) {
      try {
        emailResult = await sendShippingNotificationEmail(order, awbResult.awbCode, awbResult.courierName);
      } catch (emErr) {
        console.warn(`[Email Service] Failed sending shipping email for #${orderId}:`, emErr);
      }
    }

    const updateDoc = {
      fulfillmentStatus: 'ready_to_ship',
      'shiprocket.shipmentId': shipmentId,
      ...(srOrderId ? { 'shiprocket.orderId': srOrderId } : {}),
      'shiprocket.status': 'READY_TO_SHIP',
      'shiprocket.awbCode': awbResult.awbCode,
      'shiprocket.courierName': awbResult.courierName,
      'shiprocket.courierCompanyId': awbResult.courierCompanyId,
      'shiprocket.routingCode': awbResult.routingCode,
      ...(awbResult.rate ? { 'shiprocket.rate': awbResult.rate, 'shiprocket.deliveryPrice': awbResult.rate } : {}),
      'shiprocket.awbAssignedAt': new Date(),
      'shiprocket.isSimulated': false,
      updatedAt: new Date(),
    };

    const pushOps = { whatsappLogs: waResult };
    if (emailResult) {
      pushOps.emailLogs = {
        type: 'READY_TO_SHIP',
        sentAt: new Date(),
        to: customer.email,
        awbCode: awbResult.awbCode,
        courier: awbResult.courierName,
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
      message: 'Order marked as Ready to Ship, AWB assigned, and Email & Notification sent',
      awbCode: awbResult.awbCode,
      courierName: awbResult.courierName,
      whatsapp: waResult,
      email: emailResult,
      order: updatedOrder,
    });
  } catch (error) {
    console.error('[Ready To Ship API Error]:', error);
    return NextResponse.json(
      { error: 'Failed to assign AWB', details: error.message },
      { status: 500 }
    );
  }
}
