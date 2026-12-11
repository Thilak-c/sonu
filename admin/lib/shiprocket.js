// Shiprocket Production API Client & Real-time Serviceability Engine for Sonu Shoe
import { getDb } from './mongodb.js';

let cachedToken = null;
let tokenExpiry = null;

export async function getShiprocketToken() {
  // 1. Fast in-memory check
  if (cachedToken && tokenExpiry && Date.now() < tokenExpiry) {
    return cachedToken;
  }

  // 2. Persistent token lookup across serverless workers in MongoDB
  try {
    const db = await getDb();
    const tokenDoc = await db.collection('settings').findOne({ _id: 'shiprocket_auth_token' });
    if (tokenDoc?.token && tokenDoc?.expiry && Date.now() < tokenDoc.expiry) {
      cachedToken = tokenDoc.token;
      tokenExpiry = tokenDoc.expiry;
      return cachedToken;
    }
  } catch (dbErr) {
    // Continue to API login if DB read fails
  }

  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  const email = process.env.SHIPROCKET_EMAIL || 'flowify.sonushoe@gmail.com';
  const password = process.env.SHIPROCKET_PASSWORD || 'BkA4ZyxjCowt&&udq*O1Yklg^rpg%X&s';

  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });

  const data = await res.json();
  if (!res.ok || !data.token) {
    throw new Error(data.message || 'Failed to authenticate with Shiprocket Production API');
  }

  cachedToken = data.token;
  tokenExpiry = Date.now() + 23 * 60 * 60 * 1000;

  // Persist to MongoDB for other instances
  try {
    const db = await getDb();
    await db.collection('settings').updateOne(
      { _id: 'shiprocket_auth_token' },
      { $set: { token: cachedToken, expiry: tokenExpiry, updatedAt: new Date() } },
      { upsert: true }
    );
  } catch (saveErr) {}

  return cachedToken;
}

export async function checkShiprocketServiceability(deliveryPincode, pickupPincode = null, weight = '0.5') {
  // 1. Official India Post Pincode Lookup (guarantees exact real District/City & State)
  let postCity = '';
  let postState = '';
  try {
    const postRes = await fetch(`https://api.postalpincode.in/pincode/${encodeURIComponent(deliveryPincode)}`);
    if (postRes.ok) {
      const postData = await postRes.json();
      const postOffice = postData?.[0]?.PostOffice?.[0];
      if (postOffice) {
        postCity = postOffice.District || postOffice.Block || postOffice.Division || '';
        postState = postOffice.State || '';
      }
    }
  } catch (postErr) {
    console.error('[Postal Pincode Lookup Error]:', postErr.message);
  }

  const pickup = pickupPincode || process.env.SHIPROCKET_PICKUP_PINCODE || '800001';
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';

  let shiprocketData = null;
  let shiprocketError = null;

  try {
    const token = await getShiprocketToken();
    const query = new URLSearchParams({
      pickup_postcode: pickup,
      delivery_postcode: deliveryPincode,
      cod: '1',
      weight: weight.toString(),
    }).toString();

    const res = await fetch(`${base}/courier/serviceability/?${query}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });

    shiprocketData = await res.json();
    if (!res.ok) {
      shiprocketError = shiprocketData?.message || `Shiprocket error HTTP ${res.status}`;
    }
  } catch (err) {
    console.error('[Shiprocket API Serviceability Error]:', err.message);
    shiprocketError = err.message;
  }

  const allCouriers = (shiprocketData?.data?.available_courier_companies || []).filter(
    (c) => !c.blocked && c.blocked !== 1
  );
  // Strictly filter for Surface shipping methods (never Air)
  const surfaceCouriers = allCouriers.filter((c) => {
    const name = String(c.courier_name || '').toLowerCase();
    return c.is_surface === true || (Number(c.mode) === 0 && !name.includes('air'));
  });

  // Sort strictly by CHEAPEST total rate first, then fastest ETD, then rating
  surfaceCouriers.sort((a, b) => {
    const rateDiff = (Number(a.rate) || 99999) - (Number(b.rate) || 99999);
    if (Math.abs(rateDiff) > 0.01) return rateDiff;
    const daysA = Number(a.estimated_delivery_days) || 99;
    const daysB = Number(b.estimated_delivery_days) || 99;
    if (daysA !== daysB) return daysA - daysB;
    return (Number(b.rating) || 0) - (Number(a.rating) || 0);
  });

  const primaryCourier = surfaceCouriers[0] || null;

  const city = postCity || primaryCourier?.city || '';
  const state = postState || primaryCourier?.state || '';
  const etd = primaryCourier?.etd || '';
  const estimatedDays = primaryCourier?.estimated_delivery_days || '';
  const courierName = primaryCourier?.courier_name || '';

  const isDeliverable = allCouriers.length > 0;

  let message = '';
  if (isDeliverable) {
    message = `Delivery available via ${courierName || 'Shiprocket'}`;
  } else if (shiprocketData?.message) {
    message = shiprocketData.message;
  } else if (shiprocketError) {
    message = `Shiprocket error: ${shiprocketError}`;
  } else {
    message = `No active courier partner services PIN ${deliveryPincode} from Patna Studio (${pickup})`;
  }

  return {
    deliverable: isDeliverable,
    pincode: deliveryPincode,
    city: city,
    state: state,
    etd: isDeliverable ? (etd || (estimatedDays ? `In ${estimatedDays} days` : '')) : '',
    estimatedDays: isDeliverable ? (estimatedDays || '') : '',
    courierName: courierName || '',
    codAvailable: allCouriers.some((c) => c.cod === 1 || c.cod === true),
    courierCount: allCouriers.length,
    message,
    shiprocketError: isDeliverable ? null : (shiprocketError || shiprocketData?.message || null),
    isSimulated: false,
  };
}

/**
 * Computes exact package dimensions, dead weight, volumetric weight ((L*B*H)/5000),
 * and chargeable weight from Admin Shiprocket settings.
 */
export async function getOrderPackageMetrics(order = null) {
  let length = 20;
  let breadth = 15;
  let height = 8;
  let weight = 0.4;

  try {
    const db = await getDb();
    const sDoc = await db.collection('settings').findOne({ _id: 'shiprocket_settings' });
    if (sDoc) {
      const units = (order?.items || []).reduce((acc, it) => acc + (Number(it.quantity) || 1), 0) || 1;
      if (units === 1) {
        length = Number(sDoc.singleLength) || length;
        breadth = Number(sDoc.singleBreadth) || breadth;
        height = Number(sDoc.singleHeight) || height;
        weight = Number(sDoc.singleWeight) || weight;
      } else if (units === 2) {
        length = Number(sDoc.doubleLength) || 35;
        breadth = Number(sDoc.doubleBreadth) || 28;
        height = Number(sDoc.doubleHeight) || 24;
        weight = Number(sDoc.doubleWeight) || 1.8;
      } else {
        length = Number(sDoc.doubleLength) || 35;
        breadth = Number(sDoc.doubleBreadth) || 28;
        height = (Number(sDoc.doubleHeight) || 24) + (units - 2) * (Number(sDoc.additionalHeightPerUnit) || 12);
        weight = (Number(sDoc.doubleWeight) || 1.8) + (units - 2) * (Number(sDoc.additionalWeightPerUnit) || 0.9);
      }
    }
  } catch (_) {}

  const volumetricWeight = Number(((length * breadth * height) / 5000).toFixed(2));
  const chargeableWeight = Number(Math.max(weight, volumetricWeight).toFixed(2));

  return {
    length,
    breadth,
    height,
    weight: Number(weight.toFixed(2)),
    volumetricWeight,
    chargeableWeight,
  };
}

/**
 * Creates/registers an order on Shiprocket Production
 */
export async function createShiprocketOrder(order) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  const pickupLocation = process.env.SHIPROCKET_PICKUP_LOCATION || 'Patna One Plaza Hub';
  const token = await getShiprocketToken();

  const customer = order.customer || {};
  const addr = customer.address || {};
  const nameParts = (customer.name || 'Customer').trim().split(' ');
  const firstName = customer.firstName || nameParts[0] || 'Customer';
  const lastName = customer.lastName || nameParts.slice(1).join(' ') || 'Shoe';

  const now = new Date(order.placedAt || Date.now());
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const orderDate = `${year}-${month}-${day} ${hours}:${minutes}`;

  const orderItems = (order.items || []).map((item) => ({
    name: item.name || 'Sonu shoe',
    sku: `${item.id || item.slug || 'sonu'}-${item.size || 'std'}`.replace(/\s+/g, '-'),
    units: Number(item.quantity || 1),
    selling_price: Number(item.priceNumber || 13995),
    discount: 0,
    tax: 0,
    hsn: 640411,
  }));

  const billingAddress1 = [addr.houseNo, addr.street].filter(Boolean).join(', ') || 'First & Second floor, Patna One Plaza Mall, New Dak Bunglow Rd';
  const billingAddress2 = addr.landmark || '';
  const isPartialCod = order.payment?.method === 'partial_cod';
  const isFullCod = order.payment?.method === 'full_cod' || order.payment?.method === 'cod';
  const isCod = isPartialCod || isFullCod;
  const totalAmount = Number(order.totalAmount || 13995);
  const advancePaid = isPartialCod ? Number(order.payment?.advancePaid ?? 200) : 0;

  const { length: pkgLength, breadth: pkgBreadth, height: pkgHeight, weight: pkgWeight } = await getOrderPackageMetrics(order);

  // If re-creating an order that was previously registered or cancelled on Shiprocket, append a suffix so Shiprocket generates a fresh shipment
  const isRecreated = order.fulfillmentStatus === 'cancelled' || order.shiprocket?.status === 'CANCELLED' || Boolean(order.shiprocket?.orderId);
  const channelOrderId = isRecreated
    ? `${order.orderId}-R${Date.now().toString().slice(-4)}`
    : String(order.orderId);

  const payload = {
    order_id: channelOrderId,
    order_date: orderDate,
    pickup_location: pickupLocation,
    channel_id: '',
    comment: isPartialCod
      ? `Partial COD: Advance ₹${advancePaid} paid online. Collect balance ₹${Math.max(0, totalAmount - advancePaid)} on delivery.`
      : isFullCod
      ? `Full COD: Collect full ₹${totalAmount} upon delivery.`
      : 'Sonu shoe Prepaid Order',
    billing_customer_name: firstName,
    billing_last_name: lastName,
    billing_address: billingAddress1,
    billing_address_2: billingAddress2,
    billing_city: addr.city || 'Patna',
    billing_pincode: addr.pincode || '800001',
    billing_state: addr.state || 'Bihar',
    billing_country: 'India',
    billing_email: customer.email || 'Support@sonushoe.in',
    billing_phone: customer.mobile || '9182390192',
    shipping_is_billing: true,
    order_items: orderItems,
    payment_method: isCod ? 'COD' : 'Prepaid',
    shipping_charges: 0,
    giftwrap_charges: 0,
    transaction_charges: 0,
    total_discount: isPartialCod ? advancePaid : 0,
    sub_total: totalAmount,
    length: pkgLength,
    breadth: pkgBreadth,
    height: pkgHeight,
    weight: pkgWeight,
  };

  const res = await fetch(`${base}/orders/create/adhoc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  if (!res.ok) {
    console.error('[Shiprocket Order Creation Error]:', data);
    throw new Error(data.message || 'Failed to create Shiprocket production order');
  }

  return {
    ...data,
    isSimulated: false,
  };
}

/**
 * Fetches all Surface couriers sorted strictly from CHEAPEST total rate upward
 * using exact box dimensions (volumetric weight) and dead weight.
 */
export async function getRankedCheapestSurfaceCouriers({
  orderId = null,
  deliveryPincode = null,
  cod = 1,
  weight = '0.5',
  length = 20,
  breadth = 15,
  height = 8,
} = {}) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  const token = await getShiprocketToken();

  const fetchCouriers = async (url) => {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      const data = await res.json();
      return data.data?.available_courier_companies || [];
    } catch {
      return [];
    }
  };

  let allCouriers = [];
  if (orderId) {
    allCouriers = await fetchCouriers(`${base}/courier/serviceability/?order_id=${encodeURIComponent(orderId)}`);
  }

  // Fallback to explicit dimensions + weight + pincode serviceability if order_id returned empty
  if (allCouriers.length === 0 && deliveryPincode) {
    const pickup = process.env.SHIPROCKET_PICKUP_PINCODE || '800001';
    const q = new URLSearchParams({
      pickup_postcode: pickup,
      delivery_postcode: String(deliveryPincode),
      cod: cod ? '1' : '0',
      weight: String(weight),
      length: String(length),
      breadth: String(breadth),
      height: String(height),
    }).toString();
    allCouriers = await fetchCouriers(`${base}/courier/serviceability/?${q}`);
  }

  // Filter out blocked couriers and strictly keep SURFACE only (never Air)
  const surfaceCouriers = allCouriers.filter((c) => {
    if (c.blocked === 1 || c.blocked === true) return false;
    const name = String(c.courier_name || '').toLowerCase();
    return c.is_surface === true || (Number(c.mode) === 0 && !name.includes('air'));
  });

  // Sort strictly by MAXIMUM CHEAPEST total rate first, then fastest delivery, then highest rating
  surfaceCouriers.sort((a, b) => {
    const rateDiff = (Number(a.rate) || 99999) - (Number(b.rate) || 99999);
    if (Math.abs(rateDiff) > 0.01) return rateDiff;
    const daysA = Number(a.estimated_delivery_days) || 99;
    const daysB = Number(b.estimated_delivery_days) || 99;
    if (daysA !== daysB) return daysA - daysB;
    return (Number(b.rating) || 0) - (Number(a.rating) || 0);
  });

  return surfaceCouriers;
}

/**
 * Resolves the single cheapest Surface courier for a shipment or order
 */
export async function getRecommendedSurfaceCourier(opts = {}) {
  try {
    const ranked = await getRankedCheapestSurfaceCouriers(opts);
    return ranked[0] || null;
  } catch (err) {
    console.warn('[Shiprocket Cheapest Surface Courier Error]:', err.message);
    return null;
  }
}

/**
 * Assigns AWB and courier partner to a shipment in Production.
 * Strictly selects the cheapest available Surface courier using exact volume & weight pricing,
 * falling back to the next-cheapest Surface courier if the first rejects AWB assignment.
 */
export async function assignShiprocketAWB(shipmentId, courierId = null, orderContext = null) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  const token = await getShiprocketToken();

  const metrics = await getOrderPackageMetrics(orderContext);
  let candidates = [];

  if (courierId) {
    candidates = [{ courier_company_id: Number(courierId), rate: null }];
  } else if (orderContext) {
    const pincode = orderContext.deliveryPincode || orderContext.customer?.address?.pincode || orderContext.address?.pincode;
    const isCod = orderContext.isCod ?? (orderContext.payment?.method?.includes('cod') ? 1 : 0);
    candidates = await getRankedCheapestSurfaceCouriers({
      orderId: orderContext.shiprocket?.orderId || orderContext.srOrderId || orderContext.orderId,
      deliveryPincode: pincode,
      cod: isCod ? 1 : 0,
      weight: orderContext.weight || metrics.chargeableWeight,
      length: metrics.length,
      breadth: metrics.breadth,
      height: metrics.height,
    });

    if (candidates.length === 0) {
      throw new Error(`No Surface courier is serviceable for PIN ${pincode || 'unknown'}. Aborted to avoid expensive Air shipping.`);
    }
  }

  let lastError = null;
  const attempts = candidates.length > 0 ? candidates : [{ courier_company_id: null, rate: null }];

  for (const cand of attempts) {
    const res = await fetch(`${base}/courier/assign/awb`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        shipment_id: Number(shipmentId),
        ...(cand.courier_company_id ? { courier_id: Number(cand.courier_company_id) } : {}),
      }),
    });

    const data = await res.json();
    if (res.ok && data.response?.data?.awb_code) {
      const respData = data.response.data;
      const totalRate = cand.rate ? Number(cand.rate) : (respData.rate ? Number(respData.rate) : null);
      console.log(
        `[Shiprocket AWB] Assigned Cheapest Surface Courier: ${respData.courier_name} (ID: ${respData.courier_company_id}, Rate: ₹${totalRate ?? 'N/A'}, ChargeWt: ${cand.charge_weight || metrics.chargeableWeight}kg)`
      );
      return {
        success: true,
        awbCode: respData.awb_code,
        courierName: respData.courier_name || cand.courier_name || 'Surface Express',
        courierCompanyId: respData.courier_company_id || cand.courier_company_id,
        routingCode: respData.routing_code || null,
        rate: totalRate,
        freightCharge: cand.freight_charge ? Number(cand.freight_charge) : null,
        codCharges: cand.cod_charges ? Number(cand.cod_charges) : null,
        chargeWeight: cand.charge_weight ? Number(cand.charge_weight) : metrics.chargeableWeight,
        volumetricWeight: metrics.volumetricWeight,
        dimensions: `${metrics.length}x${metrics.breadth}x${metrics.height} cm`,
        etd: cand.etd || null,
        isSimulated: false,
      };
    }

    lastError = data.message || data.response?.data?.awb_assign_error || `Courier ${cand.courier_name || cand.courier_company_id} rejected AWB`;
    console.warn(`[Shiprocket AWB] Trying next cheapest Surface courier after rejection (${lastError})`);
  }

  throw new Error(lastError || 'Failed to assign cheapest Surface AWB via Shiprocket Production');
}

/**
 * Requests courier pickup for an AWB assigned shipment.
 * If today's pickup cutoff has passed, automatically retries for tomorrow.
 */
/**
 * Helper to normalize Shiprocket date strings (e.g. "12-Dec-2026" or "2026-12-12 16:02:55") to YYYY-MM-DD.
 */
function normalizeShiprocketDate(dateVal, fallbackDate) {
  if (!dateVal) return fallbackDate;
  const trimmed = String(dateVal).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return fallbackDate;
}

export async function requestShiprocketPickup(shipmentId, pickupDate = null, srOrderId = null) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  const token = await getShiprocketToken();

  const today = new Date();
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
  const datesToTry = pickupDate
    ? [pickupDate]
    : [today.toISOString().split('T')[0], tomorrow.toISOString().split('T')[0]];

  let lastData = null;
  for (const dateStr of datesToTry) {
    const res = await fetch(`${base}/courier/generate/pickup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        shipment_id: [Number(shipmentId)],
        pickup_date: [dateStr],
      }),
    });

    const data = await res.json();
    lastData = data;
    if (res.ok && data.pickup_status !== 0) {
      const tokenNum =
        data.response?.pickup_token_number ||
        data.response?.data?.pickup_token_number ||
        data.pickup_token_number ||
        'SCHEDULED';
      return {
        success: true,
        pickupStatus: 'SCHEDULED',
        pickupToken: tokenNum,
        pickupScheduledDate: normalizeShiprocketDate(data.response?.pickup_scheduled_date, dateStr),
        isSimulated: false,
      };
    }

    const msg = String(data?.message || data?.response?.data?.pickup_error || '');
    if (/already\s*(in\s*)?pickup/i.test(msg)) {
      let scheduledDate = dateStr;
      let pickupToken = 'SCHEDULED';
      if (srOrderId) {
        try {
          const orderRes = await fetch(`${base}/orders/show/${srOrderId}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (orderRes.ok) {
            const orderJson = await orderRes.json();
            const oData = orderJson?.data || {};
            const ship = Array.isArray(oData.shipments) ? oData.shipments[0] : oData.shipments;
            scheduledDate = normalizeShiprocketDate(
              oData.pickup_scheduled_date || ship?.pickup_scheduled_date || ship?.pickup_date,
              dateStr
            );
            pickupToken =
              ship?.pickup_token_number ||
              oData.pickup_token_number ||
              oData.manifest_id ||
              'SCHEDULED';
          }
        } catch {
          // Non-fatal fallback to dateStr
        }
      }
      return {
        success: true,
        alreadyQueued: true,
        pickupStatus: 'SCHEDULED',
        pickupToken,
        pickupScheduledDate: scheduledDate,
        isSimulated: false,
      };
    }
  }

  throw new Error(lastData?.message || lastData?.response?.data?.pickup_error || 'Failed to schedule courier pickup with Shiprocket Production');
}

/**
 * Generates shipping manifest PDF link from Shiprocket Production.
 * Falls back to /manifests/print if shipment is already manifested.
 */
export async function generateShiprocketManifest(shipmentId, srOrderId = null) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  try {
    const token = await getShiprocketToken();
    const res = await fetch(`${base}/manifests/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        shipment_id: [Number(shipmentId)],
      }),
    });

    const data = await res.json();
    let manifestUrl = data.manifest_url || null;
    let alreadyManifested = false;

    if (
      !manifestUrl &&
      srOrderId &&
      (data.already_manifested_shipment_ids?.length || /already\s*manifest/i.test(data.message || ''))
    ) {
      alreadyManifested = true;
      const printRes = await fetch(`${base}/manifests/print`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          order_ids: [Number(srOrderId)],
        }),
      });
      if (printRes.ok) {
        const printData = await printRes.json();
        manifestUrl = printData.manifest_url || null;
      }
    }

    return {
      success: !!manifestUrl,
      manifestUrl,
      alreadyManifested,
      isSimulated: false,
    };
  } catch (err) {
    console.error('[Shiprocket Manifest Generation Error]:', err.message);
    return {
      success: false,
      manifestUrl: null,
      error: err.message,
      isSimulated: false,
    };
  }
}

/**
 * Generates shipping label PDF link from Shiprocket Production
 */
export async function generateShiprocketLabel(shipmentId) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  try {
    const token = await getShiprocketToken();
    const res = await fetch(`${base}/courier/generate/label`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        shipment_id: [Number(shipmentId)],
      }),
    });

    const data = await res.json();
    const labelUrl = data.label_url || data.response?.label_url || null;
    return {
      success: !!labelUrl,
      labelUrl,
      message: labelUrl ? undefined : (data.message || data.response || 'No label URL generated'),
      isSimulated: false,
    };
  } catch (err) {
    console.error('[Shiprocket Label Generation Error]:', err.message);
    return {
      success: false,
      labelUrl: null,
      error: err.message,
      isSimulated: false,
    };
  }
}

/**
 * Tracks shipment using live Shiprocket AWB tracking
 */
export async function trackShiprocketOrder({ orderId, shipmentId, awbCode }) {
  if (!awbCode) {
    return {
      tracking_data: {
        track_status: 1,
        shipment_status: 1,
        shipment_track: [
          {
            id: 1,
            current_status: 'Order Confirmed - Preparing at Studio',
            status: 'CONFIRMED',
            origin: 'Patna Hub',
            destination: 'Customer City',
            courier_name: 'Pending Assignment upon Dispatch',
            awb_code: null,
          },
        ],
        shipment_track_activities: [
          { date: new Date().toISOString(), activity: 'Order placed & preparing for dispatch', location: 'Sonu Studio, Patna' },
        ],
        isSimulated: false,
      },
    };
  }

  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  try {
    const token = await getShiprocketToken();
    const res = await fetch(`${base}/courier/track/awb/${encodeURIComponent(awbCode)}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });

    const data = await res.json();
    if (res.ok && data.tracking_data) {
      return {
        ...data,
        isSimulated: false,
      };
    }
  } catch (err) {
    console.error('[Shiprocket Tracking Error]:', err.message);
  }

  return {
    tracking_data: null,
    error: 'Live Shiprocket tracking temporarily unavailable',
    isSimulated: false,
  };
}

export async function cancelShiprocketOrder(shiprocketOrderId) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  try {
    const token = await getShiprocketToken();
    const res = await fetch(`${base}/orders/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ids: [Number(shiprocketOrderId)] }),
    });

    const data = await res.json();
    return {
      success: res.ok,
      message: data.message || (res.ok ? 'Order cancelled in Shiprocket Production' : 'Cancellation failed'),
      isSimulated: false,
    };
  } catch (err) {
    console.error('[Shiprocket Cancel Error]:', err.message);
    return {
      success: false,
      message: err.message,
      isSimulated: false,
    };
  }
}

/**
 * Cancels a specific shipment AWB in Shiprocket Production
 */
export async function cancelShiprocketAwb(awbCode) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  try {
    const token = await getShiprocketToken();
    const res = await fetch(`${base}/orders/cancel/shipment/awbs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ awbs: [String(awbCode)] }),
    });

    const data = await res.json();
    return {
      success: res.ok,
      message: data.message || (res.ok ? 'Shipment AWB cancelled in Shiprocket Production' : 'Cancellation failed'),
      data,
      isSimulated: false,
    };
  } catch (err) {
    console.error('[Shiprocket Cancel AWB Error]:', err.message);
    return {
      success: false,
      message: err.message,
      isSimulated: false,
    };
  }
}

/**
 * Fetches COD Remittance details (bank payout UTR, remittance status, and date) from Shiprocket Production API
 */
export async function getShiprocketRemittanceDetails(srOrderId) {
  const base = process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in/v1/external';
  const token = await getShiprocketToken();

  const res = await fetch(`${base}/orders/show/${encodeURIComponent(srOrderId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch remittance details from Shiprocket (HTTP ${res.status})`);
  }

  const json = await res.json();
  const d = json.data || {};

  return {
    success: true,
    remittanceStatus: d.remittance_status || 'PENDING',
    remittanceUtr: d.remittance_utr || null,
    remittanceDate: d.remittance_date || null,
    codAmount: Number(d.net_total || d.total || 0),
    isCod: d.cod === 1,
    deliveredDate: d.delivered_date || d.shipments?.delivered_date || null,
    courierName: d.shipments?.courier || null,
    invoiceNo: d.invoice_no || null,
    invoiceLink: d.shipments?.invoice_link || null,
  };
}
