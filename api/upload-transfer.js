/**
 * /api/upload-transfer — Upload bukti transfer + update order payment_status
 *
 * Receives base64 image, uploads to Supabase Storage bucket `transfer-proofs`,
 * then updates the order with the public URL and sets payment_status = 'uploaded'.
 * For digital products: sends order data to BotWA Digital.
 *
 * Env vars:
 *   BOTWA_DIGITAL_URL   — base URL BotWA Digital (cth: https://botwadigital.vercel.app)
 *   ORDERADSY_SECRET    — shared secret dengan BotWA Digital
 */

const SUPABASE_URL = process.env.SUPABASE_URL  || 'https://bdoodcaxizksnhxunjky.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJkb29kY2F4aXprc25oeHVuamt5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODgzNTIxNzYsImV4cCI6MjEwMzkyODE3Nn0.5OX4tunpCbAbaMb7NtEDiuxpxtHw8LoCC4iN1A4Dkds';

const BOTWA_DIGITAL_URL = process.env.BOTWA_DIGITAL_URL;
const ORDERADSY_SECRET  = process.env.ORDERADSY_SECRET;

// Use service key for storage upload if available, else anon
const STORAGE_KEY = SUPABASE_SERVICE_KEY || SUPABASE_KEY;

const BUCKET = 'transfer-proofs';

const SB_HEADERS = {
  'Content-Type': 'application/json',
  'apikey': STORAGE_KEY,
  'Authorization': `Bearer ${STORAGE_KEY}`,
};

function normalizeWA(hp) {
  let n = (hp || '').replace(/\D/g, '');
  if (n.startsWith('0')) n = '62' + n.slice(1);
  if (n.startsWith('8')) n = '62' + n;
  if (!n.startsWith('62')) n = '62' + n;
  return n;
}

async function sendToBotwaDigital(payload) {
  if (!BOTWA_DIGITAL_URL || !ORDERADSY_SECRET) {
    console.log('[upload-transfer] BOTWA_DIGITAL_URL or ORDERADSY_SECRET not set, skip');
    return;
  }

  const url = BOTWA_DIGITAL_URL.replace(/\/+$/, '') + '/api/order-masuk';

  // Retry up to 2x (total 3 attempts) with same order_id — idempotent
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-orderadsy-secret': ORDERADSY_SECRET,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000), // 10s timeout
      });
      const body = await r.text();
      if (r.ok) {
        console.log('[BotWA Digital] OK attempt', attempt, body);
        return;
      }
      console.error('[BotWA Digital] attempt', attempt, 'status', r.status, body);
    } catch (e) {
      console.error('[BotWA Digital] attempt', attempt, 'error:', e.message);
    }
    // Wait 1s before retry
    if (attempt < 3) await new Promise(r => setTimeout(r, 1000));
  }
  console.error('[BotWA Digital] all 3 attempts failed for order', payload.order_id);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { order_id, file_base64, file_name, file_type, bank_index } = req.body || {};

  if (!order_id || !file_base64) {
    return res.status(400).json({ error: 'order_id dan file_base64 wajib' });
  }

  try {
    // Strip data URL prefix: "data:image/jpeg;base64,..." → raw base64
    const base64Data = file_base64.includes(',') ? file_base64.split(',')[1] : file_base64;
    const buffer = Buffer.from(base64Data, 'base64');

    // Validate size (max 5MB)
    if (buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Ukuran file maksimal 5MB' });
    }

    // Generate unique filename
    const ext = (file_name || 'image.jpg').split('.').pop() || 'jpg';
    const fileName = `${order_id}_${Date.now()}.${ext}`;
    const contentType = file_type || 'image/jpeg';

    // Upload to Supabase Storage
    const uploadRes = await fetch(
      `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${fileName}`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${STORAGE_KEY}`,
          'Content-Type': contentType,
          'x-upsert': 'true',
        },
        body: buffer,
      }
    );

    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      console.error('[upload-transfer] Storage error:', errText);
      return res.status(500).json({ error: 'Gagal upload ke storage: ' + errText });
    }

    // Build public URL
    const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${fileName}`;

    // Update order: set transfer_proof_url + payment_status
    const patchBody = {
      transfer_proof_url: publicUrl,
      payment_status: 'uploaded',
    };
    if (typeof bank_index === 'number') {
      patchBody.transfer_bank_index = bank_index;
    }

    // Transfer page = selalu digital → ubah status ke pending biar muncul di dashboard
    patchBody.status = 'pending';

    const patchRes = await fetch(
      `${SUPABASE_URL}/rest/v1/orders?id=eq.${order_id}`,
      {
        method: 'PATCH',
        headers: { ...SB_HEADERS, 'Prefer': 'return=minimal' },
        body: JSON.stringify(patchBody),
      }
    );

    if (!patchRes.ok) {
      console.error('[upload-transfer] Patch error:', await patchRes.text());
    }

    // Fetch order + product untuk kirim ke BotWA Digital
    const orderRes = await fetch(
      `${SUPABASE_URL}/rest/v1/orders?id=eq.${order_id}&select=id,product_id,customer_name,customer_wa,selected_package,closing_value,products(slug)&limit=1`,
      { headers: SB_HEADERS }
    );
    const orders = orderRes.ok ? await orderRes.json() : [];
    const order = orders[0];

    if (order?.products?.slug) {
      const pkg = order.selected_package;
      sendToBotwaDigital({
        order_id:    order_id,
        kode_produk: order.products.slug,
        paket:       pkg?.label || null,
        nama:        order.customer_name || '',
        wa:          normalizeWA(order.customer_wa),
        total:       order.closing_value || pkg?.price || 0,
        bukti_url:   publicUrl,
      }).catch(() => {});
    }

    return res.status(200).json({ ok: true, url: publicUrl });

  } catch (e) {
    console.error('[upload-transfer]', e.message);
    return res.status(500).json({ error: e.message });
  }
};
