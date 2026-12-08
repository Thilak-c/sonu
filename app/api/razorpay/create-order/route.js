import { NextResponse } from 'next/server';
import { initDb } from '@/lib/mongodb';
import { createRazorpayOrder, getRazorpayCredentials } from '@/lib/razorpay';
import { rateLimit } from '@/lib/ratelimit';

export const dynamic = 'force-dynamic';

export async function POST(request) {
  // Rate limit: max 15 razorpay order creation calls per 10 mins per IP
  const blockedResponse = rateLimit(request, 'razorpay_order', {
    limit: 15,
    windowMs: 10 * 60 * 1000,
  });
  if (blockedResponse) return blockedResponse;

  try {
    const {
      amount,
      totalOrderAmount,
      advancePaid,
      balanceDue,
      paymentMethod,
      address,
      estimatedDelivery,
      receipt,
      orderId,
      notes = {},
      items = [],
    } = await request.json();

    const numericAmount = Number(amount);
    if (!numericAmount || numericAmount <= 0) {
      return NextResponse.json(
        { error: 'Valid positive amount is required' },
        { status: 400 }
      );
    }

    // Verify credentials configuration
    let creds;
    try {
      creds = getRazorpayCredentials();
    } catch (credErr) {
      console.error('[Razorpay Config Error]:', credErr.message);
      return NextResponse.json(
        { error: 'Payment gateway configuration error. Please contact store support.' },
        { status: 500 }
      );
    }

    const amountInPaise = Math.round(numericAmount * 100);
    const finalOrderId = orderId || receipt || `SONU-IN-${Math.floor(100000 + Math.random() * 900000)}`;
    const receiptId = String(finalOrderId).slice(0, 40);

    const method = paymentMethod || notes.method || 'razorpay';
    const isPartialCod = method === 'partial_cod';
    const actualTotalAmount = Number(totalOrderAmount || notes.totalOrderAmount || numericAmount);
    const expectedAdvance = isPartialCod
      ? Number(advancePaid || notes.advanceDeposit || numericAmount)
      : actualTotalAmount;
    const computedBalanceDue = isPartialCod
      ? Math.max(0, Number(balanceDue ?? (actualTotalAmount - expectedAdvance)))
      : 0;

    const rzpOrder = await createRazorpayOrder({
      amountInPaise,
      receipt: receiptId,
      notes: {
        ...notes,
        orderId: finalOrderId,
        totalOrderAmount: String(actualTotalAmount),
        method,
        gatewayMode: creds.mode,
      },
    });

    // Save complete initial order draft record in MongoDB BEFORE payment starts
    try {
      const db = await initDb();
      const addrObj = address && typeof address === 'object' ? address : null;
      const fullName =
        addrObj?.name ||
        `${addrObj?.firstName || ''} ${addrObj?.lastName || ''}`.trim() ||
        notes.customerName ||
        'Customer';
      const structuredAddress = addrObj
        ? {
            houseNo: addrObj.houseNo || '',
            street: addrObj.street || addrObj.roadArea || '',
            landmark: addrObj.landmark || '',
            city: addrObj.city || '',
            state: addrObj.state || '',
            pincode: String(addrObj.pincode || '').trim(),
          }
        : (notes.address || '');

      await db.collection('orders').updateOne(
        { razorpayOrderId: rzpOrder.orderId },
        {
          $set: {
            orderId: finalOrderId,
            razorpayOrderId: rzpOrder.orderId,
            totalAmount: actualTotalAmount,
            amount: numericAmount,
            currency: rzpOrder.currency || 'INR',
            items: (items || []).map((item) => ({
              ...item,
              id: item.id || item.slug,
              slug: item.slug || item.id,
              priceNumber: Number(item.priceNumber || 0),
              quantity: Number(item.quantity || 1),
            })),
            customer: {
              name: fullName,
              firstName: addrObj?.firstName || '',
              lastName: addrObj?.lastName || '',
              email: (addrObj?.email || notes.customerEmail || '').toLowerCase().trim(),
              mobile: addrObj?.mobile || notes.contact || '',
              address: structuredAddress,
            },
            payment: {
              method,
              status: 'PENDING_PAYMENT',
              advancePaid: expectedAdvance,
              balanceDue: computedBalanceDue,
              gateway: 'razorpay',
              razorpayOrderId: rzpOrder.orderId,
              expectedAmount: numericAmount,
              expectedAmountInPaise: amountInPaise,
              gatewayMode: creds.mode,
            },
            estimatedDelivery: estimatedDelivery || '3-5 business days',
            placedAt: new Date().toISOString(),
            status: 'PENDING',
            updatedAt: new Date(),
          },
          $setOnInsert: {
            createdAt: new Date(),
            paymentHistory: [
              {
                event: 'ORDER_INTENT_CREATED',
                status: 'PENDING_PAYMENT',
                amount: numericAmount,
                totalOrderAmount: actualTotalAmount,
                razorpayOrderId: rzpOrder.orderId,
                gatewayMode: creds.mode,
                timestamp: new Date(),
                note: `Checkout initialized in ${creds.mode.toUpperCase()} mode for ₹${numericAmount}`,
              },
            ],
          },
        },
        { upsert: true }
      );
      console.log(`[MongoDB] Initial order draft saved: ${finalOrderId} (${rzpOrder.orderId}) [Mode: ${creds.mode}]`);
    } catch (dbErr) {
      console.error('[MongoDB] Warning: Failed to write initial order to DB:', dbErr);
    }

    return NextResponse.json({
      orderId: rzpOrder.orderId,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      receipt: receiptId,
      keyId: rzpOrder.keyId,
      mode: creds.mode,
    });
  } catch (error) {
    console.error('Razorpay order creation error:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error while initializing payment' },
      { status: 500 }
    );
  }
}
