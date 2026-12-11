import { NextResponse } from 'next/server';
import { initDb } from '@/lib/mongodb';
import { trackShiprocketOrder, getShiprocketRemittanceDetails, getShiprocketToken } from '@/lib/shiprocket';
import { reconcilePendingOrderWithRazorpay } from '@/lib/order-confirmation';
import { mapShiprocketStatus } from '@/lib/logistics-webhook';

export const dynamic = 'force-dynamic';

export async function POST(request) {
  try {
    const db = await initDb();
    const updates = [];
    const recoveredOrders = [];

    // 0. Recover any unconfirmed Razorpay drafts whose payment was captured (e.g., mobile UPI intent drop-offs)
    try {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const pendingDrafts = await db
        .collection('orders')
        .find({
          $or: [
            { 'payment.status': { $in: ['PENDING_PAYMENT', 'PAYMENT_FAILED', 'VERIFICATION_FAILED', 'PENDING'] } },
            { status: { $ne: 'CONFIRMED' } },
          ],
          $and: [
            {
              $or: [
                { 'payment.razorpayOrderId': { $exists: true, $ne: null } },
                { razorpayOrderId: { $exists: true, $ne: null } },
              ],
            },
          ],
          createdAt: { $gte: thirtyDaysAgo },
        })
        .sort({ createdAt: -1 })
        .limit(30)
        .toArray();

      await Promise.allSettled(
        pendingDrafts.map(async (draft) => {
          const res = await reconcilePendingOrderWithRazorpay(db, draft, 'ADMIN_SYNC_RECOVERY');
          if (res.reconciled && res.order) {
            recoveredOrders.push({
              orderId: res.order.orderId,
              paymentId: res.order.payment?.razorpayPaymentId,
              paymentStatus: res.order.payment?.status,
            });
          }
        })
      );
    } catch (recErr) {
      console.warn('[Sync Razorpay Recovery Warning]:', recErr.message);
    }

    // 1. Fetch recent active orders directly from Shiprocket to discover newly created or manifested shipments
    try {
      const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
      const token = await getShiprocketToken();
      const srRes = await fetch(`${base}/orders?per_page=30`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (srRes.ok) {
        const srData = await srRes.json();
        const srOrders = Array.isArray(srData.data) ? srData.data : [];
        // Pick only the latest active shipment per baseOrderId (prevents old NEW/replaced orders overwriting active AWBs)
        const bestByOrderId = new Map();
        for (const sr of srOrders) {
          const rawChannel = sr.channel_order_id || '';
          const baseOrderId = rawChannel.replace(/(?:-[A-Z0-9]+)+$/, '').trim();
          if (!baseOrderId) continue;

          const srStatus = (sr.status || '').toUpperCase();
          if (srStatus === 'CANCELED' || srStatus === 'CANCELLED') continue;

          const shipment = Array.isArray(sr.shipments) ? sr.shipments[0] : sr.shipments;
          const awb = sr.awb_code || shipment?.awb || '';
          const existing = bestByOrderId.get(baseOrderId);
          if (!existing) {
            bestByOrderId.set(baseOrderId, sr);
          } else {
            const exShipment = Array.isArray(existing.shipments) ? existing.shipments[0] : existing.shipments;
            const exAwb = existing.awb_code || exShipment?.awb || '';
            // Prefer order that has an AWB, or higher Shiprocket order ID
            if ((!exAwb && awb) || (Boolean(exAwb) === Boolean(awb) && Number(sr.id) > Number(existing.id))) {
              bestByOrderId.set(baseOrderId, sr);
            }
          }
        }

        for (const [baseOrderId, sr] of bestByOrderId.entries()) {
          const rawChannel = sr.channel_order_id || '';
          const srStatus = (sr.status || '').toUpperCase();
          const shipment = Array.isArray(sr.shipments) ? sr.shipments[0] : sr.shipments;
          const awb = sr.awb_code || shipment?.awb;
          const courier = sr.courier_name || shipment?.courier;
          const statusId = sr.status_code || shipment?.status;
          const mapped = mapShiprocketStatus(srStatus, statusId);
          const isPastPickup = ['in_transit', 'delivered', 'rto'].includes(mapped);

          if (awb || mapped || sr.id) {
            const setFields = {
              'shiprocket.orderId': sr.id,
              'shiprocket.status': srStatus,
              'shiprocket.currentStatus': sr.status,
              'shiprocket.channelOrderId': rawChannel,
              'shiprocket.lastSyncedAt': new Date(),
              updatedAt: new Date(),
            };
            if (statusId) setFields['shiprocket.statusId'] = Number(statusId);
            if (shipment?.id) setFields['shiprocket.shipmentId'] = shipment.id;
            if (awb) {
              setFields['shiprocket.awbCode'] = awb;
              setFields.trackingNumber = awb;
            }
            if (courier) setFields['shiprocket.courierName'] = courier;
            if (shipment?.manifest_url) setFields['shiprocket.manifestUrl'] = shipment.manifest_url;
            if (shipment?.label_url) setFields['shiprocket.labelUrl'] = shipment.label_url;
            if (shipment?.pickup_id) setFields['shiprocket.pickupId'] = shipment.pickup_id;
            const rawPickupSched = shipment?.pickup_scheduled_date || sr.pickup_scheduled_date || sr.pickup_booked_date;
            if (rawPickupSched && !String(rawPickupSched).startsWith('0000')) {
              const trimmedSched = String(rawPickupSched).trim();
              let normalizedSched = trimmedSched;
              if (/^\d{4}-\d{2}-\d{2}/.test(trimmedSched)) {
                normalizedSched = trimmedSched.slice(0, 10);
              } else {
                const parsed = new Date(trimmedSched);
                if (!Number.isNaN(parsed.getTime())) {
                  const y = parsed.getFullYear();
                  const m = String(parsed.getMonth() + 1).padStart(2, '0');
                  const d = String(parsed.getDate()).padStart(2, '0');
                  normalizedSched = `${y}-${m}-${d}`;
                }
              }
              setFields['shiprocket.pickupScheduledDate'] = normalizedSched;
              setFields['shiprocket.pickupDate'] = normalizedSched;
            }
            const tokenNum = shipment?.pickup_token_number || sr.pickup_token_number;
            if (tokenNum) {
              setFields['shiprocket.pickupToken'] = tokenNum;
            }
            if (isPastPickup) {
              setFields['shiprocket.pickupExceptionReason'] = null;
            } else if (sr.pickup_exception_reason && srStatus.includes('EXCEPTION')) {
              setFields['shiprocket.pickupExceptionReason'] = sr.pickup_exception_reason;
            } else if (!srStatus.includes('EXCEPTION') && (srStatus.includes('PICKUP SCHEDULED') || srStatus.includes('PICKUP GENERATED'))) {
              setFields['shiprocket.pickupExceptionReason'] = null;
            }
            if (mapped) setFields.fulfillmentStatus = mapped;

            const res = await db.collection('orders').updateOne(
              { orderId: baseOrderId },
              { $set: setFields }
            );
            if (res.modifiedCount > 0) {
              updates.push({ orderId: baseOrderId, awbCode: awb, status: srStatus, mappedFulfillment: mapped });
            }
          }
        }
      }
    } catch (srErr) {
      console.warn('[Sync Shiprocket Orders Discovery Warning]:', srErr.message);
    }

    // 2. Find active orders that have an AWB assigned in MongoDB
    const activeOrders = await db
      .collection('orders')
      .find({
        'shiprocket.awbCode': { $exists: true, $ne: null, $ne: '' },
        fulfillmentStatus: { $nin: ['cancelled', 'canceled'] },
      })
      .sort({ createdAt: -1 })
      .limit(30)
      .toArray();

    if (!activeOrders.length && !updates.length && !recoveredOrders.length) {
      return NextResponse.json({ success: true, message: 'No active courier orders to sync', syncedCount: 0, recoveredCount: 0 });
    }

    // Parallel sync each active AWB with Shiprocket Production Tracking API
    await Promise.allSettled(
      activeOrders.map(async (order) => {
        const awbCode = order.shiprocket?.awbCode;
        if (!awbCode) return;

        try {
          const trackResult = await trackShiprocketOrder({
            awbCode,
            orderId: order.shiprocket?.orderId,
            shipmentId: order.shiprocket?.shipmentId,
          });

          const trackingData = trackResult?.tracking_data;
          const shipmentTrack = trackingData?.shipment_track?.[0];

          if (!shipmentTrack) return;

          const rawStatus = (shipmentTrack.current_status || shipmentTrack.status || '').toUpperCase();
          const statusId = shipmentTrack.current_status_id || shipmentTrack.status_id || null;
          const edd = shipmentTrack.edd || trackingData.etd || '';
          const courierName = shipmentTrack.courier_name || '';
          const activities = trackingData.shipment_track_activities || [];
          const latestScan = activities[0] || null;
          const mappedFulfillment = mapShiprocketStatus(rawStatus, statusId);
          const isPastPickup = ['in_transit', 'delivered', 'rto'].includes(mappedFulfillment);

          const updateDoc = {
            'shiprocket.status': rawStatus,
            'shiprocket.currentStatus': shipmentTrack.current_status || rawStatus,
            'shiprocket.lastSyncedAt': new Date(),
            updatedAt: new Date(),
          };

          if (statusId) updateDoc['shiprocket.statusId'] = Number(statusId);
          if (courierName) updateDoc['shiprocket.courierName'] = courierName;
          if (edd) updateDoc['shiprocket.edd'] = edd;
          if (activities.length) updateDoc['shiprocket.activities'] = activities;
          if (latestScan?.location) updateDoc['shiprocket.currentHub'] = latestScan.location;
          if (latestScan?.activity) updateDoc['shiprocket.latestActivity'] = latestScan.activity;
          if (latestScan?.date) updateDoc['shiprocket.latestScanAt'] = latestScan.date;
          if (isPastPickup) {
            updateDoc['shiprocket.pickupExceptionReason'] = null;
          }
          if (shipmentTrack.pickup_scheduled_date && !String(shipmentTrack.pickup_scheduled_date).startsWith('0000')) {
            updateDoc['shiprocket.pickupScheduledDate'] = shipmentTrack.pickup_scheduled_date;
            updateDoc['shiprocket.pickupDate'] = shipmentTrack.pickup_scheduled_date;
          }
          const finalFulfillment = mappedFulfillment || order.fulfillmentStatus;
          if (mappedFulfillment) {
            updateDoc.fulfillmentStatus = mappedFulfillment;
            if (mappedFulfillment === 'delivered') {
              updateDoc.deliveredAt = shipmentTrack.delivered_date || new Date();
            }
          }

          // If order is delivered and has COD, fetch live remittance details
          const isCodOrder = order.payment?.method === 'cod' || order.payment?.method === 'full_cod' || order.payment?.method === 'partial_cod';
          if (finalFulfillment === 'delivered' && isCodOrder && order.shiprocket?.orderId) {
            try {
              const rem = await getShiprocketRemittanceDetails(order.shiprocket.orderId);
              if (rem?.success) {
                updateDoc['shiprocket.remittanceStatus'] = rem.remittanceStatus;
                updateDoc['shiprocket.remittanceUtr'] = rem.remittanceUtr;
                updateDoc['shiprocket.remittanceDate'] = rem.remittanceDate;
                if (rem.deliveredDate) updateDoc['shiprocket.deliveredDate'] = rem.deliveredDate;
                if (rem.invoiceNo) updateDoc['shiprocket.invoiceNo'] = rem.invoiceNo;
                if (rem.invoiceLink) updateDoc['shiprocket.invoiceLink'] = rem.invoiceLink;
              }
            } catch (remErr) {
              console.warn(`[Remittance fetch error for #${order.orderId}]:`, remErr.message);
            }
          }

          await db.collection('orders').updateOne({ orderId: order.orderId }, { $set: updateDoc });

          updates.push({
            orderId: order.orderId,
            awbCode,
            status: rawStatus,
            mappedFulfillment: mappedFulfillment || order.fulfillmentStatus,
          });
        } catch (err) {
          console.warn(`[Sync Error for Order #${order.orderId}]:`, err.message);
        }
      })
    );

    return NextResponse.json({
      success: true,
      syncedCount: updates.length + recoveredOrders.length,
      recoveredCount: recoveredOrders.length,
      recoveredOrders,
      updates,
    });
  } catch (error) {
    console.error('[Shiprocket Orders Batch Sync Error]:', error);
    return NextResponse.json({ error: 'Failed to sync with Shiprocket', details: error.message }, { status: 500 });
  }
}

// Allow GET request to trigger sync as well
export async function GET(request) {
  return POST(request);
}
