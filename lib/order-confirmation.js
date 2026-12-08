import { fetchRazorpayOrderPayments, captureRazorpayPayment } from './razorpay.js';
import { createShiprocketOrder } from './shiprocket.js';
import { sendOrderConfirmationEmail } from './email.js';

/**
 * Reconstructs a structured address object from an order record, user profile, or legacy flat string.
 */
export async function resolveStructuredAddress(db, order, paymentEntity = null) {
  const customer = order.customer || {};
  const existingAddr = customer.address;

  if (existingAddr && typeof existingAddr === 'object' && existingAddr.pincode) {
    return {
      houseNo: existingAddr.houseNo || '',
      street: existingAddr.street || existingAddr.roadArea || '',
      landmark: existingAddr.landmark || '',
      city: existingAddr.city || '',
      state: existingAddr.state || '',
      pincode: String(existingAddr.pincode || '').trim(),
    };
  }

  // Try matching customer's saved primaryAddress from `users` collection
  const email = (customer.email || paymentEntity?.email || '').toLowerCase().trim();
  const mobile = String(customer.mobile || paymentEntity?.contact || '').replace(/\D/g, '').slice(-10);

  if (email || mobile) {
    const userFilters = [];
    if (email) userFilters.push({ email });
    if (mobile) userFilters.push({ mobile: { $regex: `${mobile}$` } });
    try {
      const userDoc = await db.collection('users').findOne({ $or: userFilters });
      if (userDoc?.primaryAddress && (userDoc.primaryAddress.pincode || userDoc.primaryAddress.city)) {
        const pa = userDoc.primaryAddress;
        return {
          houseNo: pa.houseNo || '',
          street: pa.street || pa.roadArea || '',
          landmark: pa.landmark || '',
          city: pa.city || '',
          state: pa.state || '',
          pincode: String(pa.pincode || '').trim(),
        };
      }
    } catch (_) {}
  }

  // Fallback: parse flat legacy string "houseNo, street, city - pincode"
  const rawStr = typeof existingAddr === 'string'
    ? existingAddr
    : (paymentEntity?.notes?.address || '');

  const parsed = {
    houseNo: '',
    street: rawStr || '',
    landmark: '',
    city: '',
    state: '',
    pincode: '',
  };

  if (rawStr) {
    const pinMatch = rawStr.match(/-\s*(\d{6})\s*$/);
    if (pinMatch) {
      parsed.pincode = pinMatch[1];
      const beforePin = rawStr.slice(0, pinMatch.index).trim();
      const parts = beforePin.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 2) {
        parsed.city = parts[parts.length - 1];
        parsed.houseNo = parts[0];
        parsed.street = parts.slice(1, -1).join(', ') || parts[0];
      } else if (parts.length === 1) {
        parsed.city = parts[0];
      }
    }
  }

  // Enrich missing city/state from India Post if pincode was found
  if (parsed.pincode && (!parsed.state || !parsed.city)) {
    try {
      const postRes = await fetch(`https://api.postalpincode.in/pincode/${encodeURIComponent(parsed.pincode)}`);
      if (postRes.ok) {
        const postData = await postRes.json();
        const po = postData?.[0]?.PostOffice?.[0];
        if (po) {
          if (!parsed.city) parsed.city = po.District || po.Block || po.Division || '';
          if (!parsed.state) parsed.state = po.State || '';
        }
      }
    } catch (_) {}
  }

  return parsed;
}

/**
 * Resolves accurate order totals, advance paid, and COD balance due,
 * repairing legacy drafts where totalAmount was mistakenly set to the ₹200 advance deposit.
 */
export function resolveOrderTotals(order, paymentEntity = null) {
  const method = order.payment?.method || paymentEntity?.notes?.method || 'razorpay';
  const isPartialCod = method === 'partial_cod';

  const itemsTotal = (order.items || []).reduce(
    (sum, it) => sum + (Number(it.priceNumber || 0) * Number(it.quantity || 1)),
    0
  );
  const notesTotal = Number(paymentEntity?.notes?.totalOrderAmount || 0);
  const paidAmount = paymentEntity?.amount
    ? Number(paymentEntity.amount) / 100
    : Number(order.payment?.advancePaid || order.payment?.expectedAmount || order.amount || 0);

  let totalAmount = Number(order.totalAmount || 0);
  if (isPartialCod) {
    if (totalAmount <= paidAmount) {
      totalAmount = notesTotal > paidAmount
        ? notesTotal
        : (itemsTotal > paidAmount ? itemsTotal : totalAmount || paidAmount);
    }
    const advancePaid = paidAmount || Number(order.payment?.advancePaid || 200);
    const balanceDue = Math.max(0, totalAmount - advancePaid);
    return { method, isPartialCod, totalAmount, advancePaid, balanceDue };
  }

  if (!totalAmount || (notesTotal > 0 && totalAmount < notesTotal)) {
    totalAmount = notesTotal || itemsTotal || paidAmount;
  }
  const advancePaid = paidAmount || totalAmount;
  return { method, isPartialCod: false, totalAmount, advancePaid, balanceDue: 0 };
}

/**
 * Atomically confirms a paid Razorpay order in MongoDB, repairs draft fields if needed,
 * decrements stock once, upserts customer profile, pushes to Shiprocket, and emails customer.
 */
export async function confirmOrderFromRazorpay({
  db,
  order,
  paymentEntity,
  eventSource = 'RAZORPAY_RECOVERY',
  note = '',
}) {
  if (!order || !paymentEntity) {
    return { confirmed: false, order };
  }

  let activePayment = paymentEntity;
  if (activePayment.status === 'authorized') {
    try {
      activePayment = await captureRazorpayPayment(
        activePayment.id,
        activePayment.amount,
        activePayment.currency || 'INR'
      );
      activePayment.gatewayMode = paymentEntity.gatewayMode || 'live';
    } catch (capErr) {
      console.error(`[Order Recovery] Auto-capture failed for ${activePayment.id}:`, capErr.message);
      return { confirmed: false, order, error: capErr.message };
    }
  }

  if (activePayment.status !== 'captured' && !activePayment.captured) {
    return { confirmed: false, order };
  }

  const structuredAddress = await resolveStructuredAddress(db, order, activePayment);
  const { method, isPartialCod, totalAmount, advancePaid, balanceDue } = resolveOrderTotals(order, activePayment);

  const newPaymentStatus = isPartialCod ? 'PARTIALLY_PAID' : 'PAID';
  const rrn = activePayment.acquirer_data?.rrn || activePayment.acquirer_data?.upi_transaction_id || null;
  const gatewayMode = activePayment.gatewayMode || order.payment?.gatewayMode || 'live';
  const razorpayOrderId = activePayment.order_id || order.payment?.razorpayOrderId || order.razorpayOrderId;
  const fullName =
    order.customer?.name ||
    activePayment.notes?.customerName ||
    'Customer';
  const nameParts = fullName.trim().split(/\s+/);

  const updatedCustomer = {
    ...(order.customer || {}),
    name: fullName,
    firstName: order.customer?.firstName || nameParts[0] || '',
    lastName: order.customer?.lastName || nameParts.slice(1).join(' ') || '',
    email: (order.customer?.email || activePayment.email || '').toLowerCase().trim(),
    mobile: order.customer?.mobile || String(activePayment.contact || '').replace(/\D/g, '').slice(-10),
    address: structuredAddress,
  };

  const updatedPayment = {
    ...(order.payment || {}),
    method,
    status: newPaymentStatus,
    advancePaid,
    balanceDue,
    gateway: 'razorpay',
    gatewayMode,
    razorpayPaymentId: activePayment.id,
    razorpayOrderId,
    amountCaptured: activePayment.amount ? Number(activePayment.amount) / 100 : advancePaid,
    currency: activePayment.currency || 'INR',
    acquirerRrn: rrn,
    methodDetails: {
      instrument: activePayment.method || null,
      vpa: activePayment.vpa || activePayment.upi?.vpa || null,
      bank: activePayment.bank || null,
      wallet: activePayment.wallet || null,
      card: activePayment.card
        ? {
            network: activePayment.card.network,
            type: activePayment.card.type,
            last4: activePayment.card.last4,
          }
        : null,
      fee: activePayment.fee ? activePayment.fee / 100 : 0,
      tax: activePayment.tax ? activePayment.tax / 100 : 0,
    },
    verifiedAt: new Date(),
  };

  const historyEntry = {
    event: eventSource,
    status: newPaymentStatus,
    amount: updatedPayment.amountCaptured,
    balanceDue,
    razorpayPaymentId: activePayment.id,
    razorpayOrderId,
    rrn,
    gatewayMode,
    timestamp: new Date(),
    note: note || `Payment verified via Razorpay (${activePayment.id}) [${eventSource}]`,
  };

  const claimed = await db.collection('orders').findOneAndUpdate(
    {
      _id: order._id,
      $or: [
        { 'payment.status': { $nin: ['PAID', 'PARTIALLY_PAID'] } },
        { status: { $ne: 'CONFIRMED' } },
      ],
    },
    {
      $set: {
        status: 'CONFIRMED',
        fulfillmentStatus: order.fulfillmentStatus && order.fulfillmentStatus !== 'PENDING'
          ? order.fulfillmentStatus
          : 'unfulfilled',
        totalAmount,
        estimatedDelivery: order.estimatedDelivery || '3-5 business days',
        placedAt: order.placedAt || (order.createdAt ? new Date(order.createdAt).toISOString() : new Date().toISOString()),
        customer: updatedCustomer,
        payment: updatedPayment,
        updatedAt: new Date(),
      },
      $push: { paymentHistory: historyEntry },
    },
    { returnDocument: 'after' }
  );

  const confirmedDoc = claimed?.value !== undefined ? claimed.value : claimed;
  if (!confirmedDoc) {
    // Another request already confirmed it concurrently; return fresh record
    const fresh = await db.collection('orders').findOne({ _id: order._id });
    return { confirmed: true, alreadyConfirmed: true, order: fresh || order };
  }

  // Decrement stock once
  if (!confirmedDoc.stockDecremented) {
    try {
      for (const item of confirmedDoc.items || []) {
        const qty = Number(item.quantity) || 1;
        const prodId = item.slug || item.id;
        if (prodId) {
          await db.collection('products').updateOne(
            {
              $or: [{ slug: prodId }, { id: prodId }, { sku: prodId }],
              stockQuantity: { $exists: true, $gt: 0 },
            },
            {
              $inc: { stockQuantity: -qty },
              $set: { updatedAt: new Date() },
            }
          );
        }
      }
      await db.collection('orders').updateOne(
        { _id: confirmedDoc._id },
        { $set: { stockDecremented: true } }
      );
    } catch (stockErr) {
      console.warn('[Order Recovery] Stock decrement warning:', stockErr.message);
    }
  }

  // Upsert customer record in users collection
  if (updatedCustomer.email || updatedCustomer.mobile) {
    try {
      const userFilter = updatedCustomer.email
        ? { email: updatedCustomer.email }
        : { mobile: updatedCustomer.mobile };
      await db.collection('users').updateOne(
        userFilter,
        {
          $set: {
            name: updatedCustomer.name,
            firstName: updatedCustomer.firstName,
            lastName: updatedCustomer.lastName,
            mobile: updatedCustomer.mobile,
            email: updatedCustomer.email,
            primaryAddress: structuredAddress,
            updatedAt: new Date(),
          },
          $setOnInsert: { createdAt: new Date() },
          $addToSet: { orders: confirmedDoc.orderId },
        },
        { upsert: true }
      );
    } catch (userErr) {
      console.warn('[Order Recovery] User upsert warning:', userErr.message);
    }
  }

  // Push to Shiprocket if not yet pushed
  if (!confirmedDoc.shiprocket?.orderId && structuredAddress.pincode) {
    try {
      const shipRes = await createShiprocketOrder(confirmedDoc);
      await db.collection('orders').updateOne(
        { _id: confirmedDoc._id },
        {
          $set: {
            shiprocket: {
              orderId: shipRes.order_id,
              shipmentId: shipRes.shipment_id,
              status: shipRes.status || 'NEW',
              awbCode: shipRes.awb_code || null,
              courierName: shipRes.courier_name || null,
              createdAt: new Date(),
            },
          },
        }
      );
      console.log(`[Order Recovery] Pushed ${confirmedDoc.orderId} to Shiprocket (${shipRes.shipment_id})`);
    } catch (srErr) {
      console.warn(`[Order Recovery] Shiprocket push error for ${confirmedDoc.orderId}:`, srErr.message);
      await db.collection('orders').updateOne(
        { _id: confirmedDoc._id },
        {
          $set: {
            shiprocket: {
              status: 'FAILED',
              error: srErr.message,
              failedAt: new Date(),
            },
          },
        }
      );
    }
  }

  // Send confirmation email once
  if (!confirmedDoc.confirmationEmailSent && updatedCustomer.email) {
    try {
      await sendOrderConfirmationEmail(confirmedDoc);
      await db.collection('orders').updateOne(
        { _id: confirmedDoc._id },
        { $set: { confirmationEmailSent: true } }
      );
    } catch (mailErr) {
      console.warn(`[Order Recovery] Confirmation email error for ${confirmedDoc.orderId}:`, mailErr.message);
    }
  }

  const finalOrder = await db.collection('orders').findOne({ _id: confirmedDoc._id });
  return { confirmed: true, alreadyConfirmed: false, order: finalOrder || confirmedDoc };
}

/**
 * Checks Razorpay API for any unconfirmed order that has a razorpayOrderId
 * and automatically recovers & confirms it if payment was captured or authorized.
 */
export async function reconcilePendingOrderWithRazorpay(db, order, eventSource = 'AUTO_RECONCILE') {
  if (!order) return { reconciled: false, order: null };

  const payStatus = order.payment?.status || '';
  const rzpOrderId = order.payment?.razorpayOrderId || order.razorpayOrderId;
  const isUnconfirmed =
    order.status !== 'CONFIRMED' ||
    ['PENDING_PAYMENT', 'PAYMENT_FAILED', 'VERIFICATION_FAILED', 'PENDING'].includes(payStatus);

  if (!isUnconfirmed || !rzpOrderId) {
    return { reconciled: false, order };
  }

  try {
    const paymentsRes = await fetchRazorpayOrderPayments(rzpOrderId);
    const items = paymentsRes?.items || [];
    const captured = items.find((p) => p.status === 'captured' || p.captured === true);
    const authorized = items.find((p) => p.status === 'authorized');
    const winningPayment = captured || authorized;

    if (!winningPayment) {
      return { reconciled: false, order };
    }

    winningPayment.gatewayMode = paymentsRes.gatewayMode || order.payment?.gatewayMode || 'live';
    const result = await confirmOrderFromRazorpay({
      db,
      order,
      paymentEntity: winningPayment,
      eventSource,
      note: `Auto-recovered captured payment ${winningPayment.id} from Razorpay (${rzpOrderId})`,
    });

    return {
      reconciled: Boolean(result.confirmed),
      order: result.order || order,
    };
  } catch (err) {
    console.warn(`[Order Recovery] Razorpay check failed for ${order.orderId}:`, err.message);
    return { reconciled: false, order };
  }
}
