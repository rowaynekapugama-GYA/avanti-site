// /api/checkout?action=config|quote|create|status|paypal-return|simulate
import { config, db, handle, json, html, redirect, readJson, HttpError, escHtml as e, money, clientIp, storageSign } from './_lib/core.js';
import { quote, createPendingOrder, loadOrder } from './_lib/orders.js';
import { stripeCheckout, paypalCheckout, paypalCapture, stripeSign } from './_lib/payments.js';
import { markPaid, receiveArtwork } from './_lib/effects.js';
import { customerView } from './_lib/shipping/engine.js';
import { receive } from './webhooks.js';
import { discountsReady } from './_lib/discounts.js';
import { invoicesReady, signedFile } from './_lib/invoices.js';
import { publicEyelets } from './_lib/eyelets.js';

const UPLOAD_OK = ['paid', 'in_production'];   // artwork can be added online until the order is dispatched

function providers(cfg) {
  const list = [];
  if (cfg.stripe.enabled) list.push({ id: 'stripe', label: 'Card, Apple Pay or Google Pay', test: cfg.stripe.testMode });
  if (cfg.paypal.enabled) list.push({ id: 'paypal', label: 'PayPal', test: cfg.paypal.env !== 'live' });
  if (cfg.simulator) list.push({ id: 'simulator', label: 'Test payment (no money changes hands)', test: true });
  return list;
}

export const GET = handle(async (req) => {
  const cfg = config(), u = new URL(req.url), action = u.searchParams.get('action');
  if (action === 'config') {
    // What the storefront needs before it can show checkout and the Eyelets dropdown. Nothing in it is about
    // the visitor, so Vercel's edge keeps a copy for a minute (and serves the last copy while it fetches a new
    // one), which lets the product page show the eyelets straight away. The feature checks run side by side.
    // A failed check is never kept: that answer goes out uncached so the next visitor asks again.
    const connected = !!(cfg.supabaseUrl && cfg.serviceKey);
    let failed = false;
    const check = p => p.catch(() => { failed = true; return null; });
    const d = connected ? db(cfg) : null;
    const [discounts, invoices, eyelets] = connected ? await Promise.all([
      check(discountsReady(d, cfg)),   // the "Have a discount code?" box: codes switched on and the table there
      check(invoicesReady(d, cfg)),    // tax invoices: checkout asks business buyers for their name and ABN (optional)
      check(publicEyelets(d, cfg)),    // the dropdown's choices for products ticked to show it (priced again at checkout)
    ]) : [false, false, null];
    return json({ providers: connected ? providers(cfg) : [], currency: 'AUD', discounts: !!discounts, ...(invoices ? { invoices: true } : {}),
      ...(eyelets ? { eyelets } : {}) }, 200,
      connected && !failed ? { 'Cache-Control': 'public, max-age=0, s-maxage=60, stale-while-revalidate=86400' } : {});
  }

  if (action === 'status') {
    const d = db(cfg), o = await loadOrder(d, u.searchParams.get('id') || '');
    if (!o || o.public_token !== u.searchParams.get('t')) throw new HttpError(404, 'Order not found.');
    const { trackingUrl } = await import('./_lib/email.js');
    return json({ number: o.number, status: o.status, email: o.email, created_at: o.created_at, paid_at: o.paid_at,
      items: o.items.map(i => ({ id: i.id, name: i.name, options: i.options, qty: i.qty, line_cents: i.line_cents, artwork_later: !!(i.artwork && i.artwork.later),
        artwork_files: ((i.artwork && i.artwork.files) || []).filter(f => f.path).map(f => f.name) })),
      can_upload_artwork: UPLOAD_OK.includes(o.status),
      subtotal_cents: o.subtotal_cents, delivery_cents: o.delivery_cents, delivery_method: o.delivery_method, total_cents: o.total_cents, gst_cents: o.gst_cents,
      discount_code: o.discount_code || null, product_discount_cents: o.product_discount_cents || 0, shipping_discount_cents: o.shipping_discount_cents || 0,
      delivery_quote_required: o.delivery_quote_required, carrier: o.carrier, tracking_number: o.tracking_number, tracking_url: trackingUrl(o) || null,
      ...(o.invoice_pdf_path ? { invoice_number: o.invoice_number } : {}), ...(o.refunded_cents ? { refunded_cents: o.refunded_cents } : {}) });
  }

  // The customer's tax invoice: their order link (with its private token) opens a fresh signed link that
  // expires after 10 minutes. The PDF itself is never public.
  if (action === 'invoice') {
    const d = db(cfg), o = await loadOrder(d, u.searchParams.get('order') || '');
    if (!o || o.public_token !== u.searchParams.get('t') || !o.invoice_pdf_path) throw new HttpError(404, 'Invoice not found.');
    return redirect(await signedFile(cfg, o.invoice_pdf_path, 600), 302);
  }

  // PayPal sends the customer back here after they approve. We capture server-side; the payment
  // only counts once PayPal confirms the capture (and the webhook would do the same if this fails).
  if (action === 'paypal-return') {
    const d = db(cfg), o = await loadOrder(d, u.searchParams.get('order') || '');
    if (!o) return redirect(`${cfg.siteUrl}/#/checkout?cancelled=1`);
    const page = `${cfg.siteUrl}/#/order/${o.id}?t=${o.public_token}&paid=1`;
    if (o.status !== 'pending_payment' || u.searchParams.get('token') !== o.provider_session_id) return redirect(page);
    const cap = await paypalCapture(cfg, o.provider_session_id, o.id);
    if (cap.completed) await markPaid(d, o, { actor: 'paypal:capture', providerRef: cap.captureId, providerStatus: cap.status, amountCents: Math.round(Number(cap.amount) * 100) }, cfg);
    else await d.insert('order_events', { order_id: o.id, from_status: o.status, to_status: o.status, actor: 'paypal:capture', note: `PayPal capture not completed (${cap.status})` });
    return redirect(page);
  }

  if (action === 'simulate') {
    if (!cfg.simulator) throw new HttpError(404, 'Not found');
    const d = db(cfg), o = await loadOrder(d, u.searchParams.get('order') || '');
    if (!o || o.public_token !== u.searchParams.get('t')) throw new HttpError(404, 'Order not found.');
    return html(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test payment</title>
<body style="font-family:system-ui,sans-serif;background:#f4f2ee;margin:0;padding:40px 16px"><div style="max-width:440px;margin:auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 8px 30px rgba(0,0,0,.08)">
<p style="margin:0 0 6px;font:600 12px monospace;color:#C41E2A;letter-spacing:.08em">TEST PAYMENT · NO MONEY CHANGES HANDS</p>
<h1 style="margin:0 0 6px;font-size:22px">Order ${e(o.number)}</h1><p style="margin:0 0 18px;color:#555">${e(o.email)}</p>
<p style="font-size:28px;font-weight:700;margin:0 0 22px">${money(o.total_cents)} <small style="font-size:14px;color:#777">AUD</small></p>
<form method="post" action="/api/checkout?action=simulate&order=${o.id}&t=${o.public_token}" style="display:flex;gap:10px">
<button name="result" value="paid" style="flex:1;padding:12px;border:0;border-radius:999px;background:#C41E2A;color:#fff;font-weight:700;cursor:pointer">Pay (test)</button>
<button name="result" value="declined" style="flex:1;padding:12px;border:1px solid #ccc;border-radius:999px;background:#fff;cursor:pointer">Decline</button></form>
<p style="font-size:13px;color:#777;margin:18px 0 0">This page stands in for Stripe or PayPal on the staging site. Paying sends a signed payment webhook to the shop, exactly as Stripe would, and the order is marked paid only when that webhook is accepted.</p></div></body>`);
  }
  throw new HttpError(404, 'Unknown action');
});

export const POST = handle(async (req) => {
  const cfg = config(), u = new URL(req.url), action = u.searchParams.get('action');

  // Artwork the customer said they'd send later, uploaded from the link in their email.
  // The browser uploads the files to the private artwork store first, then reports them here.
  if (action === 'artwork') {
    const b = await readJson(req), d = db(cfg), o = await loadOrder(d, b.id || '');
    if (!o || o.public_token !== b.t) throw new HttpError(404, 'Order not found.');
    if (!UPLOAD_OK.includes(o.status)) throw new HttpError(409, `This order is ${o.status === 'dispatched' || o.status === 'delivered' ? 'already on its way' : 'no longer active'}, so artwork can't be added online. Please call us.`);
    const item = o.items.find(i => String(i.id) === String(b.item_id));
    if (!item) throw new HttpError(404, 'That item is not part of this order.');
    const files = (Array.isArray(b.files) ? b.files : []).slice(0, 6).map(f => ({ name: String(f.name || '').slice(0, 200) || 'artwork', path: String(f.path || ''), size: Number.isFinite(+f.size) && +f.size > 0 ? Math.round(+f.size) : null }));
    if (!files.length) throw new HttpError(400, 'Choose your artwork file first.');
    if (((item.artwork && item.artwork.files) || []).filter(f => f.path).length + files.length > 12) throw new HttpError(409, "We've already got several files for this item. If you need to change them, please call us.");
    for (const f of files) {
      if (!/^incoming\/[\w-]{8,64}\/[^/]{1,240}$/.test(f.path)) throw new HttpError(400, "That upload didn't work. Please try again.");
      try { await storageSign(cfg, 'artwork', f.path, 60); }   // the file must really be in the store
      catch (err) { throw new HttpError(400, `We couldn't find ${f.name}. Please upload it again.`); }
    }
    await receiveArtwork(d, o, item, files, cfg);
    const left = o.items.filter(i => i.artwork && i.artwork.later && !(i.artwork.files || []).some(f => f.path)).length;
    return json({ ok: true, remaining: left });
  }

  if (action === 'quote') {
    const body = await readJson(req);
    const q = await quote(db(cfg), body);
    return json({ lines: q.lines.map(l => ({ slug: l.product_slug, name: l.name, qty: l.qty, unit_cents: l.unit_cents, line_cents: l.line_cents })),
      delivery_cents: q.deliveryCents, subtotal_cents: q.subtotal, total_cents: q.total, gst_cents: q.gst,
      product_discount_cents: q.productDiscount, shipping_discount_cents: q.shippingDiscount,
      // the code as the server sees it: applied (with what it takes off) or not usable (with the message)
      discount: q.discount ? { code: q.discount.code, ok: q.discount.ok, message: q.discount.message || null, applies_to: q.discount.applies_to || null,
        shipping_pending: !!q.discount.shipping_pending } : null,
      // one method, the price only; never the internal working
      shipping: q.shipping ? customerView(q.shipping) : { ok: false, method: 'Standard Delivery', needs_postcode: true } });
  }

  if (action === 'create') {
    const body = await readJson(req);
    const available = providers(cfg).map(p => p.id);
    if (!available.includes(body.provider)) throw new HttpError(400, 'Please choose a payment method.');
    const d = db(cfg);
    const { order, quote: q } = await createPendingOrder(d, body);
    let session;
    if (body.provider === 'stripe') session = await stripeCheckout(cfg, order, q);
    else if (body.provider === 'paypal') session = await paypalCheckout(cfg, order, q);
    else session = { sessionId: `sim_${order.id}`, url: `${cfg.siteUrl}/api/checkout?action=simulate&order=${order.id}&t=${order.public_token}` };
    await d.update('orders', `id=eq.${order.id}`, { provider_session_id: session.sessionId });
    return json({ order_id: order.id, number: order.number, token: order.public_token, redirect_url: session.url }, 201);
  }

  if (action === 'simulate') {
    if (!cfg.simulator) throw new HttpError(404, 'Not found');
    const d = db(cfg), o = await loadOrder(d, u.searchParams.get('order') || '');
    if (!o || o.public_token !== u.searchParams.get('t')) throw new HttpError(404, 'Order not found.');
    const form = new URLSearchParams(await req.text());
    if (form.get('result') !== 'paid') return redirect(`${cfg.siteUrl}/#/checkout?cancelled=1`);
    // Build the same event Stripe would send, sign it, and hand it to the real webhook handler.
    const event = { id: `evt_sim_${o.id}`, type: 'checkout.session.completed', data: { object: {
      id: o.provider_session_id, object: 'checkout.session', client_reference_id: o.id, metadata: { order_id: o.id, order_number: o.number },
      payment_status: 'paid', payment_intent: `pi_sim_${o.id.slice(0, 8)}`, amount_total: o.total_cents, currency: 'aud' } } };
    const raw = JSON.stringify(event);
    await receive('simulator', new Request(`${cfg.siteUrl}/api/webhooks?provider=simulator`, { method: 'POST', body: raw,
      headers: { 'stripe-signature': stripeSign(raw, cfg.simulatorSecret), 'x-forwarded-for': clientIp(req) || '' } }));
    return redirect(`${cfg.siteUrl}/#/order/${o.id}?t=${o.public_token}&paid=1`);
  }
  throw new HttpError(404, 'Unknown action');
});
