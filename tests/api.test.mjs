// API tests: checkout, webhooks, order states, emails, consent, campaigns, automations.
// Needs a Supabase database with the schema, migrations and seed loaded (a local copy is fine).
//   TEST_SUPABASE_URL=... TEST_SERVICE_KEY=... TEST_ANON_KEY=... TEST_ADMIN_EMAIL=... TEST_ADMIN_PASSWORD=...
//   TEST_EDITOR_EMAIL=... node --test tests/api.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { startMocks } from './mock-providers.mjs';
import { SEED } from '../api/_lib/shipping/seed.js';

const T = process.env;
const mocks = await startMocks();
Object.assign(process.env, {
  SITE_URL: 'https://shop.test', SUPABASE_URL: T.TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: T.TEST_SERVICE_KEY, SUPABASE_ANON_KEY: T.TEST_ANON_KEY,
  STRIPE_SECRET_KEY: 'rk_test_123', STRIPE_WEBHOOK_SECRET: 'whsec_test_stripe', STRIPE_API_BASE: mocks.url,
  PAYPAL_CLIENT_ID: 'pp-client', PAYPAL_CLIENT_SECRET: 'pp-secret', PAYPAL_WEBHOOK_ID: 'WH-1', PAYPAL_API_BASE: mocks.url,
  PAYMENTS_SIMULATOR: 'true', RESEND_API_KEY: 're_test_key', RESEND_API_BASE: mocks.url, ADMIN_NOTIFICATION_EMAIL: 'info@avantiprint.com.au', SHIPPING_REQUIRE_APPROVAL: 'false',
  RESEND_WEBHOOK_SECRET: 'whsec_' + Buffer.from('resend-test-secret-32-bytes-long!!').toString('base64'),
  CRON_SECRET: 'cron-test-secret', BUSINESS_ABN: '12 345 678 901', BUSINESS_ADDRESS: '1 Test St, Smithfield NSW 2164',
});
const checkout = await import('../api/checkout.js');
const webhooks = await import('../api/webhooks.js');
const admin = await import('../api/admin.js');
const emailApi = await import('../api/email.js');
const cron = await import('../api/cron.js');
const { stripeSign } = await import('../api/_lib/payments.js');
const { svixSign } = await import('../api/_lib/email.js');
const { db, config } = await import('../api/_lib/core.js');
const { loadCatalogue, unitCents, loadOrder: loadOrderForTest } = await import('../api/_lib/orders.js');
const mk = await import('../api/_lib/marketing.js');
const d = db();

// ---------- helpers ----------
// give a category a delivery rate (orders can't be paid with unpriced delivery)
async function rateFor(category) {
  await d.insert('shipping_classes', [{ slug: 'test-packaging', label: 'Packaging', courier: false, position: 9 }], { onConflict: 'slug', ignore: true });
  if (!(await d.select('shipping_rates', 'select=id&class_slug=eq.test-packaging')).length) await d.insert('shipping_rates', { class_slug: 'test-packaging', label: 'Metro', amount: 20, position: 0 });
  await d.update('categories', `slug=eq.${category}`, { shipping_class: 'test-packaging' });
}
async function call(fn, path, { method = 'GET', body, headers = {}, form } = {}) {
  const init = { method, headers: { ...headers } };
  if (form) { init.body = new URLSearchParams(form).toString(); init.headers['content-type'] = 'application/x-www-form-urlencoded'; }
  else if (body !== undefined) { init.body = typeof body === 'string' ? body : JSON.stringify(body); init.headers['content-type'] = init.headers['content-type'] || 'application/json'; }
  const r = await fn(new Request('https://shop.test' + path, init));
  const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}
async function token(email, password) {
  const r = await fetch(`${T.TEST_SUPABASE_URL}/auth/v1/token?grant_type=password`, { method: 'POST',
    headers: { apikey: T.TEST_ANON_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return (await r.json()).access_token;
}
const auth = t => ({ authorization: `Bearer ${t}` });
async function reset() {
  for (const t of ['webhook_events', 'email_log', 'automation_sends', 'consent_log', 'order_events', 'order_items', 'orders', 'customers', 'campaigns', 'segments', 'audit_log'])
    await d.remove(t, ['webhook_events', 'order_events', 'order_items', 'consent_log', 'automation_sends', 'audit_log'].includes(t) ? 'id=gte.0' : 'id=not.is.null');
  await d.update('automation_flows', 'key=not.is.null', { enabled: false });
  try { await d.remove('app_flags', 'key=not.is.null'); } catch (e) {}
  for (const [key, delay_hours] of [['welcome', 0], ['abandoned_cart', 24], ['post_purchase', 1440], ['win_back', 4320]]) await d.update('automation_flows', `key=eq.${key}`, { delay_hours });
  await d.update('automation_flows', 'key=eq.post_purchase', { categories: ['mailer-boxes', 'shipping-cartons'] });
  mocks.state.emails.length = 0; mocks.state.stripeSessions.length = 0;
}
const CUSTOMER = { email: 'Jo.Buyer@Example.com', name: 'Jo Buyer', phone: '0400 000 000',
  address: { line1: '12 Print St', suburb: 'Smithfield', state: 'NSW', postcode: '2164' } };
const LINE_BANNER = { slug: 'pull-up-banner', qty: 5, opts: {}, price: 1 };           // tiered: 5+ at $108
const LINE_TOPPER = { slug: 'name-and-age-cake-topper', qty: 1, opts: { Name: 'Liam', Age: '21', Colour: 'Gold Mirror' } };
async function newOrder(provider = 'simulator', extra = {}) {
  const r = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: {
    provider, customer: CUSTOMER, lines: [LINE_BANNER], delivery: { 'pull-up-banners': 'Metro NSW delivery' }, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { ...r.data, row: await d.one('orders', `select=*&id=eq.${r.data.order_id}`) };
}
function stripeEvent(order, type = 'checkout.session.completed', obj = {}, id = `evt_${Math.random().toString(36).slice(2)}`) {
  const ev = { id, type, data: { object: { id: order.row.provider_session_id, client_reference_id: order.order_id, metadata: { order_id: order.order_id },
    payment_status: 'paid', payment_intent: `pi_${order.order_id.slice(0, 8)}`, amount_total: order.row.total_cents, ...obj } } };
  return JSON.stringify(ev);
}
const postStripe = (raw, sig) => call(webhooks.POST, '/api/webhooks?provider=stripe', { method: 'POST', body: raw, headers: { 'stripe-signature': sig ?? stripeSign(raw, 'whsec_test_stripe') } });
const events = async id => d.select('order_events', `select=*&order_id=eq.${id}&order=id`);
const logs = async q => d.select('email_log', `select=*&${q}&order=created_at`);

let adminToken, editorToken;
before(async () => { await reset(); adminToken = await token(T.TEST_ADMIN_EMAIL, T.TEST_ADMIN_PASSWORD); editorToken = await token(T.TEST_EDITOR_EMAIL, T.TEST_ADMIN_PASSWORD); });
after(() => mocks.close());

// ======================= PR 1: pricing, checkout, payments =======================
test('server prices match the storefront for every product, option and quantity', async () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/storefront-prices.json', import.meta.url)));
  const cat = await loadCatalogue(d, cases.map(c => c.slug));
  const bad = cases.filter(c => unitCents(cat.products[c.slug], c.qty, c.opts) !== Math.round(c.price * 100));
  assert.equal(bad.length, 0, `mismatches: ${JSON.stringify(bad.slice(0, 3))}`);
  assert.ok(cases.length > 1000);
});

test('checkout config lists the enabled providers; restricted test keys count as test mode', async () => {
  const r = await call(checkout.GET, '/api/checkout?action=config');
  assert.deepEqual(r.data.providers.map(p => p.id), ['stripe', 'paypal', 'simulator']);
  assert.equal(r.data.providers[0].test, true);
});

test('checkout recalculates prices on the server and ignores prices sent by the browser', async () => {
  await reset();
  const o = await newOrder('simulator', { lines: [{ ...LINE_BANNER, unit_price: 0.01, price: 0.01 }] });
  assert.match(o.number, /^AVP-\d{4,}$/);
  assert.equal(o.row.status, 'pending_payment');
  assert.equal(o.row.subtotal_cents, 5 * 10800);             // 5+ tier
  // delivery comes from the shipping calculator, ex GST in whole dollars, plus GST
  const ship = o.row.shipping_quote;
  assert.equal(ship.ok, true); assert.equal(ship.zone.name, 'Sydney Metro'); assert.equal(ship.postcode, '2164');
  assert.equal(o.row.shipping_ex_gst_cents % 100, 0); assert.equal(o.row.delivery_cents, o.row.shipping_ex_gst_cents + ship.gst_cents);
  assert.equal(ship.gst_cents, o.row.shipping_ex_gst_cents / 10);
  assert.equal(o.row.delivery_method, 'Standard Delivery'); assert.equal(o.row.shipping_config_version, ship.config_version);
  assert.equal(o.row.total_cents, 5 * 10800 + o.row.delivery_cents);
  assert.equal(o.row.gst_cents, Math.round(5 * 10800 / 11) + ship.gst_cents);
  assert.equal(o.row.email, 'jo.buyer@example.com');
  assert.match(o.redirect_url, /action=simulate/);
  const ev = await events(o.order_id);
  assert.equal(ev[0].to_status, 'pending_payment'); assert.equal(ev[0].actor, 'customer');
});

test('checkout rejects bad input with a plain message', async () => {
  const bad = async (body, re) => { const r = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'simulator', customer: CUSTOMER, lines: [LINE_BANNER], delivery: { 'pull-up-banners': 'Metro NSW delivery' }, ...body } });
    assert.equal(r.status, 400); assert.match(r.data.error, re); };
  await bad({ provider: 'bitcoin' }, /payment method/);
  await bad({ customer: { ...CUSTOMER, address: { ...CUSTOMER.address, postcode: '21' } } }, /postcode/);
  await bad({ customer: { ...CUSTOMER, email: 'nope' } }, /email/);
  await bad({ lines: [] }, /empty/);
  await bad({ lines: [{ slug: 'custom-branded-mailer-boxes', qty: 1, opts: { Material: 'Unobtainium' } }] }, /choose all options|not available/);
  await bad({ lines: [{ slug: 'no-such-product', qty: 1 }] }, /no longer available/);
  await bad({ customer: { ...CUSTOMER, address: { ...CUSTOMER.address, state: 'WA', postcode: '6000' } } }, /Delivery pricing is currently unavailable for your postcode/);
});

test('checkout quote: one Standard Delivery price for the postcode, never the working', async () => {
  const lines = [{ slug: 'wallpaper-sample', qty: 1, opts: {} }, LINE_BANNER];
  let q = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines } });
  assert.equal(q.status, 200, JSON.stringify(q.data)); assert.equal(q.data.shipping.needs_postcode, true); assert.equal(q.data.delivery_cents, 0);
  q = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines, postcode: '2164' } });
  assert.deepEqual(Object.keys(q.data.shipping).sort(), ['ex_gst_cents', 'gst_cents', 'inc_gst_cents', 'method', 'ok']);
  assert.equal(q.data.shipping.method, 'Standard Delivery'); assert.equal(q.data.delivery_cents, q.data.shipping.inc_gst_cents);
  q = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines, postcode: '6000' } });
  assert.deepEqual(q.data.shipping, { ok: false, method: 'Standard Delivery', message: 'Delivery pricing is currently unavailable for your postcode. Please contact us for a shipping quote.' });
  assert.equal(q.data.delivery_cents, 0);
});

test('Stripe: session created with the right amounts, then paid only by a signed webhook', async () => {
  await reset();
  const o = await newOrder('stripe', { lines: [LINE_BANNER, LINE_TOPPER], delivery: { 'pull-up-banners': 'Regional NSW delivery', 'cake-toppers': 'Express delivery' } });
  const s = mocks.state.stripeSessions.at(-1);
  assert.equal(s.params['metadata[order_id]'], o.order_id);
  assert.equal(s.params['line_items[0][price_data][unit_amount]'], '10800');
  assert.equal(s.params['line_items[0][quantity]'], '5');
  assert.equal(s.params['line_items[2][price_data][product_data][name]'], 'Delivery');
  assert.equal(s.params['line_items[2][price_data][unit_amount]'], String(o.row.delivery_cents));
  assert.equal(s.params.currency, 'aud'); assert.equal(s.idempotency, `checkout-${o.order_id}`);
  assert.match(s.params.success_url, new RegExp(`#/order/${o.order_id}\\?t=`));
  assert.equal(o.redirect_url, `https://checkout.stripe.test/c/pay/${s.id}`);

  // landing on the success page does nothing by itself
  let st = await call(checkout.GET, `/api/checkout?action=status&id=${o.order_id}&t=${o.token}`);
  assert.equal(st.data.status, 'pending_payment');
  // forged or stale signatures are refused
  const raw = stripeEvent(o);
  assert.equal((await postStripe(raw, stripeSign(raw, 'whsec_wrong'))).status, 400);
  assert.equal((await postStripe(raw, stripeSign(raw, 'whsec_test_stripe', Math.floor(Date.now() / 1000) - 3600))).status, 400);
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'pending_payment');
  // the real webhook marks it paid, records the customer and emails a confirmation
  const r = await postStripe(raw);
  assert.equal(r.status, 200); assert.equal(r.data.result, 'processed');
  st = await call(checkout.GET, `/api/checkout?action=status&id=${o.order_id}&t=${o.token}`);
  assert.equal(st.data.status, 'paid');
  const row = await d.one('orders', `select=*&id=eq.${o.order_id}`);
  assert.equal(row.provider_ref, `pi_${o.order_id.slice(0, 8)}`); assert.ok(row.customer_id);
  assert.deepEqual((await events(o.order_id)).map(e => `${e.to_status}:${e.actor}`), ['pending_payment:customer', 'paid:webhook:stripe']);
  const mail = mocks.state.emails.filter(m => m.to[0] === 'jo.buyer@example.com');
  assert.equal(mail.length, 1); assert.match(mail[0].subject, /Order confirmed: AVP-/);
  assert.equal(mail[0].reply_to, 'info@avantiprint.com.au'); assert.match(mail[0].from, /no-reply@avantiprint\.com\.au/);
  assert.match(mail[0].text, /Banner/); assert.match(mail[0].html, /Includes GST/);
  // the same webhook again (Stripe retries) is ignored: no second email
  const again = await postStripe(raw);
  assert.equal(again.data.duplicate, true);
  assert.equal(mocks.state.emails.filter(m => m.to[0] === 'jo.buyer@example.com').length, 1);
  // a different event id for the same payment is also harmless
  await postStripe(stripeEvent(o));
  assert.deepEqual(noCopies(await logs(`order_id=eq.${o.order_id}`)).map(l => l.template), ['order-paid', 'order-new-staff']);
  assert.equal(copyMail().length, 1);   // and one copy of the confirmation to Avanti, not repeated
});

test('Stripe: payments from the old website are ignored', async () => {
  const raw = JSON.stringify({ id: 'evt_woo_1', type: 'checkout.session.completed', data: { object: { id: 'cs_woo', payment_status: 'paid', amount_total: 5000, metadata: { order_id: '4521' } } } });
  const r = await postStripe(raw);
  assert.equal(r.status, 200); assert.equal(r.data.result, 'ignored');
});

test('Stripe: wrong amount, unpaid sessions and refunds', async () => {
  await reset();
  const a = await newOrder('stripe');
  await postStripe(stripeEvent(a, 'checkout.session.completed', { amount_total: 100 }));
  assert.equal((await d.one('orders', `select=status&id=eq.${a.order_id}`)).status, 'pending_payment');
  assert.match((await events(a.order_id)).at(-1).note, /does not match/);
  const b = await newOrder('stripe');
  await postStripe(stripeEvent(b, 'checkout.session.completed', { payment_status: 'unpaid' }));
  assert.equal((await d.one('orders', `select=status&id=eq.${b.order_id}`)).status, 'pending_payment');
  await postStripe(stripeEvent(b, 'checkout.session.async_payment_succeeded'));
  assert.equal((await d.one('orders', `select=status&id=eq.${b.order_id}`)).status, 'paid');
  await postStripe(JSON.stringify({ id: 'evt_ref_part', type: 'charge.refunded', data: { object: { payment_intent: `pi_${b.order_id.slice(0, 8)}`, amount: b.row.total_cents, amount_refunded: 1000, refunded: false } } }));
  assert.equal((await d.one('orders', `select=status&id=eq.${b.order_id}`)).status, 'paid');
  await postStripe(JSON.stringify({ id: 'evt_ref_full', type: 'charge.refunded', data: { object: { payment_intent: `pi_${b.order_id.slice(0, 8)}`, amount: b.row.total_cents, amount_refunded: b.row.total_cents, refunded: true } } }));
  assert.equal((await d.one('orders', `select=status&id=eq.${b.order_id}`)).status, 'refunded');
  assert.ok(mocks.state.emails.some(m => /Refund for order/.test(m.subject)));
});

test('PayPal: captured on return, webhook repeats are harmless, refunds tracked', async () => {
  await reset();
  const o = await newOrder('paypal');
  const ppId = o.row.provider_session_id, pp = mocks.state.paypalOrders[ppId];
  assert.equal(pp.body.purchase_units[0].custom_id, o.order_id);
  assert.equal(pp.body.purchase_units[0].amount.value, (o.row.total_cents / 100).toFixed(2));
  assert.equal(pp.body.purchase_units[0].amount.currency_code, 'AUD');
  assert.match(o.redirect_url, /paypal\.test\/checkoutnow/);
  // returning without approving does not mark it paid
  let r = await call(checkout.GET, `/api/checkout?action=paypal-return&order=${o.order_id}&token=${ppId}`);
  assert.equal(r.status, 303); assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'pending_payment');
  mocks.approve(ppId);
  r = await call(checkout.GET, `/api/checkout?action=paypal-return&order=${o.order_id}&token=${ppId}`);
  assert.equal(r.status, 303); assert.match(r.headers.get('location'), /#\/order\/.+paid=1/);
  const row = await d.one('orders', `select=*&id=eq.${o.order_id}`);
  assert.equal(row.status, 'paid'); assert.equal(row.provider_ref, `CAP-${ppId}`);
  // PayPal's own webhook for the same capture: verified, then a no-op
  const ev = { id: 'WH-EVT-1', event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: `CAP-${ppId}`, status: 'COMPLETED', custom_id: o.order_id, amount: { value: (row.total_cents / 100).toFixed(2) } } };
  const hdr = sig => ({ 'paypal-transmission-sig': sig, 'paypal-transmission-id': 't', 'paypal-transmission-time': 'now', 'paypal-cert-url': 'https://x', 'paypal-auth-algo': 'SHA256withRSA' });
  assert.equal((await call(webhooks.POST, '/api/webhooks?provider=paypal', { method: 'POST', body: ev, headers: hdr('forged') })).status, 400);
  r = await call(webhooks.POST, '/api/webhooks?provider=paypal', { method: 'POST', body: ev, headers: hdr('valid-signature') });
  assert.equal(r.status, 200);
  assert.equal((await events(o.order_id)).filter(e => e.to_status === 'paid' && e.from_status !== 'paid').length, 1);
  assert.equal(mocks.state.emails.filter(m => /^Order confirmed/.test(m.subject)).length, 1);
  // refund
  const ref = { id: 'WH-EVT-2', event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'REF-1', amount: { value: (row.total_cents / 100).toFixed(2) }, links: [{ rel: 'up', href: `https://api/v2/payments/captures/CAP-${ppId}` }] } };
  await call(webhooks.POST, '/api/webhooks?provider=paypal', { method: 'POST', body: ref, headers: hdr('valid-signature') });
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'refunded');
});

test('PayPal: approval webhook captures when the customer never came back', async () => {
  await reset();
  const o = await newOrder('paypal'); const ppId = o.row.provider_session_id; mocks.approve(ppId);
  const ev = { id: 'WH-EVT-APP', event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: ppId, purchase_units: [{ custom_id: o.order_id }] } };
  await call(webhooks.POST, '/api/webhooks?provider=paypal', { method: 'POST', body: ev, headers: { 'paypal-transmission-sig': 'valid-signature' } });
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'paid');
});

test('test gateway: pays through a signed webhook, same path as Stripe', async () => {
  await reset();
  const o = await newOrder('simulator');
  const page = await call(checkout.GET, `/api/checkout?action=simulate&order=${o.order_id}&t=${o.token}`);
  assert.match(page.data, /TEST PAYMENT/);
  const r = await call(checkout.POST, `/api/checkout?action=simulate&order=${o.order_id}&t=${o.token}`, { method: 'POST', form: { result: 'paid' } });
  assert.equal(r.status, 303);
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'paid');
  assert.equal((await events(o.order_id)).at(-1).actor, 'webhook:simulator');
  process.env.PAYMENTS_SIMULATOR = 'false';
  assert.equal((await call(checkout.GET, `/api/checkout?action=simulate&order=${o.order_id}&t=${o.token}`)).status, 404);
  assert.equal((await call(checkout.GET, '/api/checkout?action=config')).data.providers.some(p => p.id === 'simulator'), false);
  process.env.PAYMENTS_SIMULATOR = 'true';
});

test('order status page needs the private token', async () => {
  const o = await newOrder('simulator');
  assert.equal((await call(checkout.GET, `/api/checkout?action=status&id=${o.order_id}&t=00000000-0000-0000-0000-000000000000`)).status, 404);
  assert.equal((await call(checkout.GET, `/api/checkout?action=status&id=${o.order_id}&t=${o.token}`)).status, 200);  assert.equal((await call(checkout.GET, `/api/checkout?action=status&id=1234&t=${o.token}`)).status, 404);
});

test('without a database connection, checkout offers no payment methods', async () => {
  const keep = process.env.SUPABASE_URL; process.env.SUPABASE_URL = '';
  const r = await call(checkout.GET, '/api/checkout?action=config');
  process.env.SUPABASE_URL = keep;
  assert.deepEqual(r.data.providers, []);
});

// ======================= PR 2: orders admin and transactional email =======================
async function paidOrder() { const o = await newOrder('stripe'); await postStripe(stripeEvent(o)); return o; }
const act = (t, action, body) => call(admin.POST, `/api/admin?action=${action}`, { method: 'POST', body, headers: t ? auth(t) : {} });

test('admin actions need a signed-in admin', async () => {
  const o = await paidOrder();
  assert.equal((await act(null, 'order-transition', { order_id: o.order_id, to: 'in_production' })).status, 401);
  assert.equal((await act(editorToken, 'order-transition', { order_id: o.order_id, to: 'in_production' })).status, 403);
  assert.equal((await act('not-a-token', 'order-transition', { order_id: o.order_id, to: 'in_production' })).status, 401);
});

test('full order lifecycle with emails, tracking and an audit trail', async () => {
  await reset();
  const o = await paidOrder();
  let r = await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'in_production', note: 'Artwork approved' });
  assert.equal(r.status, 200); assert.equal(r.data.status, 'in_production');
  r = await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'dispatched' });
  assert.equal(r.status, 400); assert.match(r.data.error, /carrier/);
  r = await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'dispatched', carrier: 'Australia Post', tracking_number: 'AP1234567' });
  assert.equal(r.status, 200);
  r = await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'in_production' });
  assert.equal(r.status, 409); assert.match(r.data.error, /not allowed/);
  r = await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'delivered' });
  assert.equal(r.status, 200);
  const ev = await events(o.order_id);
  assert.deepEqual(ev.map(e => e.to_status), ['pending_payment', 'paid', 'in_production', 'dispatched', 'delivered']);
  assert.equal(ev[2].actor, 'admin:admin@avanti.test'); assert.equal(ev[2].note, 'Artwork approved');
  assert.ok(ev.every(e => e.created_at));
  const subjects = mocks.state.emails.map(m => m.subject);
  assert.ok(subjects.some(s => /Order confirmed/.test(s)) && subjects.some(s => /being processed/.test(s)) && subjects.some(s => /on its way/.test(s)));
  assert.ok(subjects.some(s => /delivered/i.test(s)));
  const disp = mocks.state.emails.find(m => /on its way/.test(m.subject));
  assert.match(disp.html, /auspost\.com\.au\/mypost\/track\/details\/AP1234567/); assert.match(disp.text, /AP1234567/);
  const log = await logs(`order_id=eq.${o.order_id}`);
  assert.deepEqual(noCopies(log).map(l => l.template), ['order-paid', 'order-new-staff', 'order-in_production', 'order-dispatched', 'order-delivered']);
  assert.ok(log.every(l => l.status === 'sent' && l.provider_id));
});

test('cancelling: unpaid checkouts are silent, paid orders get an email', async () => {
  await reset();
  const a = await newOrder('stripe');
  await act(adminToken, 'order-transition', { order_id: a.order_id, to: 'cancelled' });
  assert.equal(mocks.state.emails.length, 0);
  const b = await paidOrder();
  const r = await act(adminToken, 'order-transition', { order_id: b.order_id, to: 'cancelled', note: 'Customer changed their mind' });
  assert.equal(r.status, 200);
  assert.ok(mocks.state.emails.some(m => /cancelled/.test(m.subject) && /refunded/.test(m.text)));
});

test('Resend webhooks update the log; hard bounces and complaints stop marketing', async () => {
  await reset();
  const o = await paidOrder();
  const log = (await logs(`order_id=eq.${o.order_id}&template=eq.order-paid`))[0];
  const hook = async (type, data, sig) => { const raw = JSON.stringify({ type, created_at: new Date().toISOString(), data: { email_id: log.provider_id, ...data } });
    return call(webhooks.POST, '/api/webhooks?provider=resend', { method: 'POST', body: raw, headers: sig || svixSign(raw, process.env.RESEND_WEBHOOK_SECRET) }); };
  assert.equal((await hook('email.delivered', {}, { 'svix-id': 'x', 'svix-timestamp': String(Math.floor(Date.now() / 1000)), 'svix-signature': 'v1,forged' })).status, 400);
  await hook('email.delivered'); await hook('email.opened'); await hook('email.clicked');
  let l = await d.one('email_log', `select=*&id=eq.${log.id}`);
  assert.equal(l.status, 'delivered'); assert.ok(l.delivered_at && l.opened_at && l.clicked_at);
  await mk.subscribe(d, { email: o.row.email, basis: 'footer_signup', source: 'test' });
  await hook('email.bounced', { bounce: { type: 'Permanent', subType: 'General', message: 'Mailbox does not exist' } });
  l = await d.one('email_log', `select=*&id=eq.${log.id}`);
  assert.equal(l.status, 'bounced'); assert.match(l.bounce_reason, /Mailbox does not exist/);
  const c = await d.one('customers', `select=*&email=eq.${o.row.email}`);
  assert.equal(c.suppressed, true); assert.equal(mk.canMarket(c), false);
});

// ======================= PR 3: consent, campaigns, automations =======================
test('sign-up needs ticked consent, records it, and ignores bots', async () => {
  await reset();
  assert.equal((await call(emailApi.POST, '/api/email?action=subscribe', { method: 'POST', body: { email: 'a@test.com' } })).status, 400);
  assert.equal((await call(emailApi.POST, '/api/email?action=subscribe', { method: 'POST', body: { email: 'bot@test.com', consent: true, website: 'x' } })).status, 200);
  assert.equal(await d.one('customers', 'select=id&email=eq.bot@test.com'), null);
  const r = await call(emailApi.POST, '/api/email?action=subscribe', { method: 'POST', body: { email: 'A@Test.com', consent: true }, headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(r.status, 200);
  const c = await d.one('customers', 'select=*&email=eq.a@test.com');
  assert.equal(c.marketing_status, 'subscribed'); assert.equal(c.consent_basis, 'footer_signup'); assert.ok(c.consent_at); assert.equal(c.consent_ip, '203.0.113.9');
  const cl = await d.select('consent_log', `select=*&customer_id=eq.${c.id}`);
  assert.equal(cl.length, 1); assert.equal(cl[0].action, 'subscribe');
});

test('checkout opt-in subscribes only when ticked', async () => {
  await reset();
  const a = await newOrder('stripe', { marketing_opt_in: true }); await postStripe(stripeEvent(a));
  const b = await newOrder('stripe', { customer: { ...CUSTOMER, email: 'no-optin@test.com' } }); await postStripe(stripeEvent(b));
  const ca = await d.one('customers', `select=*&email=eq.jo.buyer@example.com`), cb = await d.one('customers', 'select=*&email=eq.no-optin@test.com');
  assert.equal(ca.marketing_status, 'subscribed'); assert.equal(ca.consent_basis, 'checkout_opt_in'); assert.match(ca.consent_source, /AVP-/);
  assert.equal(cb.marketing_status, 'not_subscribed');
});

test('imports need a stated source and never re-add people who unsubscribed', async () => {
  await reset();
  await mk.subscribe(d, { email: 'gone@test.com', basis: 'footer_signup' });
  const g = await d.one('customers', 'select=*&email=eq.gone@test.com');
  await call(emailApi.POST, `/api/email?action=unsubscribe&t=${g.pref_token}`, { method: 'POST', form: { 'List-Unsubscribe': 'One-Click' } });
  assert.equal((await act(adminToken, 'customers-import', { rows: [{ email: 'x@test.com' }], confirm: true })).status, 400);
  assert.equal((await act(adminToken, 'customers-import', { rows: [{ email: 'x@test.com' }], source: 'Trade show' })).status, 400);
  const r = await act(adminToken, 'customers-import', { rows: [{ email: 'new1@test.com', state: 'VIC' }, { email: 'gone@test.com' }, { email: 'bad' }], source: 'Trade show sheet 2025', confirm: true });
  assert.deepEqual(r.data, { added: 1, already: 0, skipped_unsubscribed: 1, invalid: 1 });
  assert.equal((await d.one('customers', 'select=marketing_status&email=eq.gone@test.com')).marketing_status, 'unsubscribed');
  assert.equal((await act(adminToken, 'customer-subscribe', { customer_id: g.id, source: 'asked on the phone' })).status, 409);
  assert.ok((await d.select('audit_log', 'select=*&action=eq.customers.import')).length);
});

test('segment rules', () => {
  const now = Date.now(), day = 86400000;
  const c = { categories: ['mailer-boxes'], last_order_at: new Date(now - 30 * day).toISOString(), total_spent_cents: 250000, paid_orders: 3, state: 'NSW', tags: ['wholesale'], consent_at: new Date(now - 2 * day).toISOString() };
  const m = (rules, match = 'all') => mk.matches({ match, rules }, c, now);
  assert.ok(m([{ field: 'category', op: 'includes', value: 'mailer-boxes' }]));
  assert.ok(!m([{ field: 'category', op: 'includes', value: 'wallpaper' }]));
  assert.ok(m([{ field: 'last_order', op: 'within', value: 60 }]) && !m([{ field: 'last_order', op: 'more_than', value: 60 }]));
  assert.ok(m([{ field: 'total_spent', op: 'gte', value: 2000 }]) && !m([{ field: 'total_spent', op: 'gte', value: 3000 }]));
  assert.ok(m([{ field: 'state', op: 'in', value: ['NSW', 'ACT'] }]) && !m([{ field: 'state', op: 'in', value: ['VIC'] }]));
  assert.ok(m([{ field: 'tag', op: 'has', value: 'wholesale' }]) && m([{ field: 'orders', op: 'gte', value: 3 }]));
  assert.ok(m([{ field: 'state', op: 'in', value: ['VIC'] }, { field: 'tag', op: 'has', value: 'wholesale' }], 'any'));
  assert.ok(!m([{ field: 'state', op: 'in', value: ['VIC'] }, { field: 'tag', op: 'has', value: 'wholesale' }], 'all'));
  assert.ok(mk.matches({ match: 'all', rules: [{ field: 'last_order', op: 'never' }] }, { }, now));
});

test('customer totals count each order once, even with several items', async () => {
  await reset();
  const o = await newOrder('stripe', { lines: [LINE_BANNER, LINE_TOPPER], delivery: { 'pull-up-banners': 'Metro NSW delivery', 'cake-toppers': 'Standard delivery' } });
  await postStripe(stripeEvent(o));
  const c = await d.one('customers', 'select=id&email=eq.jo.buyer@example.com');
  const s = await d.one('customer_stats', `select=*&customer_id=eq.${c.id}`);
  assert.equal(s.paid_orders, 1); assert.equal(Number(s.total_spent_cents), o.row.total_cents);
});

test('campaigns reach only consenting subscribers, with working one-click unsubscribe and stats', async () => {
  await reset();
  // a paying, opted-in NSW customer; a subscriber in VIC; someone never subscribed; an unsubscriber; a suppressed address
  const o = await newOrder('stripe', { marketing_opt_in: true }); await postStripe(stripeEvent(o));
  await mk.subscribe(d, { email: 'vic@test.com', basis: 'footer_signup', state: 'VIC' });
  await d.insert('customers', { email: 'never@test.com' });
  await mk.subscribe(d, { email: 'left@test.com', basis: 'footer_signup' }); await mk.unsubscribe(d, { customerId: (await d.one('customers', 'select=id&email=eq.left@test.com')).id });
  await mk.subscribe(d, { email: 'bounced@test.com', basis: 'footer_signup' }); await mk.suppress(d, 'bounced@test.com', 'Hard bounce');
  const [seg] = await d.insert('segments', { name: 'Banner buyers', rules: { match: 'all', rules: [{ field: 'category', op: 'includes', value: 'pull-up-banners' }] } });
  const prev = await act(adminToken, 'segment-preview', { segment_id: seg.id });
  assert.equal(prev.data.count, 1); assert.equal(prev.data.eligible, 2);
  const [c] = await d.insert('campaigns', { name: 'Spring', subject: 'Spring sale', preview_text: '10% off', blocks: [{ type: 'heading', text: 'Hi {{first_name}}' }, { type: 'text', html: '<p>Big <b>news</b><script>alert(1)</script></p>' }, { type: 'button', label: 'Shop', url: '/#/shop' }] });
  // preview and test send go to the admin only
  const pv = await act(adminToken, 'campaign-preview', { campaign: c });
  assert.match(pv.data.html, /Big <b>news<\/b>/); assert.doesNotMatch(pv.data.html, /<script/);
  let r = await act(adminToken, 'campaign-test', { campaign_id: c.id });
  assert.equal(r.data.to, 'admin@avanti.test');
  assert.equal(mocks.state.emails.filter(m => m.subject === '[Test] Spring sale').length, 1);
  mocks.state.emails.length = 0;
  r = await act(adminToken, 'campaign-send', { campaign_id: c.id });
  assert.equal(r.status, 200); assert.equal(r.data.recipients, 2);
  const to = mocks.state.emails.map(m => m.to[0]).sort();
  assert.deepEqual(to, ['jo.buyer@example.com', 'vic@test.com']);
  const m1 = mocks.state.emails.find(m => m.to[0] === 'jo.buyer@example.com');
  assert.match(m1.headers['List-Unsubscribe'], /api\/email\?action=unsubscribe&t=/); assert.equal(m1.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.match(m1.html, /Hi Jo/); assert.doesNotMatch(m1.html, /<script/); assert.match(m1.html, /ABN 12 345 678 901/);
  assert.match(m1.html, /shop\.test\/\?c=[0-9a-f-]{36}#\/shop/); assert.match(m1.text, /Unsubscribe: https/);
  assert.equal((await act(adminToken, 'campaign-send', { campaign_id: c.id })).status, 409);   // can't send twice
  // one-click unsubscribe from the inbox
  const token = m1.headers['List-Unsubscribe'].match(/t=([0-9a-f-]{36})/)[1];
  const get = await call(emailApi.GET, `/api/email?action=unsubscribe&t=${token}`);
  assert.match(get.data, /Unsubscribe from marketing emails\?/);
  assert.equal((await d.one('customers', 'select=marketing_status&email=eq.jo.buyer@example.com')).marketing_status, 'subscribed');   // viewing the page doesn't unsubscribe
  await call(emailApi.POST, `/api/email?action=unsubscribe&t=${token}`, { method: 'POST', form: { 'List-Unsubscribe': 'One-Click' } });
  assert.equal((await d.one('customers', 'select=marketing_status&email=eq.jo.buyer@example.com')).marketing_status, 'unsubscribed');
  // a duplicate of the campaign now reaches only the VIC subscriber
  const dup = await act(adminToken, 'campaign-duplicate', { campaign_id: c.id });
  assert.equal(dup.data.name, 'Spring (copy)'); mocks.state.emails.length = 0;
  await act(adminToken, 'campaign-send', { campaign_id: dup.data.id });
  assert.deepEqual(mocks.state.emails.map(m => m.to[0]), ['vic@test.com']);
  // stats: delivered/opened via webhooks, revenue from an attributed order
  const vicLog = (await logs(`campaign_id=eq.${c.id}&to_email=eq.vic@test.com`))[0];
  for (const type of ['email.delivered', 'email.opened', 'email.clicked']) { const raw = JSON.stringify({ type, data: { email_id: vicLog.provider_id } });
    await call(webhooks.POST, '/api/webhooks?provider=resend', { method: 'POST', body: raw, headers: svixSign(raw, process.env.RESEND_WEBHOOK_SECRET) }); }
  const att = await newOrder('stripe', { customer: { ...CUSTOMER, email: 'vic@test.com' }, campaign_id: c.id }); await postStripe(stripeEvent(att));
  const st = (await act(adminToken, 'campaign-stats', { ids: [c.id] })).data[c.id];
  assert.equal(st.sent, 2); assert.equal(st.delivered, 1); assert.equal(st.opened, 1); assert.equal(st.clicked, 1);
  assert.equal(st.revenue_cents, att.row.total_cents); assert.equal(st.orders, 1);
});

test('an empty campaign is refused and stays a draft', async () => {
  await reset();
  const [c] = await d.insert('campaigns', { name: 'Empty', subject: '', blocks: [] });
  assert.equal((await act(adminToken, 'campaign-send', { campaign_id: c.id })).status, 400);
  assert.equal((await d.one('campaigns', `select=status&id=eq.${c.id}`)).status, 'draft');
});

test('scheduled campaigns go out when due, via the protected cron', async () => {
  await reset();
  await mk.subscribe(d, { email: 's1@test.com', basis: 'footer_signup' });
  const [c] = await d.insert('campaigns', { name: 'Later', subject: 'Later', blocks: [{ type: 'text', html: '<p>x</p>' }] });
  assert.equal((await act(adminToken, 'campaign-schedule', { campaign_id: c.id, at: new Date(Date.now() - 1000).toISOString() })).status, 400);
  assert.equal((await act(adminToken, 'campaign-schedule', { campaign_id: c.id, at: new Date(Date.now() + 3600000).toISOString() })).status, 200);
  assert.equal((await call(cron.GET, '/api/cron')).status, 401);
  const r = await call(cron.GET, '/api/cron', { headers: auth('cron-test-secret') });
  assert.equal(r.status, 200); assert.equal(r.data.campaigns.length, 0);
  assert.equal((await mk.runScheduled(d, new Date(Date.now() + 2 * 3600000))).length, 1);
  assert.equal((await d.one('campaigns', `select=status,recipients&id=eq.${c.id}`)).status, 'sent');
});

test('automations: each flow sends once, only when enabled, only to consenting customers', async () => {
  await reset();
  const H = 3600000, now = Date.now();
  await d.update('automation_flows', 'key=not.is.null', { enabled: true });
  // welcome
  await mk.subscribe(d, { email: 'w@test.com', basis: 'footer_signup' });
  let r = await mk.runAutomations(d, new Date(now + 60000));
  assert.equal(r.welcome, 1);
  assert.equal((await mk.runAutomations(d, new Date(now + 120000))).welcome, 0);
  // abandoned checkout: pending order older than 24h, no later paid order; not sent to non-subscribers
  await newOrder('stripe', { customer: { ...CUSTOMER, email: 'w@test.com' } });
  await newOrder('stripe', { customer: { ...CUSTOMER, email: 'nosub@test.com' } });
  assert.equal((await mk.runAutomations(d, new Date(now + 2 * H))).abandoned_cart, 0);
  r = await mk.runAutomations(d, new Date(now + 25 * H));
  assert.equal(r.abandoned_cart, 1);
  const abMail = mocks.state.emails.find(m => /Still thinking/.test(m.subject));
  assert.equal(abMail.to[0], 'w@test.com'); assert.match(abMail.html, /Banner/);
  // post-purchase packaging reminder after 60 days
  await mk.subscribe(d, { email: 'box@test.com', basis: 'footer_signup' });
  await rateFor('mailer-boxes');
  const box = await newOrder('stripe', { customer: { ...CUSTOMER, email: 'box@test.com' }, lines: [{ slug: 'custom-branded-mailer-boxes', qty: 100,
    opts: { Material: 'White E Flute 1.5mm', 'Size (mm)': '225 × 160 × 80', Printing: 'Single side (outside only)' } }], delivery: { 'test-packaging': 'Metro' } });
  await postStripe(stripeEvent(box));
  assert.equal((await mk.runAutomations(d, new Date(now + 10 * 24 * H))).post_purchase, 0);
  assert.equal((await mk.runAutomations(d, new Date(now + 61 * 24 * H))).post_purchase, 1);
  // win-back after 180 days without an order
  assert.ok((await mk.runAutomations(d, new Date(now + 181 * 24 * H))).win_back >= 1);
  // disabled flows send nothing
  await d.update('automation_flows', 'key=not.is.null', { enabled: false });
  await mk.subscribe(d, { email: 'late@test.com', basis: 'footer_signup' });
  assert.deepEqual(await mk.runAutomations(d, new Date(now + 200 * 24 * H)), {});
  const sends = await d.select('automation_sends', 'select=flow_key,email');
  assert.ok(!sends.some(s => s.email === 'nosub@test.com'));
});

test('every email is logged, and without a Resend key nothing leaves the building', async () => {
  await reset();
  process.env.RESEND_API_KEY = '';
  const o = await paidOrder();
  const l = await logs(`order_id=eq.${o.order_id}`);
  process.env.RESEND_API_KEY = 're_test_key';
  assert.equal(noCopies(l).length, 2); assert.equal(l.length, 3); assert.ok(l.every(x => x.status === 'logged' && x.provider === 'log'));
  assert.equal(mocks.state.emails.length, 0);
  process.env.RESEND_API_KEY = 're_test_key';
});

// ======================= PR 4: order emails, status management, analytics =======================
const customerMail = () => mocks.state.emails.filter(m => m.to[0] === 'jo.buyer@example.com');
const staffMail = () => mocks.state.emails.filter(m => m.to[0] === 'info@avantiprint.com.au' && !/^\[Copy\]/.test(m.subject));
const copyMail = () => mocks.state.emails.filter(m => m.to[0] === 'info@avantiprint.com.au' && /^\[Copy\]/.test(m.subject));
const noCopies = l => l.filter(x => !String(x.template).startsWith('copy-'));

test('a paid order emails the customer the full details and alerts the Avanti team, once each', async () => {
  await reset();
  const o = await paidOrder();
  const [c] = customerMail();
  assert.match(c.subject, new RegExp(`Order confirmed: ${o.number}`));
  for (const re of [/Pull Up Banner|Banner/, /\$108\.00 each/, /Subtotal/, /Delivery/, /Total/, /includes GST/i, /12 Print St/, /Smithfield/, /Standard Delivery/, /info@avantiprint\.com\.au/])
    { assert.match(c.html, re, `html missing ${re}`); assert.match(c.text, re, `text missing ${re}`); }
  const [s] = staffMail();
  assert.match(s.subject, new RegExp(`New order ${o.number}: \\$[\\d,]+\\.\\d\\d from Jo Buyer`));
  assert.equal(s.reply_to, 'jo.buyer@example.com');              // reply goes straight to the customer
  assert.match(s.html, new RegExp(`shop\\.test/#/admin/orders/${o.order_id}`));
  assert.match(s.text, /jo\.buyer@example\.com/); assert.match(s.text, /0400 000 000/);
  // Stripe retrying the webhook, or a second event for the same payment, sends nothing new
  await postStripe(stripeEvent(o)); await postStripe(stripeEvent(o));
  assert.equal(customerMail().length, 1); assert.equal(staffMail().length, 1);
});

test('the staff alert can be switched off, and the order still completes', async () => {
  await reset();
  process.env.ADMIN_NOTIFICATION_EMAIL = 'off';
  const o = await paidOrder();
  process.env.ADMIN_NOTIFICATION_EMAIL = 'info@avantiprint.com.au';
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'paid');
  assert.equal(staffMail().length, 0); assert.equal(customerMail().length, 1);
});

test('dispatch without a tracking number; double clicks send one email; delivered email', async () => {
  await reset();
  const o = await paidOrder();
  await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'in_production' });
  const [a, b] = await Promise.all([1, 2].map(() => act(adminToken, 'order-transition', { order_id: o.order_id, to: 'dispatched', carrier: 'Australia Post' })));
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  const disp = customerMail().filter(m => /on its way/.test(m.subject));
  assert.equal(disp.length, 1);
  assert.match(disp[0].text, /Australia Post/); assert.doesNotMatch(disp[0].html, /mypost\/track/);
  const row = await d.one('orders', `select=*&id=eq.${o.order_id}`);
  assert.equal(row.carrier, 'Australia Post'); assert.equal(row.tracking_number, null);
  await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'delivered' });
  const del = customerMail().filter(m => /delivered/i.test(m.subject));
  assert.equal(del.length, 1); assert.match(del[0].text, new RegExp(o.number));
  assert.equal((await events(o.order_id)).filter(e => e.to_status === 'dispatched' && e.from_status === 'in_production').length, 1);
});

test('"Email the customer" unticked: no email, a note on the timeline, and Resend sends it on request', async () => {
  await reset();
  const o = await paidOrder();
  const r = await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'in_production', notify: false });
  assert.equal(r.status, 200);
  assert.equal(customerMail().filter(m => /being processed/.test(m.subject)).length, 0);
  assert.ok((await events(o.order_id)).some(e => /not emailed/.test(e.note || '')));
  // Resend: always sends when asked, every time
  for (const n of [1, 2]) {
    const rs = await act(adminToken, 'order-resend-email', { order_id: o.order_id, which: 'customer' });
    assert.equal(rs.status, 200, JSON.stringify(rs.data)); assert.equal(rs.data.status, 'sent');
    assert.equal(customerMail().filter(m => /being processed/.test(m.subject)).length, n);
  }
  const st = await act(adminToken, 'order-resend-email', { order_id: o.order_id, which: 'staff' });
  assert.equal(st.status, 200); assert.equal(staffMail().length, 2);
  const ev = await events(o.order_id);
  assert.equal(ev.filter(e => /resent/.test(e.note || '')).length, 3);
  assert.equal(ev.filter(e => /resent/.test(e.note || '')).at(-1).actor, 'admin:admin@avanti.test');
  // an unpaid checkout has nothing to resend
  const p = await newOrder('stripe');
  assert.equal((await act(adminToken, 'order-resend-email', { order_id: p.order_id })).status, 409);
});

test('order emails can be switched off by env var or by the dashboard switch, without blocking orders', async () => {
  await reset();
  process.env.ORDER_EMAILS_ENABLED = 'false';
  const a = await paidOrder();
  process.env.ORDER_EMAILS_ENABLED = 'true';
  assert.equal((await d.one('orders', `select=status&id=eq.${a.order_id}`)).status, 'paid');
  assert.equal(mocks.state.emails.length, 0);
  assert.ok((await events(a.order_id)).some(e => /switched off/.test(e.note || '')));
  // dashboard switch
  let r = await act(adminToken, 'email-settings', { order_emails: false });
  assert.equal(r.status, 200); assert.equal(r.data.order_emails_switch, false); assert.equal(r.data.sending, true);
  assert.equal(r.data.staff_email, 'info@avantiprint.com.au'); assert.equal(r.data.timezone, 'Australia/Sydney');
  const b = await paidOrder();
  await act(adminToken, 'order-transition', { order_id: b.order_id, to: 'in_production' });
  assert.equal(mocks.state.emails.length, 0);
  assert.equal((await d.one('orders', `select=status&id=eq.${b.order_id}`)).status, 'in_production');
  assert.equal((await act(adminToken, 'order-resend-email', { order_id: b.order_id })).status, 409);
  r = await act(adminToken, 'email-settings', { order_emails: true });
  assert.equal(r.data.order_emails_switch, true);
  assert.equal((await act(adminToken, 'order-transition', { order_id: b.order_id, to: 'dispatched', carrier: 'StarTrack' })).status, 200);
  assert.equal(customerMail().filter(m => /on its way/.test(m.subject)).length, 1);
  assert.ok((await d.select('audit_log', 'select=action')).some(x => x.action === 'order_emails.off'));
});

test('EMAIL_TEST_RECIPIENT sends everything to the test address only', async () => {
  await reset();
  process.env.EMAIL_TEST_RECIPIENT = 'tester@gya.test';
  const o = await paidOrder();
  delete process.env.EMAIL_TEST_RECIPIENT;
  assert.equal(mocks.state.emails.length, 3);   // confirmation, Avanti's copy, new-order alert
  assert.ok(mocks.state.emails.every(m => m.to[0] === 'tester@gya.test'));
  assert.ok(mocks.state.emails.some(m => /^\[TEST for jo\.buyer@example\.com\] Order confirmed/.test(m.subject)));
  assert.ok(mocks.state.emails.some(m => /^\[TEST for info@avantiprint\.com\.au\] New order/.test(m.subject)));
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'paid');
});

test('an email provider outage never blocks a payment', async () => {
  await reset();
  process.env.RESEND_API_BASE = 'http://127.0.0.1:9';         // nothing listening
  const o = await newOrder('stripe');
  const r = await postStripe(stripeEvent(o));
  process.env.RESEND_API_BASE = mocks.url;
  assert.equal(r.status, 200);
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'paid');
  const l = await logs(`order_id=eq.${o.order_id}`);
  assert.ok(l.length === 2 && l.every(x => x.status === 'failed'));
  const notes = (await events(o.order_id)).map(e => e.note || '').join('\n');
  assert.match(notes, /Email to the customer failed/); assert.match(notes, /Avanti team failed/);
  // failed emails are not counted as sent, so Resend works afterwards
  assert.equal((await act(adminToken, 'order-resend-email', { order_id: o.order_id })).data.status, 'sent');
});

test('new admin actions need a signed-in admin', async () => {
  for (const [action, body] of [['analytics', { from: '2026-10-01', to: '2026-10-31' }], ['email-settings', { order_emails: false }], ['order-resend-email', { order_id: '00000000-0000-0000-0000-000000000000' }]]) {
    assert.equal((await act(null, action, body)).status, 401, action);
    assert.equal((await act(editorToken, action, body)).status, 403, action);
  }
  const sw = await d.one('app_flags', 'select=value&key=eq.order_emails');
  assert.ok(!sw || sw.value !== false);   // the refused requests changed nothing
});

test('analytics: paid orders only, grouped in Sydney time, with the previous period and cancelled toggle', async () => {
  await reset();
  const at = async (o, iso) => d.update('orders', `id=eq.${o.order_id}`, { paid_at: iso });
  const as = email => ({ customer: { ...CUSTOMER, email } });
  const a = await paidOrder(); await at(a, '2026-09-30T15:30:00Z');          // 1 Oct 01:30 in Sydney, so October
  const b = await paidOrder(); await at(b, '2026-10-15T02:00:00Z');
  const e = await newOrder('stripe', as('kim@test.com')); await postStripe(stripeEvent(e)); await at(e, '2026-09-10T02:00:00Z');   // September
  const f = await newOrder('stripe', as('kim@test.com')); await postStripe(stripeEvent(f)); await at(f, '2026-10-05T02:00:00Z');   // Kim returns
  const c = await newOrder('stripe', { ...as('sam@test.com'), lines: [LINE_TOPPER], delivery: { 'cake-toppers': 'Express delivery' } });
  await postStripe(stripeEvent(c)); await at(c, '2026-10-20T02:00:00Z');
  await act(adminToken, 'order-transition', { order_id: c.order_id, to: 'cancelled' });
  await newOrder('stripe');                                                  // unpaid checkout: never counted
  const tot = o => o.row.total_cents;

  let r = await act(adminToken, 'analytics', { from: '2026-10-01', to: '2026-10-31' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const x = r.data;
  assert.equal(x.grain, 'day'); assert.equal(x.series.length, 31); assert.equal(x.tz, 'Australia/Sydney');
  assert.equal(x.current.orders, 3);
  assert.equal(x.current.revenue_cents, tot(a) + tot(b) + tot(f));
  assert.equal(x.current.aov_cents, Math.round((tot(a) + tot(b) + tot(f)) / 3));
  assert.equal(x.current.items, 15);
  assert.equal(x.current.new_customers, 1); assert.equal(x.current.returning_customers, 1);
  assert.equal(x.series[0].bucket, '2026-10-01'); assert.equal(x.series[0].orders, 1);
  assert.equal(x.previous_from, '2026-08-31'); assert.equal(x.previous_to, '2026-09-30');
  assert.equal(x.previous.orders, 1); assert.equal(x.previous.revenue_cents, tot(e)); assert.equal(x.previous.new_customers, 1);
  assert.deepEqual(Object.fromEntries(x.by_status.map(s => [s.status, s.orders])), { paid: 3, cancelled: 1 });
  assert.deepEqual(x.top_products.map(p => [p.slug, p.qty]), [['pull-up-banner', 15]]);

  r = await act(adminToken, 'analytics', { from: '2026-10-01', to: '2026-10-31', exclude_cancelled: false });
  assert.equal(r.data.current.orders, 4); assert.equal(r.data.current.revenue_cents, tot(a) + tot(b) + tot(f) + tot(c));
  assert.equal(r.data.top_products.length, 2);

  r = await act(adminToken, 'analytics', { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(r.data.grain, 'month'); assert.equal(r.data.series.length, 12); assert.equal(r.data.monthly.length, 12);
  const m = Object.fromEntries(r.data.monthly.map(x => [x.month, x.orders]));
  assert.equal(m['2026-09-01'], 1); assert.equal(m['2026-10-01'], 3);

  r = await act(adminToken, 'analytics', { from: '2026-10-01', to: '2026-10-01' });
  assert.equal(r.data.current.orders, 1);                                     // order a lands on 1 October, not 30 September
  assert.equal((await act(adminToken, 'analytics', { from: '2026-10-31', to: '2026-10-01' })).status, 400);
  assert.equal((await act(adminToken, 'analytics', { from: 'last week', to: '2026-10-01' })).status, 400);
});

test('review fixes: refund after cancelling, never-paid checkouts, own delivery wording, dates, switch privacy', async () => {
  await reset();
  // a paid order is cancelled, then refunded in Stripe: the webhook succeeds and the order shows Refunded
  const o = await paidOrder();
  await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'cancelled' });
  const r = await postStripe(JSON.stringify({ id: 'evt_ref_after_cancel', type: 'charge.refunded', data: { object: { payment_intent: `pi_${o.order_id.slice(0, 8)}`, amount: o.row.total_cents, amount_refunded: o.row.total_cents, refunded: true } } }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'refunded');
  assert.ok(customerMail().some(m => /Refund for order/.test(m.subject)));
  // an unpaid checkout that was cancelled: nothing to resend, and it can't be "refunded"
  const u = await newOrder('stripe');
  await act(adminToken, 'order-transition', { order_id: u.order_id, to: 'cancelled' });
  assert.equal((await act(adminToken, 'order-resend-email', { order_id: u.order_id })).status, 409);
  assert.equal((await act(adminToken, 'order-resend-email', { order_id: u.order_id, which: 'staff' })).status, 409);
  assert.equal((await act(adminToken, 'order-transition', { order_id: u.order_id, to: 'refunded' })).status, 409);
  // own delivery reads naturally
  const v = await paidOrder();
  await act(adminToken, 'order-transition', { order_id: v.order_id, to: 'in_production' });
  await act(adminToken, 'order-transition', { order_id: v.order_id, to: 'dispatched', carrier: 'Own delivery' });
  const disp = customerMail().filter(m => /on its way/.test(m.subject)).at(-1);
  assert.match(disp.text, /our team will deliver it/); assert.doesNotMatch(disp.text, /with Own delivery/);
  // impossible dates are refused plainly
  assert.equal((await act(adminToken, 'analytics', { from: '2026-02-31', to: '2026-03-05' })).status, 400);
  // the email switch is not visible to the public
  await act(adminToken, 'email-settings', { order_emails: false });
  const pub = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/app_flags?select=*`, { headers: { apikey: T.TEST_ANON_KEY } });
  assert.doesNotMatch(await pub.text(), /order_emails/);
  const ss = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/site_settings?select=key`, { headers: { apikey: T.TEST_ANON_KEY } });
  assert.doesNotMatch(await ss.text(), /order_emails/);
  assert.equal((await d.one('app_flags', 'select=value&key=eq.order_emails')).value, false);
  await act(adminToken, 'email-settings', { order_emails: true });
});

// ======================= WooCommerce-style notifications =======================
test('Avanti gets a copy of every customer email, unless copies are turned off', async () => {
  await reset();
  const o = await paidOrder();
  const conf = customerMail()[0];
  assert.equal(conf.bcc, undefined);                                           // the customer's email has no one else on it
  let copy = copyMail().at(-1);                                                  // Avanti's copy is a separate email
  assert.equal(copy.subject, `[Copy] ${conf.subject}`); assert.equal(copy.reply_to, 'jo.buyer@example.com');
  assert.match(copy.text, /^Copy of the email sent to jo\.buyer@example\.com/);
  assert.equal(copyMail().length, 1);                                            // the staff alert itself isn't copied
  assert.deepEqual(noCopies(await logs(`order_id=eq.${o.order_id}`)).length, 2);
  await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'in_production' });
  assert.equal(copyMail().length, 2); assert.match(copyMail().at(-1).subject, /^\[Copy\] Your order .* is being processed/);
  let r = await act(adminToken, 'email-settings', { order_email_copies: false });
  assert.equal(r.status, 200); assert.equal(r.data.copies, false);
  await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'dispatched', carrier: 'Sendle' });
  assert.match(customerMail().at(-1).subject, /on its way/); assert.equal(copyMail().length, 2);   // no copy while off
  r = await act(adminToken, 'email-settings', { order_email_copies: true });
  assert.equal(r.data.copies, true);
  // test mode never copies anyone else in
  process.env.EMAIL_TEST_RECIPIENT = 'tester@gya.test';
  await act(adminToken, 'order-transition', { order_id: o.order_id, to: 'delivered' });
  delete process.env.EMAIL_TEST_RECIPIENT;
  assert.ok(mocks.state.emails.slice(-2).every(m => m.to[0] === 'tester@gya.test'));
  assert.match(mocks.state.emails.at(-1).subject, /^\[TEST for info@avantiprint\.com\.au\] \[Copy\]/);
});

test('a failed payment alerts the Avanti team once; tidy-up cancellations stay silent', async () => {
  await reset();
  const o = await newOrder('stripe');
  const ev = id => stripeEvent(o, 'checkout.session.async_payment_failed', { payment_status: 'unpaid' }, id);
  assert.equal((await postStripe(ev('evt_fail_1'))).status, 200);
  await postStripe(ev('evt_fail_2'));
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'cancelled');
  const alerts = staffMail().filter(m => /^Payment failed for order AVP-/.test(m.subject));
  assert.equal(alerts.length, 1); assert.equal(alerts[0].reply_to, 'jo.buyer@example.com');
  assert.match(alerts[0].text, /not been charged/);
  assert.equal(customerMail().length, 0);                                      // the customer isn't emailed
  // staff cancelling an unfinished checkout, or the 14-day clean-up, send nothing
  const a = await newOrder('stripe');
  await act(adminToken, 'order-transition', { order_id: a.order_id, to: 'cancelled' });
  assert.equal(staffMail().filter(m => /Payment failed/.test(m.subject)).length, 1);
});

test('notes can be emailed to the customer; internal notes are not', async () => {
  await reset();
  const o = await paidOrder();
  let r = await act(adminToken, 'order-note', { order_id: o.order_id, note: 'Proof looks good, printing Monday.' });
  assert.equal(r.status, 200); assert.equal(customerMail().filter(m => /note about your order/.test(m.subject)).length, 0);
  r = await act(adminToken, 'order-note', { order_id: o.order_id, note: 'Hi Jo,\nyour banners ship Tuesday.', to_customer: true });
  assert.equal(r.status, 200); assert.equal(r.data.status, 'sent'); assert.equal(r.data.to, 'jo.buyer@example.com');
  const m = customerMail().filter(x => /A note about your order AVP-/.test(x.subject));
  assert.equal(m.length, 1); assert.match(m[0].text, /your banners ship Tuesday/); assert.match(m[0].html, /Hi Jo,<br>your banners ship Tuesday/);
  assert.ok(copyMail().some(c => /^\[Copy\] A note about your order/.test(c.subject)));
  assert.ok((await events(o.order_id)).some(e => /^Note emailed to the customer: Hi Jo/.test(e.note || '')));
  assert.ok((await logs(`order_id=eq.${o.order_id}&template=eq.order-note`)).length === 1);
  // a second note is a new email, not a duplicate
  await act(adminToken, 'order-note', { order_id: o.order_id, note: 'Shipped!', to_customer: true });
  assert.equal(customerMail().filter(x => /A note about your order/.test(x.subject)).length, 2);
  // notes are escaped, and refused while emails are off
  await act(adminToken, 'order-note', { order_id: o.order_id, note: '<script>x</script>', to_customer: true });
  assert.doesNotMatch(customerMail().at(-1).html, /<script>x/);
  await act(adminToken, 'email-settings', { order_emails: false });
  assert.equal((await act(adminToken, 'order-note', { order_id: o.order_id, note: 'hello', to_customer: true })).status, 409);
  await act(adminToken, 'email-settings', { order_emails: true });
  assert.equal((await act(editorToken, 'order-note', { order_id: o.order_id, note: 'x', to_customer: true })).status, 403);
});

// ======================= Artwork and delivery safeguards =======================
const MAILER = { slug: 'custom-branded-mailer-boxes', qty: 100, opts: { Material: 'White E Flute 1.5mm', 'Size (mm)': '225 × 160 × 80', Printing: 'Single side (outside only)' } };
async function upload(name, bytes) {   // the customer's browser uploading artwork (anonymous, incoming/ only)
  const path = `incoming/${crypto.randomUUID()}/Artwork-${name}`;
  const r = await fetch(`${T.TEST_SUPABASE_URL}/storage/v1/object/artwork/${path}`, { method: 'POST', headers: { apikey: T.TEST_ANON_KEY, 'Content-Type': 'application/pdf' }, body: Buffer.alloc(bytes, 1) });
  assert.equal(r.status, 200); return path;
}

test('a postcode without delivery pricing cannot be paid (never a cheaper or $0 rate)', async () => {
  await reset();
  const r = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'stripe',
    customer: { ...CUSTOMER, address: { ...CUSTOMER.address, suburb: 'Dubbo', postcode: '2830' } }, lines: [{ slug: 'wallpaper-sample', qty: 1, opts: {} }, LINE_BANNER] } });
  assert.equal(r.status, 400); assert.equal(r.data.error, 'Delivery pricing is currently unavailable for your postcode. Please contact us for a shipping quote.');
  assert.equal((await d.select('orders', 'select=id')).length, 0);   // nothing created
  assert.equal(mocks.state.stripeSessions.length, 0);                 // and nothing sent to Stripe
});

test('artwork the customer chose to upload must have arrived before payment', async () => {
  await reset(); await rateFor('mailer-boxes');
  const body = art => ({ provider: 'stripe', customer: CUSTOMER, lines: [{ ...MAILER, art }], delivery: { 'test-packaging': 'Metro' } });
  let r = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: body({ files: [{ side: 'Artwork', name: 'logo.pdf' }] }) });
  assert.equal(r.status, 400); assert.match(r.data.error, /didn't upload/);
  r = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: body({ later: true }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  await postStripe(stripeEvent({ order_id: r.data.order_id, row: await d.one('orders', `select=*&id=eq.${r.data.order_id}`) }));
  assert.ok(customerMail().some(m => /^Upload your artwork for order/.test(m.subject)));
  const path = await upload('logo.pdf', 1000);
  r = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: body({ files: [{ side: 'Front', name: 'logo.pdf', path, size: 1000 }, { side: 'Back', name: 'Same as front', copy: true }] }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const item = await d.one('order_items', `select=artwork&order_id=eq.${r.data.order_id}`);
  assert.equal(item.artwork.files[0].path, path); assert.equal(item.artwork.files[0].size, 1000); assert.equal(item.artwork.files[1].copy, true);
});

test('the new-order email carries the artwork: attached when small, always with download links', async () => {
  await reset(); await rateFor('mailer-boxes');
  const order = async files => { const o = await newOrder('stripe', { lines: [{ ...MAILER, art: { files } }], delivery: { 'test-packaging': 'Metro' } }); await postStripe(stripeEvent(o)); return o; };
  // small: attached, with links
  const p1 = await upload('logo.pdf', 2000);
  const a = await order([{ side: 'Artwork', name: 'logo.pdf', path: p1, size: 2000 }]);
  let s = staffMail().at(-1);
  assert.equal(s.attachments.length, 1); assert.equal(s.attachments[0].filename, 'logo.pdf');
  assert.match(s.attachments[0].path, /\/storage\/v1\/object\/sign\/artwork\/incoming\/.+token=/);
  assert.match(s.html, /Artwork \(attached\)/); assert.match(s.html, />Download</); assert.match(s.text, /object\/sign\/artwork/);
  const dl = await fetch(s.attachments[0].path); assert.equal(dl.status, 200);   // the link really downloads the file
  assert.equal(customerMail().at(-1).attachments, undefined);                      // the customer's email has no attachments
  // too big to attach: links only, and it says so
  const p2 = await upload('huge.pdf', 10);
  await order([{ side: 'Artwork', name: 'huge.pdf', path: p2, size: 20 * 1024 * 1024 }]);
  s = staffMail().at(-1);
  assert.equal(s.attachments, undefined); assert.match(s.text, /too large \(or too many\) to attach/); assert.match(s.html, />Download</);
  // the email service refuses the attachment: the team still gets the order, with links
  mocks.state.failAttachments = true;
  const p3 = await upload('logo2.pdf', 1500);
  const c = await order([{ side: 'Artwork', name: 'logo2.pdf', path: p3, size: 1500 }]);
  mocks.state.failAttachments = false;
  s = staffMail().at(-1);
  assert.equal(s.attachments, undefined); assert.match(s.text, /Download links work for 30 days/); assert.match(s.subject, /New order/);
  assert.deepEqual((await logs(`order_id=eq.${c.order_id}&template=eq.order-new-staff`)).map(l => l.status), ['failed', 'sent']);
  // no artwork: no artwork section
  await rateFor('mailer-boxes');
  await order(undefined);
  assert.doesNotMatch(staffMail().at(-1).text, /Artwork/);
  assert.equal((await d.one('orders', `select=status&id=eq.${a.order_id}`)).status, 'paid');
});

test('second review: one staff address from a list, honest note wording, attachment cap', async () => {
  await reset();
  process.env.ADMIN_NOTIFICATION_EMAIL = 'Orders@Avantiprint.com.au, jo@avantiprint.com.au';
  const o = await paidOrder();
  process.env.ADMIN_NOTIFICATION_EMAIL = 'info@avantiprint.com.au';
  const staff = mocks.state.emails.filter(m => /^New order/.test(m.subject));
  assert.deepEqual(staff.map(m => m.to), [['orders@avantiprint.com.au'], ['jo@avantiprint.com.au']]);   // one email each
  assert.deepEqual(mocks.state.emails.filter(m => /^\[Copy\]/.test(m.subject)).map(m => m.to[0]), ['orders@avantiprint.com.au', 'jo@avantiprint.com.au']);
  assert.equal(customerMail().length, 1);                                       // the customer's email is unaffected
  // with no setting, alerts go to Avanti and GYA
  const keep = process.env.ADMIN_NOTIFICATION_EMAIL; delete process.env.ADMIN_NOTIFICATION_EMAIL;
  assert.deepEqual(config().email.adminList, ['info@avantiprint.com.au', 'rowayne@gyaclients.com']);
  process.env.ADMIN_NOTIFICATION_EMAIL = keep;
  const r = await act(adminToken, 'email-settings', {});
  assert.equal(r.data.staff_email, 'info@avantiprint.com.au');
  // without the email service, the timeline doesn't claim the note was emailed
  process.env.RESEND_API_KEY = '';
  await act(adminToken, 'order-note', { order_id: o.order_id, note: 'Proof attached', to_customer: true });
  process.env.RESEND_API_KEY = 're_test_key';
  assert.ok((await events(o.order_id)).some(e => /^Note for the customer \(recorded only/.test(e.note || '')));
  // more than 6 files: links only
  await rateFor('mailer-boxes');
  const files = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(async n => ({ side: 'Artwork', name: `f${n}.pdf`, path: await upload(`f${n}.pdf`, 100), size: 100 })));
  const b = await newOrder('stripe', { lines: [{ ...MAILER, art: { files: files.slice(0, 4) } }, { ...MAILER, qty: 200, art: { files: files.slice(4) } }], delivery: { 'test-packaging': 'Metro' } });
  await postStripe(stripeEvent(b));
  const s = staffMail().at(-1);
  assert.equal(s.attachments, undefined); assert.equal((s.html.match(/>Download</g) || []).length, 8);
  assert.match(s.text, /too large \(or too many\) to attach/);
});

// ======================= "Supply artwork later" follow-up =======================
test('supply later: upload link emailed, Avanti told, customer uploads, team gets the files, one reminder', async () => {
  await reset(); await rateFor('mailer-boxes');
  const o = await newOrder('stripe', { lines: [{ ...MAILER, art: { later: true } }, LINE_BANNER], delivery: { 'test-packaging': 'Metro', 'pull-up-banners': 'Metro NSW delivery' } });
  await postStripe(stripeEvent(o));
  // the customer: confirmation with the button, plus a separate upload email
  const conf = customerMail().find(m => /^Order confirmed/.test(m.subject));
  assert.match(conf.html, /Upload your artwork/); assert.match(conf.text, new RegExp(`#/order/${o.order_id}\\?t=${o.token}&artwork=1`));
  const req = customerMail().find(m => /^Upload your artwork for order/.test(m.subject));
  assert.ok(req); assert.match(req.text, /Custom Branded Mailer Boxes|Mailer/i); assert.match(req.text, /9729 0139/);
  assert.doesNotMatch(req.text, /Banner/);                                       // only the item that needs artwork
  // Avanti: the new-order email flags it, with the customer's phone
  const alert = staffMail().find(m => /^New order/.test(m.subject));
  assert.match(alert.subject, /\(artwork to follow\)$/); assert.match(alert.text, /ARTWORK TO FOLLOW/); assert.match(alert.text, /0400 000 000/);
  // the order page knows what's needed
  let st = await call(checkout.GET, `/api/checkout?action=status&id=${o.order_id}&t=${o.token}`);
  const item = st.data.items.find(i => i.artwork_later);
  assert.ok(item && item.id); assert.equal(st.data.can_upload_artwork, true);
  // bad attempts are refused
  const up = body => call(checkout.POST, '/api/checkout?action=artwork', { method: 'POST', body });
  assert.equal((await up({ id: o.order_id, t: '00000000-0000-0000-0000-000000000000', item_id: item.id, files: [{ name: 'a.pdf', path: 'incoming/xxxxxxxx/a.pdf' }] })).status, 404);
  assert.equal((await up({ id: o.order_id, t: o.token, item_id: item.id, files: [{ name: 'a.pdf', path: 'incoming/12345678-aaaa/never-uploaded.pdf' }] })).status, 400);
  assert.equal((await up({ id: o.order_id, t: o.token, item_id: item.id, files: [{ name: 'a.pdf', path: '../media/x.pdf' }] })).status, 400);
  assert.equal((await up({ id: o.order_id, t: o.token, item_id: 999999999, files: [] })).status, 404);
  // the real upload
  const path = await upload('logo.pdf', 3000);
  const r = await up({ id: o.order_id, t: o.token, item_id: item.id, files: [{ name: 'logo.pdf', path, size: 3000 }] });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.remaining, 0);
  const row = await d.one('order_items', `select=artwork&id=eq.${item.id}`);
  assert.equal(row.artwork.later, false); assert.equal(row.artwork.files[0].path, path); assert.ok(row.artwork.supplied_after);
  assert.ok((await events(o.order_id)).some(e => e.actor === 'customer' && /uploaded artwork for .*logo\.pdf/.test(e.note || '')));
  const got = staffMail().find(m => /^Artwork received for order/.test(m.subject));
  assert.equal(got.attachments.length, 1); assert.equal(got.reply_to, 'jo.buyer@example.com');
  assert.match(got.text, /last artwork needed/);
  st = await call(checkout.GET, `/api/checkout?action=status&id=${o.order_id}&t=${o.token}`);
  assert.equal(st.data.items.some(i => i.artwork_later), false); assert.deepEqual(st.data.items.find(i => i.id === item.id).artwork_files, ['logo.pdf']);
  // no reminder once it's in
  await d.update('orders', `id=eq.${o.order_id}`, { paid_at: new Date(Date.now() - 3 * 86400000).toISOString() });
  let c = await call(cron.GET, '/api/cron', { headers: { authorization: 'Bearer cron-test-secret' } });
  assert.equal(c.data.artwork_reminders, 0);
  // a second order that never sends artwork: one reminder after 2 days, never two
  const o2 = await newOrder('stripe', { lines: [{ ...MAILER, art: { later: true } }], delivery: { 'test-packaging': 'Metro' } });
  await postStripe(stripeEvent(o2));
  c = await call(cron.GET, '/api/cron', { headers: { authorization: 'Bearer cron-test-secret' } });
  assert.equal(c.data.artwork_reminders, 0);                                    // too soon
  await d.update('orders', `id=eq.${o2.order_id}`, { paid_at: new Date(Date.now() - 3 * 86400000).toISOString() });
  c = await call(cron.GET, '/api/cron', { headers: { authorization: 'Bearer cron-test-secret' } });
  assert.equal(c.data.artwork_reminders, 1);
  c = await call(cron.GET, '/api/cron', { headers: { authorization: 'Bearer cron-test-secret' } });
  assert.equal(c.data.artwork_reminders, 0);
  assert.equal(customerMail().filter(m => /^Reminder: we still need your artwork/.test(m.subject)).length, 1);
  // staff can resend the link; not for an order that has its artwork
  assert.equal((await act(adminToken, 'order-resend-email', { order_id: o2.order_id, which: 'artwork' })).status, 200);
  assert.equal((await act(adminToken, 'order-resend-email', { order_id: o.order_id, which: 'artwork' })).status, 409);
  // once dispatched, uploads are refused
  await act(adminToken, 'order-transition', { order_id: o2.order_id, to: 'in_production' });
  await act(adminToken, 'order-transition', { order_id: o2.order_id, to: 'dispatched', carrier: 'Toll' === 'x' ? '' : 'Sendle' });
  const it2 = (await call(checkout.GET, `/api/checkout?action=status&id=${o2.order_id}&t=${o2.token}`)).data.items[0];
  assert.equal((await up({ id: o2.order_id, t: o2.token, item_id: it2.id, files: [{ name: 'late.pdf', path: await upload('late.pdf', 10), size: 10 }] })).status, 409);
});

// ======================= Shipping calculator (client spec v1.0) =======================
const shipCart = [{ slug: 'foamboard', qty: 3, opts: { Thickness: 'Foamboard 5mm', Size: '600mm x 400mm', Printing: 'Single Side' } },
  { slug: 'pull-up-banner', qty: 1, opts: {} }, { slug: 'posters', qty: 2, opts: { Material: 'Poster paper 220GSM, matte or gloss finish', Size: 'A1', Finish: 'Gloss' } }];

// shipping tests start from the starting settings, whatever an earlier run (or a person) saved
async function shipStart() {
  const g = await act(adminToken, 'shipping-get', {});
  if (JSON.stringify(g.data.config) === JSON.stringify(SEED)) return;
  const s = await act(adminToken, 'shipping-save', { config: structuredClone(SEED), note: 'test: starting settings', expect_version: g.data.version });
  assert.equal(s.status, 200, JSON.stringify(s.data));
}
test('shipping: simulator gives exactly what checkout charges, from the same engine', async () => {
  await reset(); await shipStart();
  const sim = await act(adminToken, 'shipping-simulate', { postcode: '2164', lines: shipCart });
  assert.equal(sim.status, 200, JSON.stringify(sim.data));
  const q = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: shipCart, postcode: '2164' } });
  assert.deepEqual(sim.data.checkout_view, q.data.shipping);
  const w = sim.data.working;
  assert.equal(w.zone.name, 'Sydney Metro'); assert.ok(w.packages.length >= 3);
  for (const p of w.packages) for (const k of ['length_mm', 'width_mm', 'height_mm', 'weight_g', 'band', 'base', 'charge_bps', 'width_surcharge', 'weight_surcharge', 'packaging', 'contents']) assert.ok(k in p, k);
  for (const k of ['base_subtotal', 'freight_selling', 'surcharges', 'packaging_cost', 'packaging_selling', 'before_minimum']) assert.ok(k in w.totals, k);
  assert.equal(w.inc_gst_cents, w.ex_gst_cents + w.gst_cents);
  // and the order stores the same figure
  const o = await newOrder('stripe', { lines: shipCart });
  assert.equal(o.row.shipping_ex_gst_cents, sim.data.checkout_view.ex_gst_cents);
  // on the live site (approval required) the unapproved zone would be unavailable
  assert.equal(sim.data.live_view.ok, false); assert.equal(sim.data.live_reason, 'zone_not_approved');
  // a custom item from the simulator
  const c = await act(adminToken, 'shipping-simulate', { postcode: '3000', lines: [{ name: 'Test board', qty: 2, spec: { profile: 'rigid', material: 'acm_3mm', length_mm: 1300, width_mm: 650 } }] });
  assert.equal(c.data.working.zone.name, 'Melbourne Metro'); assert.equal(c.data.working.packages[0].length_mm, 1320);
  // disabled zones still show the working in the simulator, but no price for customers
  const r = await act(adminToken, 'shipping-simulate', { postcode: '2830', lines: shipCart });
  assert.equal(r.data.checkout_view.ok, false); assert.equal(r.data.preview_view.ok, false);
  assert.equal((await act(editorToken, 'shipping-simulate', { postcode: '2164', lines: shipCart })).status, 403);
  assert.equal((await act(null, 'shipping-get', {})).status, 401);
});

test('shipping: settings are versioned; approvals are stamped; orders keep the version they used', async () => {
  await reset(); await shipStart();
  let g = await act(adminToken, 'shipping-get', {});
  assert.equal(g.status, 200); const v0 = g.data.version; assert.ok(v0 >= 1);
  assert.deepEqual(g.data.validation.errors, []);
  const conf = g.data.config;
  conf.zones.find(z => z.id === 'syd-metro').approval = { status: 'approved' };
  conf.zones.find(z => z.id === 'syd-metro').rates.small = 1200;
  let s = await act(adminToken, 'shipping-save', { config: conf, note: 'Approve Sydney', expect_version: v0 });
  assert.equal(s.status, 200, JSON.stringify(s.data)); assert.equal(s.data.version, v0 + 1);
  const syd = s.data.config.zones.find(z => z.id === 'syd-metro');
  assert.equal(syd.approval.status, 'approved'); assert.equal(syd.approval.by, 'admin:admin@avanti.test'); assert.ok(syd.approval.at);
  // stale saves are refused; broken settings are refused
  assert.equal((await act(adminToken, 'shipping-save', { config: conf, expect_version: v0 })).status, 409);
  const broken = structuredClone(s.data.config); broken.zones[0].ranges = [[3000, 2000]];
  const bad = await act(adminToken, 'shipping-save', { config: broken, expect_version: v0 + 1 });
  assert.equal(bad.status, 400); assert.match(bad.data.error, /not valid/);
  // an order stores the version and its own copy of the working
  const o = await newOrder('stripe', { lines: shipCart });
  assert.equal(o.row.shipping_config_version, v0 + 1);
  // later edits never change a saved order
  conf.zones.find(z => z.id === 'syd-metro').rates.small = 9900;
  s = await act(adminToken, 'shipping-save', { config: conf, expect_version: v0 + 1 });
  assert.equal(s.status, 200);
  const again = await d.one('orders', `select=shipping_quote,shipping_ex_gst_cents,shipping_config_version&id=eq.${o.order_id}`);
  assert.deepEqual(again.shipping_quote, o.row.shipping_quote); assert.equal(again.shipping_config_version, v0 + 1);
  await assert.rejects(d.update('orders', `id=eq.${o.order_id}`, { shipping_ex_gst_cents: 1 }), /immutable/);
  await assert.rejects(d.update('shipping_config_versions', `version=eq.${v0}`, { note: 'x' }), /read_only/);
  const hist = await act(adminToken, 'shipping-version', { version: v0 });
  assert.equal(hist.data.version, v0); assert.equal(hist.data.config.zones.find(z => z.id === 'syd-metro').rates.small, 1100);
  // the public can't read the settings tables directly
  const pub = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/shipping_config_versions?select=version`, { headers: { apikey: T.TEST_ANON_KEY } });
  assert.doesNotMatch(await pub.text(), /"version"/);
  // put the starting settings back for the other tests
  const seedBack = (await act(adminToken, 'shipping-version', { version: v0 })).data.config;
  await act(adminToken, 'shipping-save', { config: seedBack, note: 'restore', expect_version: v0 + 2 });
});

test('shipping: manual override keeps the original; courier costs feed profitability', async () => {
  await reset();
  const o = await newOrder('stripe', { lines: shipCart }); await postStripe(stripeEvent(o));
  const calc = o.row.shipping_ex_gst_cents;
  assert.equal((await act(adminToken, 'shipping-override', { order_id: o.order_id, new_ex_gst_cents: 5000 })).status, 400);   // needs a reason
  let r = await act(adminToken, 'shipping-override', { order_id: o.order_id, new_ex_gst_cents: 5000, reason: 'Customer collected part of the order' });
  assert.equal(r.status, 200); assert.equal(r.data.original_ex_gst_cents, calc);
  r = await act(adminToken, 'shipping-override', { order_id: o.order_id, new_ex_gst_cents: 4500, reason: 'Second thought' });
  assert.equal(r.data.original_ex_gst_cents, 5000);
  const row = await d.one('orders', `select=shipping_ex_gst_cents,shipping_override_ex_gst_cents,shipping_quote&id=eq.${o.order_id}`);
  assert.equal(row.shipping_ex_gst_cents, calc); assert.equal(row.shipping_override_ex_gst_cents, 4500); assert.ok(row.shipping_quote.packages);
  const hist = await d.select('shipping_overrides', `select=*&order_id=eq.${o.order_id}&order=created_at`);
  assert.equal(hist.length, 2); assert.equal(hist[0].actor, 'admin:admin@avanti.test'); assert.equal(hist[0].reason, 'Customer collected part of the order');
  await act(adminToken, 'shipping-courier', { order_id: o.order_id, kind: 'cost', amount_cents: 3100, carrier: 'Transdirect' });
  await act(adminToken, 'shipping-courier', { order_id: o.order_id, kind: 'adjustment', amount_cents: 400, note: 'Re-weigh' });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date());
  const p = await act(adminToken, 'shipping-profit', { from: today, to: today });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const line = p.data.rows.find(x => x.id === o.order_id);
  assert.equal(line.charged_ex_gst_cents, 4500); assert.equal(line.actual_cents, 3500); assert.equal(line.margin_cents, 1000); assert.equal(line.overridden, true);
  assert.equal(p.data.totals.margin_cents, 1000);
  assert.equal((await act(editorToken, 'shipping-override', { order_id: o.order_id, new_ex_gst_cents: 1, reason: 'x' })).status, 403);
});

// from the independent review (4 Nov 2026): what the browser adds can't lower delivery
test('shipping: extra or made-up options cannot change the delivery price', async () => {
  await reset(); await shipStart();
  const price = async lines => (await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines, postcode: '2164' } })).data;
  const acm = { slug: 'acm-panels', qty: 3, opts: { Material: 'Aluminium Composite Panel with polymeric print and gloss/matte laminate', Size: '600mm x 800mm', Printing: 'Single Side', Laminate: 'Matte' } };
  const pvc = { slug: 'foam-pvc', qty: 10, opts: { Thickness: 'PVC 5mm', Size: '600mm x 800mm', Printing: 'Single Side' } };
  for (const [line, extra] of [[acm, { 'Custom size': '100 x 100 mm' }], [pvc, { Note: 'corflute 3mm' }], [pvc, { Design: 'Corflute 3mm' }], [pvc, { Size2: '10mm x 10mm' }]]) {
    const plain = await price([line]), tricked = await price([{ ...line, opts: { ...line.opts, ...extra } }]);
    assert.ok(plain.shipping.ok); assert.equal(tricked.shipping.inc_gst_cents, plain.shipping.inc_gst_cents, JSON.stringify(extra));
  }
  // a choice that isn't one of the product's own choices is ignored too
  const odd = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: [{ ...pvc, opts: { ...pvc.opts, Printing: 'Corflute 3mm' } }], postcode: '2164' } });
  assert.equal(odd.status, 400);   // not a real combination, so it can't be priced at all
  // custom sizes are checked on the server
  const cf = opts => ({ slug: 'corflute-signs-custom-dimensions', qty: 1, opts: { Material: 'Corflute Signs 3mm', Printing: 'Single Side', Eyelets: 'No eyelets', ...opts } });
  let r = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: [cf({ 'Custom size': '1300 × 2400 mm' })], postcode: '2164' } });
  assert.equal(r.status, 400); assert.match(r.data.error, /maximum size/);
  r = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: [cf({ 'Custom size': '1.2m x 2.4m' })], postcode: '2164' } });
  assert.equal(r.status, 400);
  r = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: [cf({ 'Custom size': '1200 × 2400 mm' })], postcode: '2164' } });
  assert.equal(r.status, 200); assert.equal(r.data.shipping.zone, undefined);
  assert.ok(r.data.shipping.ok && r.data.shipping.ex_gst_cents > 15000, JSON.stringify(r.data.shipping));   // 1220 x 2420 mm packed: Oversized 2 with a 50% width surcharge, not the minimum
  // huge carts: unavailable, quickly
  const t0 = Date.now();
  r = await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: Array.from({ length: 100 }, () => ({ ...pvc, qty: 100000 })), postcode: '2164' } });
  assert.equal(r.status, 200); assert.equal(r.data.shipping.ok, false); assert.ok(Date.now() - t0 < 5000);
});

test('shipping: a postcode outside the chosen state is flagged on the order for staff', async () => {
  await reset(); await shipStart();
  const syd = (await act(adminToken, 'shipping-get', {})).data;
  const conf = syd.config; conf.zones.find(z => z.id === 'syd-metro').approval = { status: 'approved' };
  await act(adminToken, 'shipping-save', { config: conf, expect_version: syd.version });
  const o = await newOrder('stripe', { customer: { ...CUSTOMER, address: { ...CUSTOMER.address, state: 'WA' } } });
  assert.ok((await events(o.order_id)).some(e => /isn't normally in WA/.test(e.note || '')));
  const ok = await newOrder('stripe');
  assert.ok(!(await events(ok.order_id)).some(e => /isn't normally in/.test(e.note || '')));
});

// ---------- discount codes (10 Nov 2026) ----------
async function discountReset(on = true) {
  await reset();
  await d.remove('discount_codes', 'id=not.is.null');
  process.env.DISCOUNTS_ENABLED = on ? 'true' : 'false';
}
const mkCode = async (body) => { const r = await act(adminToken, 'discount-save', { active: true, ...body }); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.code; };
const quoteWith = (code, extra = {}) => call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: [LINE_BANNER], postcode: '2164', discount_code: code, ...extra } });

test('discounts: switched off (default) the code is ignored and checkout is exactly as before', async () => {
  await discountReset(false);
  await d.insert('discount_codes', { code: 'OFF10', applies_to: 'products', kind: 'percent', percent: 10 });
  const cfgR = await call(checkout.GET, '/api/checkout?action=config'); assert.equal(cfgR.data.discounts, false);
  const plain = await quoteWith(''), coded = await quoteWith('off10');
  assert.equal(coded.data.total_cents, plain.data.total_cents); assert.equal(coded.data.discount, null); assert.equal(coded.data.product_discount_cents, 0);
  const o = await newOrder('stripe', { discount_code: 'OFF10' });
  assert.equal(o.row.discount_code, null); assert.equal(o.row.total_cents, plain.data.total_cents);
  delete process.env.DISCOUNTS_ENABLED;
});

test('discounts: shipping code at checkout, Stripe lines match the order, use counted only after payment', async () => {
  await discountReset();
  assert.equal((await call(checkout.GET, '/api/checkout?action=config')).data.discounts, true);
  const c = await mkCode({ code: ' freeship ', description: 'Free delivery for Joey', applies_to: 'shipping', kind: 'percent', percent: '100' });
  assert.equal(c.code, 'FREESHIP'); assert.equal(c.status, 'Active');
  const plain = (await quoteWith('')).data, q = (await quoteWith('  FreeShip ')).data;
  assert.equal(q.discount.ok, true); assert.equal(q.shipping_discount_cents, plain.delivery_cents); assert.equal(q.product_discount_cents, 0);
  assert.equal(q.total_cents, plain.subtotal_cents);
  assert.equal(q.gst_cents, Math.round(plain.subtotal_cents / 11));   // GST on what is charged: no delivery GST left
  // no postcode yet: the code is accepted and the shipping discount follows once delivery is priced
  const early = (await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: [LINE_BANNER], discount_code: 'FREESHIP' } })).data;
  assert.equal(early.discount.ok, true); assert.equal(early.discount.shipping_pending, true);
  const o = await newOrder('stripe', { discount_code: 'freeship' });
  assert.equal(o.row.discount_code, 'FREESHIP'); assert.equal(o.row.discount_type, 'percent'); assert.equal(o.row.discount_applies_to, 'shipping');
  assert.equal(o.row.shipping_discount_cents, o.row.delivery_cents); assert.equal(o.row.total_cents, o.row.subtotal_cents);
  const s = mocks.state.stripeSessions.at(-1);
  let sum = 0; for (let i = 0; s.params[`line_items[${i}][quantity]`]; i++) sum += +s.params[`line_items[${i}][quantity]`] * +s.params[`line_items[${i}][price_data][unit_amount]`];
  assert.equal(sum, o.row.total_cents); assert.equal(s.params['metadata[discount_code]'], 'FREESHIP');
  assert.equal((await d.one('discount_codes', `select=uses&code=eq.FREESHIP`)).uses, 0);   // not used until paid
  await postStripe(stripeEvent(o));
  assert.equal((await d.one('orders', `select=status&id=eq.${o.order_id}`)).status, 'paid');
  assert.equal((await d.one('discount_codes', `select=uses&code=eq.FREESHIP`)).uses, 1);
  await postStripe(stripeEvent(o, 'checkout.session.completed', {}, 'evt_again'));   // a repeated webhook doesn't count twice
  assert.equal((await d.one('discount_codes', `select=uses&code=eq.FREESHIP`)).uses, 1);
  // the first notice stopped before the use was counted: the next repeat of the notice catches it up, once
  await d.remove('discount_redemptions', `order_id=eq.${o.order_id}`); await d.update('discount_codes', 'code=eq.FREESHIP', { uses: 0 });
  await postStripe(stripeEvent(o, 'checkout.session.completed', {}, 'evt_retry_1'));
  await postStripe(stripeEvent(o, 'checkout.session.completed', {}, 'evt_retry_2'));
  assert.equal((await d.one('discount_codes', `select=uses&code=eq.FREESHIP`)).uses, 1);
  assert.equal((await d.select('discount_redemptions', `select=id&order_id=eq.${o.order_id}`)).length, 1);
  const mail = mocks.state.emails.find(m => m.to[0] === 'jo.buyer@example.com' && /Order confirmed/.test(m.subject));
  assert.match(mail.html, /Shipping discount \(FREESHIP\)/); assert.match(mail.text, /Shipping discount \(FREESHIP\): -\$/);
  const staff = mocks.state.emails.find(m => /^New order/.test(m.subject));
  assert.match(staff.html, /Shipping discount \(FREESHIP\)/);
  const got = await act(adminToken, 'discount-get', { id: c.id });
  assert.equal(got.data.orders.length, 1); assert.equal(got.data.orders[0].order.number, o.number);
  const st = await call(checkout.GET, `/api/checkout?action=status&id=${o.order_id}&t=${o.token}`);
  assert.equal(st.data.discount_code, 'FREESHIP'); assert.equal(st.data.shipping_discount_cents, o.row.delivery_cents);
});

test('discounts: product codes (percent, flat, selected products) and PayPal breakdown', async () => {
  await discountReset();
  await mkCode({ code: 'TEN', applies_to: 'products', kind: 'percent', percent: '10' });
  await mkCode({ code: 'BANNER20', applies_to: 'products', product_scope: 'selected', product_slugs: ['pull-up-banner'], kind: 'amount', amount: '20' });
  await mkCode({ code: 'TOPPER5', applies_to: 'products', product_scope: 'selected', product_slugs: ['name-and-age-cake-topper'], kind: 'amount', amount: '5' });
  const plain = (await quoteWith('')).data;
  const ten = (await quoteWith('ten')).data;
  assert.equal(ten.product_discount_cents, Math.floor((plain.subtotal_cents * 1000 + 5000) / 10000));
  assert.equal(ten.total_cents, plain.subtotal_cents - ten.product_discount_cents + plain.delivery_cents);
  assert.equal(ten.gst_cents, Math.round((plain.subtotal_cents - ten.product_discount_cents) / 11) + plain.shipping.gst_cents);
  const b20 = (await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: [LINE_BANNER, LINE_TOPPER], postcode: '2164', discount_code: 'banner20' } })).data;
  assert.equal(b20.product_discount_cents, 2000);   // once, not per banner
  const topper = (await quoteWith('TOPPER5')).data;    // no topper in the cart
  assert.equal(topper.discount.ok, false); assert.equal(topper.discount.message, "That code isn't valid"); assert.equal(topper.total_cents, plain.total_cents);
  const o = await newOrder('paypal', { lines: [LINE_BANNER, LINE_TOPPER], discount_code: 'Banner20' });
  const pp = mocks.state.paypalOrders[o.row.provider_session_id].body.purchase_units[0];
  assert.equal(pp.amount.breakdown.discount.value, '20.00'); assert.equal(pp.amount.value, (o.row.total_cents / 100).toFixed(2));
  const bd = pp.amount.breakdown;
  assert.equal(Math.round(+bd.item_total.value * 100) + Math.round(+bd.shipping.value * 100) - 2000, o.row.total_cents);
  mocks.approve(o.row.provider_session_id);
  await call(checkout.GET, `/api/checkout?action=paypal-return&order=${o.order_id}&token=${o.row.provider_session_id}`);
  assert.equal((await d.one('orders', `select=status,product_discount_cents&id=eq.${o.order_id}`)).status, 'paid');
  assert.equal((await d.one('discount_codes', 'select=uses&code=eq.BANNER20')).uses, 1);
  // Stripe with a product code: discounted lines are whole-line amounts that add up to the total
  const s1 = await newOrder('stripe', { lines: [LINE_BANNER, LINE_TOPPER], discount_code: 'TEN' });
  const s = mocks.state.stripeSessions.at(-1);
  let sum = 0; for (let i = 0; s.params[`line_items[${i}][quantity]`]; i++) sum += +s.params[`line_items[${i}][quantity]`] * +s.params[`line_items[${i}][price_data][unit_amount]`];
  assert.equal(sum, s1.row.total_cents); assert.match(s.params['line_items[0][price_data][product_data][description]'], /Discount code TEN/);
});

test('discounts: plain messages for codes that can not be used, and order creation refuses them', async () => {
  await discountReset();
  const msg = async code => (await quoteWith(code)).data.discount.message;
  assert.equal(await msg('NOSUCHCODE'), "That code isn't valid");
  assert.equal(await msg('bad code!'), "That code isn't valid");
  const off = await mkCode({ code: 'SLEEPING', applies_to: 'products', kind: 'percent', percent: '5', active: false });
  assert.equal(await msg('sleeping'), "That code isn't valid");            // same message as a code that doesn't exist
  await mkCode({ code: 'OLD', applies_to: 'products', kind: 'percent', percent: '5', start_date: '2025-01-01', end_date: '2025-01-31' });
  assert.equal(await msg('old'), 'That code has expired');
  await mkCode({ code: 'SOON', applies_to: 'products', kind: 'percent', percent: '5', start_date: '2099-01-01' });
  assert.equal(await msg('soon'), "That code isn't valid");
  await mkCode({ code: 'BIGSPEND', applies_to: 'products', kind: 'amount', amount: '50', min_subtotal: '1000' });
  assert.equal(await msg('bigspend'), 'Your order needs to be at least $1,000.00 to use this code');
  const one = await mkCode({ code: 'ONCE', applies_to: 'products', kind: 'percent', percent: '5', usage_limit: '1' });
  await d.update('discount_codes', `id=eq.${one.id}`, { uses: 1 });
  assert.equal(await msg('once'), 'That code has already been used the maximum number of times');
  const r = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'stripe', customer: CUSTOMER, lines: [LINE_BANNER], discount_code: 'OLD' } });
  assert.equal(r.status, 400); assert.match(r.data.error, /That code has expired. Please remove it/);
  // per-customer limit: the same email can't use it twice once the first order is paid
  await mkCode({ code: 'WELCOME', applies_to: 'products', kind: 'percent', percent: '10', per_email_limit: '1' });
  const o = await newOrder('stripe', { discount_code: 'WELCOME' }); await postStripe(stripeEvent(o));
  const again = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'stripe', customer: CUSTOMER, lines: [LINE_BANNER], discount_code: 'welcome' } });
  assert.equal(again.status, 400); assert.match(again.data.error, /used the maximum number of times/);
  const other = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'stripe', customer: { ...CUSTOMER, email: 'someone.else@example.com' }, lines: [LINE_BANNER], discount_code: 'welcome' } });
  assert.equal(other.status, 201);
  // a browser can't send its own discount or total
  const forged = (await call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines: [LINE_BANNER], postcode: '2164', product_discount_cents: 99999, total_cents: 1, discount: { ok: true } } })).data;
  assert.equal(forged.product_discount_cents, 0); assert.equal(forged.discount, null);
  assert.equal(off.status, 'Inactive');
});

test('discounts: dashboard rules (admin only, validation, duplicates, delete vs deactivate, no public access)', async () => {
  await discountReset();
  for (const [body, re] of [[{ code: 'A', applies_to: 'products', kind: 'percent', percent: '10' }, /letters and numbers/], [{ code: 'X-1', applies_to: 'products', kind: 'percent', percent: '10' }, /letters and numbers/],
    [{ code: 'P0', applies_to: 'products', kind: 'percent', percent: '0' }, /more than 0/], [{ code: 'P101', applies_to: 'products', kind: 'percent', percent: '101' }, /no more than 100/],
    [{ code: 'AMT', applies_to: 'shipping', kind: 'amount', amount: '5.555' }, /2 decimal/], [{ code: 'SEL', applies_to: 'products', product_scope: 'selected', product_slugs: [], kind: 'percent', percent: '5' }, /at least one product/],
    [{ code: 'DATES', applies_to: 'products', kind: 'percent', percent: '5', start_date: '2026-12-10', end_date: '2026-12-01' }, /end date is before/],
    [{ code: 'LIM', applies_to: 'products', kind: 'percent', percent: '5', usage_limit: '0' }, /whole number/]]) {
    const r = await act(adminToken, 'discount-save', body); assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.data.error, re);
  }
  const c = await mkCode({ code: 'SPRING', applies_to: 'products', kind: 'amount', amount: '12.50', start_date: '2026-11-12', end_date: '2026-11-30' });
  assert.equal(c.amount_cents, 1250); assert.equal(c.start_date, '2026-11-12'); assert.equal(c.end_date, '2026-11-30'); assert.equal(c.starts_at, '2026-11-11T13:00:00.000+00:00');
  assert.equal((await act(adminToken, 'discount-save', { code: 'spring', applies_to: 'shipping', kind: 'percent', percent: '5' })).status, 409);
  const edited = (await act(adminToken, 'discount-save', { id: c.id, code: 'SPRING', applies_to: 'products', kind: 'percent', percent: '15', description: 'Spring sale' })).data.code;
  assert.equal(edited.percent, 15); assert.equal(edited.description, 'Spring sale');
  // used code: can't be deleted or renamed, can be switched off
  const o = await newOrder('stripe', { discount_code: 'SPRING' }); await postStripe(stripeEvent(o));
  assert.equal((await act(adminToken, 'discount-delete', { id: c.id })).status, 409);
  assert.equal((await act(adminToken, 'discount-save', { id: c.id, code: 'SPRING2', applies_to: 'products', kind: 'percent', percent: '15' })).status, 409);
  const offR = await act(adminToken, 'discount-active', { id: c.id, active: false }); assert.equal(offR.data.code.status, 'Inactive');
  assert.equal((await quoteWith('spring')).data.discount.message, "That code isn't valid");
  const unused = await mkCode({ code: 'TYPO', applies_to: 'shipping', kind: 'amount', amount: '5' });
  assert.equal((await act(adminToken, 'discount-delete', { id: unused.id })).status, 200);
  const list = (await act(adminToken, 'discount-list', {})).data; assert.equal(list.ready, true); assert.deepEqual(list.codes.map(x => x.code), ['SPRING']);
  // editors and the public never reach codes
  for (const [action, body] of [['discount-list', {}], ['discount-get', { id: c.id }], ['discount-save', { code: 'EDIT1', applies_to: 'shipping', kind: 'percent', percent: '5' }], ['discount-delete', { id: c.id }], ['discount-active', { id: c.id, active: true }]])
    assert.equal((await act(editorToken, action, body)).status, 403, action);
  assert.equal((await act(null, 'discount-list', {})).status, 401);
  const pub = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/discount_codes?select=*`, { headers: { apikey: T.TEST_ANON_KEY } });
  assert.ok(pub.status >= 400 || (await pub.json()).length === 0, 'anon must not read codes');
  const ed = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/discount_codes?select=*`, { headers: { apikey: T.TEST_ANON_KEY, Authorization: `Bearer ${editorToken}` } });
  assert.ok(ed.status >= 400 || (await ed.json()).length === 0, 'editor must not read codes');
  const red = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/rpc/discount_redeem`, { method: 'POST', headers: { apikey: T.TEST_ANON_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_order: o.order_id }) });
  assert.ok(red.status >= 400, 'the public cannot count uses');
  delete process.env.DISCOUNTS_ENABLED;
});

// ---------- refunds from the dashboard, tax invoices, adjustment notes (20 Nov 2026) ----------
const adm = (action, body = {}, tok) => call(admin.POST, `/api/admin?action=${action}`, { method: 'POST', body, headers: auth(tok || adminToken) });
const VALID_ABN = '51 824 753 556';   // the ATO's example ABN (passes the check)
// Real-money mode against the mocks (live-style keys never leave this machine): real invoice numbers.
const liveMode = () => { process.env.STRIPE_SECRET_KEY = 'rk_live_mock_only'; process.env.PAYPAL_ENV = 'live'; };
const testMode = () => { process.env.STRIPE_SECRET_KEY = 'rk_test_123'; delete process.env.PAYPAL_ENV; };
async function moneyReset({ refunds = true, invoices = true, details = true, live = true } = {}) {
  await reset();
  if (live) liveMode(); else testMode();
  if (refunds) process.env.REFUNDS_ENABLED = 'true'; else delete process.env.REFUNDS_ENABLED;
  if (invoices) process.env.INVOICES_ENABLED = 'true'; else delete process.env.INVOICES_ENABLED;
  await d.remove('business_details', 'id=gte.0');
  await d.update('invoice_counters', 'series=not.is.null', { last: 0 });
  mocks.state.stripeRefunds.length = 0; mocks.state.paypalRefunds.length = 0; mocks.state.stripeRefundFail = null; mocks.state.paypalRefundFail = null;
  mocks.state.stripeRefundStatus = 'succeeded'; mocks.state.stripeRefundLost = null; mocks.state.paypalRefundLost = null; mocks.state.paypalCaptureStatus = {};
  if (details && invoices) {
    const r = await adm('business-save', { legal_name: 'Example Signs Pty Ltd', trading_name: 'Avanti Print & Design', abn: VALID_ABN,
      address: '1 Test Street, Smithfield NSW 2164', phone: '(02) 9729 0139', email: 'info@avantiprint.com.au', invoice_footer: 'Thank you for your business.' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
}
const ppHdr = { 'paypal-transmission-sig': 'valid-signature', 'paypal-transmission-id': 't', 'paypal-transmission-time': 'now', 'paypal-cert-url': 'https://x', 'paypal-auth-algo': 'SHA256withRSA' };
const postPaypal = ev => call(webhooks.POST, '/api/webhooks?provider=paypal', { method: 'POST', body: ev, headers: ppHdr });
const orderRow = id => d.one('orders', `select=*&id=eq.${id}`);
const refundRows = id => d.select('refunds', `select=*&order_id=eq.${id}&order=created_at`);
async function paidStripe(extra) { const o = await newOrder('stripe', extra); assert.equal((await postStripe(stripeEvent(o))).status, 200); return o; }
async function paidPaypal() {
  const o = await newOrder('paypal'), ppId = o.row.provider_session_id; mocks.approve(ppId);
  await call(checkout.GET, `/api/checkout?action=paypal-return&order=${o.order_id}&token=${ppId}`);
  return { ...o, capture: `CAP-${ppId}` };
}

test('refunds and invoices: switched off (default) nothing changes', async () => {
  await moneyReset({ refunds: false, invoices: false });
  const cfgR = await call(checkout.GET, '/api/checkout?action=config');
  assert.equal(cfgR.data.invoices, undefined);
  const f = await adm('money-features'); assert.deepEqual([f.data.refunds, f.data.invoices], [false, false]);
  const o = await paidStripe({ customer: { ...CUSTOMER, company: 'Buyer Co', abn: VALID_ABN } });
  const row = await orderRow(o.order_id);
  assert.equal(row.status, 'paid'); assert.equal(row.invoice_number, null); assert.equal(row.buyer_abn, null);
  assert.equal(mocks.state.emails.filter(m => /tax invoice/i.test(m.subject)).length, 0);
  const r = await adm('order-refund', { order_id: o.order_id, full: true, reason: 'Order cancelled' });
  assert.equal(r.status, 409); assert.match(r.data.error, /switched off/);
  assert.equal(mocks.state.stripeRefunds.length, 0);
  // a refund made in Stripe still works the way it always has
  mocks.state.stripeRefunds.push({ id: 're_x1', payment_intent: row.provider_ref, amount: row.total_cents, status: 'succeeded', metadata: {} });
  await postStripe(stripeEvent(o, 'charge.refunded', { object: 'charge', payment_intent: row.provider_ref, amount: row.total_cents, amount_refunded: row.total_cents, refunded: true }));
  assert.equal((await orderRow(o.order_id)).status, 'refunded');
  assert.equal((await refundRows(o.order_id)).length, 0);
});

test('invoices: no invoice without the legal name and ABN; the ABN must pass the check', async () => {
  await moneyReset({ details: false });
  const bad = await adm('business-save', { legal_name: 'Example Signs Pty Ltd', abn: '51 824 753 557' });
  assert.equal(bad.status, 400); assert.match(bad.data.error, /ABN check/);
  const f = await adm('money-features'); assert.equal(f.data.invoices, true); assert.equal(f.data.details_complete, false);
  const o = await paidStripe();
  assert.equal((await orderRow(o.order_id)).invoice_number, null);
  assert.ok((await events(o.order_id)).some(e => /No tax invoice was created: the business legal name or ABN is missing/.test(e.note || '')));
  const g = await adm('invoice-generate', { order_id: o.order_id }); assert.equal(g.status, 409); assert.match(g.data.error, /Business details/);
});

test('invoices: emailed once after payment with the PDF; numbered; secure link; business buyer details', async () => {
  await moneyReset();
  const cfgR = await call(checkout.GET, '/api/checkout?action=config'); assert.equal(cfgR.data.invoices, true);
  const o = await paidStripe({ customer: { ...CUSTOMER, company: 'Buyer Co Pty Ltd', abn: '51824753557' } });   // mistyped ABN: kept, not blocked
  let row = await orderRow(o.order_id);
  assert.equal(row.invoice_number, 'AV-000001'); assert.equal(row.invoice_issued_at, row.paid_at); assert.ok(row.invoice_pdf_path); assert.ok(row.invoice_sent_at);
  assert.equal(row.buyer_business_name, 'Buyer Co Pty Ltd'); assert.equal(row.buyer_abn, '51824753557');
  const inv = mocks.state.emails.filter(m => /^Your tax invoice from Avanti Print & Design \(order /.test(m.subject));
  assert.equal(inv.length, 1); assert.equal(inv[0].to[0], 'jo.buyer@example.com');
  assert.equal(inv[0].attachments.length, 1); assert.equal(inv[0].attachments[0].filename, 'Tax invoice AV-000001.pdf');
  assert.equal(Buffer.from(inv[0].attachments[0].content, 'base64').subarray(0, 5).toString(), '%PDF-');
  assert.match(inv[0].html, /action=invoice&amp;order=|action=invoice&order=/);
  assert.ok(!/\u2014/.test(inv[0].html + inv[0].text), 'no em dashes in the email');
  // the order confirmation still goes as before
  assert.equal(mocks.state.emails.filter(m => /^Order confirmed/.test(m.subject)).length, 1);
  // a repeated payment notice never sends it twice
  await postStripe(stripeEvent(o)); await postStripe(stripeEvent(o));
  assert.equal(mocks.state.emails.filter(m => /tax invoice/i.test(m.subject)).length, 1);
  // customer's link: right token opens a short-lived signed file; wrong token does not
  const ok = await call(checkout.GET, `/api/checkout?action=invoice&order=${o.order_id}&t=${o.token}`);
  assert.equal(ok.status, 302); assert.match(ok.headers.get('location'), /\/storage\/v1\/object\/sign\/invoices\//);
  const pdf = await fetch(ok.headers.get('location')); assert.equal(pdf.status, 200); assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  assert.equal((await call(checkout.GET, `/api/checkout?action=invoice&order=${o.order_id}&t=wrong`)).status, 404);
  // the private bucket is not readable without a signed link
  const anon = await fetch(`${T.TEST_SUPABASE_URL}/storage/v1/object/authenticated/invoices/${row.invoice_pdf_path}`, { headers: { apikey: T.TEST_ANON_KEY } });
  assert.ok(anon.status >= 400, 'invoice PDFs are private');
  // dashboard: download and resend to an accounts address
  const u = await adm('invoice-url', { order_id: o.order_id }); assert.equal(u.status, 200); assert.match(u.data.url, /sign/);
  const rs = await adm('invoice-resend', { order_id: o.order_id, to: 'accounts@buyerco.example' });
  assert.equal(rs.status, 200); assert.equal(mocks.state.emails.filter(m => m.to[0] === 'accounts@buyerco.example' && /tax invoice/i.test(m.subject)).length, 1);
  // the editor role can't touch any of it
  for (const [a, b] of [['order-refund', { order_id: o.order_id, full: true, reason: 'Order cancelled' }], ['business-save', { legal_name: 'X', abn: VALID_ABN }], ['invoice-resend', { order_id: o.order_id }]])
    assert.equal((await adm(a, b, editorToken)).status, 403, a);
  assert.equal((await call(admin.POST, '/api/admin?action=order-refund', { method: 'POST', body: { order_id: o.order_id } })).status, 401);
  const ed = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/refunds?select=id`, { headers: { apikey: T.TEST_ANON_KEY, Authorization: `Bearer ${editorToken}` } });
  assert.ok(ed.status >= 400 || (await ed.json()).length === 0, 'editor must not read refunds');
  const bz = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/business_details?select=id`, { headers: { apikey: T.TEST_ANON_KEY } });
  assert.ok(bz.status >= 400 || (await bz.json()).length === 0, 'the public cannot read business details');
  const rpc = await fetch(`${T.TEST_SUPABASE_URL}/rest/v1/rpc/invoice_assign`, { method: 'POST', headers: { apikey: T.TEST_ANON_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_order: o.order_id }) });
  assert.ok(rpc.status >= 400, 'the public cannot take invoice numbers');
});

test('invoices: numbers have no gaps or duplicates when many orders are paid at once', async () => {
  await moneyReset();
  const orders = [];
  for (let i = 0; i < 12; i++) orders.push(await newOrder('stripe'));
  // all twelve payment notices at the same moment
  const rs = await Promise.all(orders.map(o => postStripe(stripeEvent(o))));
  rs.forEach(r => assert.equal(r.status, 200));
  const nums = (await d.select('orders', `select=invoice_number&id=in.(${orders.map(o => o.order_id).join(',')})`)).map(r => r.invoice_number).sort();
  assert.deepEqual(nums, Array.from({ length: 12 }, (_, i) => `AV-${String(i + 1).padStart(6, '0')}`));
  // and straight at the database, twenty calls racing for the same few orders
  const again = await Promise.all(orders.flatMap(o => [o, o]).map(o => d.rpc('invoice_assign', { p_order: o.order_id })));
  assert.equal(new Set(again).size, 12);
  assert.equal((await d.one('invoice_counters', 'select=last&series=eq.invoice')).last, 12);
  assert.equal(mocks.state.emails.filter(m => /tax invoice/i.test(m.subject)).length, 12);
});

test('refunds (Stripe): partial then the rest, adjustment notes, emails, caps, repeats and webhooks never double count', async () => {
  await moneyReset();
  const o = await paidStripe(), total = (await orderRow(o.order_id)).total_cents, pi = (await orderRow(o.order_id)).provider_ref;
  let info = await adm('order-money', { order_id: o.order_id });
  assert.equal(info.data.left_cents, total); assert.equal(info.data.block, null); assert.equal(info.data.method, 'Card (Stripe)');
  // partial refund of $10.00
  let r = await adm('order-refund', { order_id: o.order_id, amount: '10.00', reason: 'Reprint or fault', note: 'One banner faded', notify: true, request_key: 'k1' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'succeeded'); assert.equal(r.data.refunded_cents, 1000); assert.equal(r.data.left_cents, total - 1000);
  assert.equal(r.data.order_status, 'paid'); assert.equal(r.data.adjustment_number, null);   // number given just after; read it back
  assert.equal(mocks.state.stripeRefunds.length, 1);
  const sr = mocks.state.stripeRefunds[0];
  assert.equal(sr.payment_intent, pi); assert.equal(sr.amount, 1000); assert.match(sr.idem, /^refund-/); assert.ok(sr.metadata.refund_id);
  let rows = await refundRows(o.order_id);
  assert.equal(rows.length, 1); assert.equal(rows[0].adjustment_number, 'AN-000001'); assert.ok(rows[0].adjustment_pdf_path); assert.equal(rows[0].provider_refund_id, sr.id);
  const re = mocks.state.emails.filter(m => m.subject === 'Your refund from Avanti Print & Design');
  assert.equal(re.length, 1); assert.match(re[0].text, /5 to 10 business days/); assert.equal(re[0].attachments[0].filename, 'Adjustment note AN-000001.pdf');
  // the same request again (double click): nothing new happens
  r = await adm('order-refund', { order_id: o.order_id, amount: '10.00', reason: 'Reprint or fault', note: 'One banner faded', request_key: 'k1' });
  assert.equal(r.status, 200); assert.equal(r.data.repeated, true); assert.equal(mocks.state.stripeRefunds.length, 1);
  // Stripe's own notices about that refund: recorded once
  const ch = { object: 'charge', payment_intent: pi, amount: total, amount_refunded: 1000, refunded: false };
  await postStripe(stripeEvent(o, 'charge.refunded', ch)); await postStripe(stripeEvent(o, 'refund.updated', { object: 'refund', id: sr.id, payment_intent: pi }));
  assert.equal((await orderRow(o.order_id)).refunded_cents, 1000); assert.equal((await refundRows(o.order_id)).length, 1);
  // more than is left is refused, before anything reaches Stripe
  r = await adm('order-refund', { order_id: o.order_id, amount: ((total - 999) / 100).toFixed(2), reason: 'Order cancelled' });
  assert.equal(r.status, 400); assert.match(r.data.error, /at most/); assert.equal(mocks.state.stripeRefunds.length, 1);
  // "Other" needs a note
  r = await adm('order-refund', { order_id: o.order_id, amount: '1.00', reason: 'Other' }); assert.equal(r.status, 400);
  // the rest: full refund, quietly moves the order to Refunded (the refund email is the customer's message)
  const before = mocks.state.emails.length;
  r = await adm('order-refund', { order_id: o.order_id, full: true, reason: 'Order cancelled', notify: true, request_key: 'k2' });
  assert.equal(r.status, 200); assert.equal(r.data.refunded_cents, total); assert.equal(r.data.left_cents, 0); assert.equal(r.data.order_status, 'refunded');
  const after = mocks.state.emails.slice(before);
  assert.equal(after.filter(m => /^Refund for order/.test(m.subject)).length, 0, 'no second, older-style refund email');
  assert.equal(after.filter(m => m.subject === 'Your refund from Avanti Print & Design').length, 1);
  rows = await refundRows(o.order_id); assert.deepEqual(rows.map(x => x.adjustment_number), ['AN-000001', 'AN-000002']);
  r = await adm('order-refund', { order_id: o.order_id, amount: '1.00', reason: 'Order cancelled' }); assert.equal(r.status, 409); assert.match(r.data.error, /already been refunded in full/);
  // two staff pressing Refund together on a fresh order: never more than was paid
  const o2 = await paidStripe(), t2 = (await orderRow(o2.order_id)).total_cents;
  const both = await Promise.all([1, 2].map(i => adm('order-refund', { order_id: o2.order_id, amount: ((t2 - 100) / 100).toFixed(2), reason: 'Order cancelled', request_key: `race-${i}` })));
  assert.equal(both.filter(x => x.status === 200).length, 1); assert.equal(both.filter(x => x.status === 409).length, 1);
  assert.equal((await orderRow(o2.order_id)).refunded_cents, t2 - 100);
  // the adjustment note and invoice download
  const u = await adm('invoice-url', { refund_id: rows[0].id }); assert.equal(u.status, 200);
  const pdf = await fetch(u.data.url); assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
});

test('refunds (Stripe): a refused refund records nothing as refunded; a refund made in Stripe updates the order', async () => {
  await moneyReset();
  const o = await paidStripe(), row = await orderRow(o.order_id);
  mocks.state.stripeRefundFail = { code: 'balance_insufficient', message: 'Insufficient available balance' };
  let r = await adm('order-refund', { order_id: o.order_id, amount: '5.00', reason: 'Order cancelled' });
  assert.equal(r.status, 502); assert.match(r.data.error, /enough balance/);
  assert.equal((await orderRow(o.order_id)).refunded_cents, 0);
  assert.equal((await refundRows(o.order_id))[0].status, 'failed');
  mocks.state.stripeRefundFail = null;
  // made directly in the Stripe dashboard (no metadata of ours)
  mocks.state.stripeRefunds.push({ id: 're_dash_1', payment_intent: row.provider_ref, amount: 2500, status: 'succeeded', metadata: {} });
  await postStripe(stripeEvent(o, 'charge.refunded', { object: 'charge', payment_intent: row.provider_ref, amount: row.total_cents, amount_refunded: 2500 }));
  await postStripe(stripeEvent(o, 'charge.refunded', { object: 'charge', payment_intent: row.provider_ref, amount: row.total_cents, amount_refunded: 2500 }));
  const rows = (await refundRows(o.order_id)).filter(x => x.status === 'succeeded');
  assert.equal(rows.length, 1); assert.equal(rows[0].source, 'stripe'); assert.equal(rows[0].reason, 'Refunded in Stripe'); assert.equal(rows[0].adjustment_number, 'AN-000001');
  assert.equal((await orderRow(o.order_id)).refunded_cents, 2500); assert.equal((await orderRow(o.order_id)).status, 'paid');
  assert.ok((await events(o.order_id)).some(e => /made directly in Stripe/.test(e.note || '')));
  // the customer isn't emailed by us for a refund made in Stripe (Stripe tells them)
  assert.equal(mocks.state.emails.filter(m => /Your refund/.test(m.subject)).length, 0);
  // a refund Stripe reports as pending counts towards the cap but not the refunded total until it succeeds
  mocks.state.stripeRefundStatus = 'pending';
  r = await adm('order-refund', { order_id: o.order_id, amount: '3.00', reason: 'Order cancelled' });
  assert.equal(r.status, 200); assert.equal(r.data.status, 'pending'); assert.equal((await orderRow(o.order_id)).refunded_cents, 2500);
  mocks.state.stripeRefunds.at(-1).status = 'succeeded';
  await postStripe(stripeEvent(o, 'refund.updated', { object: 'refund', payment_intent: row.provider_ref }));
  assert.equal((await orderRow(o.order_id)).refunded_cents, 2800);
});

test('refunds (PayPal): capture refund from the dashboard, PayPal notices not counted twice, refunds made in PayPal added', async () => {
  await moneyReset();
  const o = await paidPaypal(), row = await orderRow(o.order_id);
  assert.equal(row.provider_ref, o.capture);
  let r = await adm('order-refund', { order_id: o.order_id, amount: '20.00', reason: 'Duplicate payment', notify: false });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.status, 'succeeded');
  const pr = mocks.state.paypalRefunds[0];
  assert.equal(pr.capture, o.capture); assert.deepEqual(pr.amount, { currency_code: 'AUD', value: '20.00' }); assert.match(pr.requestId, /^refund-/);
  assert.equal(mocks.state.emails.filter(m => /Your refund/.test(m.subject)).length, 0, 'staff unticked the email');
  // PayPal's notice for that same refund
  const ev = id => ({ id, event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: pr.id, status: 'COMPLETED', amount: { value: '20.00' }, links: pr.links } });
  await postPaypal(ev('WH-R1')); await postPaypal(ev('WH-R2'));
  assert.equal((await orderRow(o.order_id)).refunded_cents, 2000); assert.equal((await refundRows(o.order_id)).length, 1);
  // a refund made in PayPal itself
  await postPaypal({ id: 'WH-R3', event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'PPREF-DIRECT', status: 'COMPLETED', amount: { value: '5.50' },
    links: [{ rel: 'up', href: `https://api.paypal.test/v2/payments/captures/${o.capture}` }] } });
  assert.equal((await orderRow(o.order_id)).refunded_cents, 2550);
  assert.equal((await refundRows(o.order_id)).find(x => x.provider_refund_id === 'PPREF-DIRECT').source, 'paypal');
  // PayPal refuses (time limit): plain words, nothing recorded
  mocks.state.paypalRefundFail = { issue: 'REFUND_TIME_LIMIT_EXCEEDED', description: 'Refund time limit exceeded' };
  r = await adm('order-refund', { order_id: o.order_id, amount: '1.00', reason: 'Order cancelled' });
  assert.equal(r.status, 502); assert.match(r.data.error, /180 days/); assert.equal((await orderRow(o.order_id)).refunded_cents, 2550);
});

test('refunds (Stripe): no clear answer is never "failed"; Check refund settles it; never paid twice', async () => {
  await moneyReset();
  const o = await paidStripe(), total = (await orderRow(o.order_id)).total_cents;
  // the refund is made at Stripe but the reply is lost
  mocks.state.stripeRefundLost = 'after';
  let r = await adm('order-refund', { order_id: o.order_id, amount: '10.00', reason: 'Reprint or fault', notify: true, request_key: 'u1' });
  assert.equal(r.status, 202, JSON.stringify(r.data)); assert.equal(r.data.status, 'unconfirmed'); assert.match(r.data.message, /don't refund again/);
  assert.equal(mocks.state.stripeRefunds.length, 1);
  let rows = await refundRows(o.order_id);
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'pending'); assert.equal(rows[0].provider_refund_id, null); assert.equal((await orderRow(o.order_id)).refunded_cents, 0);
  // a second refund (a new form): the earlier one is looked up at Stripe first (it went through), and staff are
  // asked to look before refunding again
  r = await adm('order-refund', { order_id: o.order_id, amount: '10.00', reason: 'Reprint or fault', request_key: 'u2' });
  assert.equal(r.status, 409); assert.equal(r.data.refund_unconfirmed, true); assert.match(r.data.error, /reload the order/);
  assert.equal(mocks.state.stripeRefunds.length, 1);
  assert.equal((await orderRow(o.order_id)).refunded_cents, 1000); assert.equal((await refundRows(o.order_id)).length, 1);
  let info = await adm('order-money', { order_id: o.order_id });
  assert.equal(info.data.rows[0].unconfirmed, false); assert.equal(info.data.rows[0].status, 'succeeded'); assert.equal(info.data.rows[0].provider_refund_id, undefined);
  // Check refund on a settled refund changes nothing; the customer is emailed once
  r = await adm('refund-check', { refund_id: rows[0].id });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.status, 'succeeded');
  assert.equal((await orderRow(o.order_id)).refunded_cents, 1000); assert.equal(mocks.state.stripeRefunds.length, 1);
  assert.equal(mocks.state.emails.filter(m => m.subject === 'Your refund from Avanti Print & Design').length, 1);
  // the same form sent again after a lost reply: same key, so Stripe returns the first refund (no second one)
  mocks.state.stripeRefundLost = 'after';
  r = await adm('order-refund', { order_id: o.order_id, amount: '5.00', reason: 'Order cancelled', request_key: 'u3' }); assert.equal(r.status, 202);
  r = await adm('order-refund', { order_id: o.order_id, amount: '5.00', reason: 'Order cancelled', request_key: 'u3' });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.status, 'succeeded'); assert.equal(mocks.state.stripeRefunds.length, 2);
  assert.equal((await orderRow(o.order_id)).refunded_cents, 1500);
  // the request never reached Stripe: shown as not confirmed, other refunds wait, Check sends it once with the same key
  mocks.state.stripeRefundLost = 'before';
  r = await adm('order-refund', { order_id: o.order_id, amount: '2.00', reason: 'Order cancelled', request_key: 'u4' }); assert.equal(r.status, 202);
  assert.equal(mocks.state.stripeRefunds.length, 2);
  const id4 = (await refundRows(o.order_id)).find(x => x.request_key === 'u4').id;
  info = await adm('order-money', { order_id: o.order_id }); assert.equal(info.data.rows.find(x => x.id === id4).unconfirmed, true);
  r = await adm('order-refund', { order_id: o.order_id, amount: '2.00', reason: 'Order cancelled', request_key: 'u4b' });
  assert.equal(r.status, 409); assert.equal(r.data.refund_unconfirmed, true); assert.match(r.data.error, /don't refund again/);
  await assert.rejects(d.rpc('refund_reserve', { p_order: o.order_id, p_amount: 100, p_reason: 'Order cancelled', p_note: null, p_notify: false, p_admin: null, p_admin_email: null, p_key: 'db1' }), /refund_unconfirmed/);
  r = await adm('refund-check', { refund_id: id4 }); assert.equal(r.data.status, 'succeeded'); assert.equal(mocks.state.stripeRefunds.length, 3);
  assert.equal((await orderRow(o.order_id)).refunded_cents, 1700);
  // older than Stripe keeps its keys, and Stripe has no record: failed, nothing counted, refunds allowed again
  mocks.state.stripeRefundLost = 'before';
  r = await adm('order-refund', { order_id: o.order_id, amount: '3.00', reason: 'Order cancelled', request_key: 'u5' }); assert.equal(r.status, 202);
  const id5 = (await refundRows(o.order_id)).find(x => x.request_key === 'u5').id;
  await d.update('refunds', `id=eq.${id5}`, { created_at: new Date(Date.now() - 25 * 3600000).toISOString() });
  r = await adm('refund-check', { refund_id: id5 }); assert.equal(r.data.status, 'failed'); assert.match(r.data.message, /no record/);
  assert.equal(mocks.state.stripeRefunds.length, 3); assert.equal((await orderRow(o.order_id)).refunded_cents, 1700);
  r = await adm('order-refund', { order_id: o.order_id, amount: '3.00', reason: 'Order cancelled', request_key: 'u6' }); assert.equal(r.status, 200); assert.equal(r.data.refunded_cents, 2000);
  // the editor role can't check refunds; every attempt is audited, refused ones too
  assert.equal((await adm('refund-check', { refund_id: id5 }, editorToken)).status, 403);
  const au = await d.select('audit_log', `select=action,data&action=eq.order.refund&target_id=eq.${o.order_id}`);
  assert.ok(au.some(a => a.data.status === 'not made'), 'refused attempt audited'); assert.ok(au.some(a => a.data.status === 'unconfirmed'));
  assert.ok(total > 2000);
});

test('refunds (Stripe): refunds made in Stripe and old-style refunded orders; a refund that later fails', async () => {
  await moneyReset();
  // refunded in full in Stripe: the order moves to Refunded with the usual status email, as before
  const o = await paidStripe(), row = await orderRow(o.order_id), before = mocks.state.emails.length;
  mocks.state.stripeRefunds.push({ id: 're_full_1', payment_intent: row.provider_ref, amount: row.total_cents, status: 'succeeded', metadata: {} });
  await postStripe(stripeEvent(o, 'charge.refunded', { object: 'charge', payment_intent: row.provider_ref, amount: row.total_cents, amount_refunded: row.total_cents, refunded: true }));
  assert.equal((await orderRow(o.order_id)).status, 'refunded');
  assert.equal(mocks.state.emails.slice(before).filter(m => /^Refund for order/.test(m.subject)).length, 1);
  // refunded before refunds were tracked (no rows, and Stripe can't list it): blocked, not refunded twice
  const o2 = await paidStripe();
  await d.update('orders', `id=eq.${o2.order_id}`, { status: 'refunded', refunded_at: new Date().toISOString() });
  let info = await adm('order-money', { order_id: o2.order_id }); assert.match(info.data.block, /before refunds were recorded here/);
  let r = await adm('order-refund', { order_id: o2.order_id, full: true, reason: 'Order cancelled' });
  assert.equal(r.status, 409); assert.equal(r.data.refund_blocked, true);
  const pi2 = (await orderRow(o2.order_id)).provider_ref; assert.equal(mocks.state.stripeRefunds.filter(x => x.payment_intent === pi2).length, 0);
  // straight at the database too
  await assert.rejects(d.rpc('refund_reserve', { p_order: o2.order_id, p_amount: 100, p_reason: 'Order cancelled', p_note: null, p_notify: false, p_admin: null, p_admin_email: null, p_key: null }), /legacy_refund/);
  // a part refund made in Stripe before the switch: brought in when the order is opened, so the totals are right
  const o3 = await paidStripe(), r3 = await orderRow(o3.order_id);
  mocks.state.stripeRefunds.push({ id: 're_old_1', payment_intent: r3.provider_ref, amount: 1200, status: 'succeeded', metadata: {} });
  info = await adm('order-money', { order_id: o3.order_id });
  assert.equal(info.data.refunded_cents, 1200); assert.equal(info.data.block, null); assert.equal(info.data.left_cents, r3.total_cents - 1200);
  // a refund Stripe later reports as failed is no longer counted, and staff are told
  const sr = mocks.state.stripeRefunds.find(x => x.id === 're_old_1'); sr.status = 'failed';
  await postStripe(stripeEvent(o3, 'refund.updated', { object: 'refund', id: sr.id, payment_intent: r3.provider_ref }));
  assert.equal((await orderRow(o3.order_id)).refunded_cents, 0);
  assert.ok((await events(o3.order_id)).some(e => /now says the refund of .* failed/.test(e.note || '')));
});

test('refunds (PayPal): our refund id goes as custom_id; lost replies are checked with the same request id', async () => {
  await moneyReset();
  const o = await paidPaypal();
  mocks.state.paypalRefundLost = 'after';
  let r = await adm('order-refund', { order_id: o.order_id, amount: '7.00', reason: 'Reprint or fault', request_key: 'p1' });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const row = (await refundRows(o.order_id))[0], pr = mocks.state.paypalRefunds[0];
  assert.equal(pr.custom_id, row.id); assert.equal(mocks.state.paypalRefunds.length, 1);
  // PayPal's notice arrives with our id: it settles our row, no second row
  await postPaypal({ id: 'WH-P1', event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: pr.id, status: 'COMPLETED', custom_id: row.id, amount: { value: '7.00' }, links: pr.links } });
  let rows = await refundRows(o.order_id);
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'succeeded'); assert.equal((await orderRow(o.order_id)).refunded_cents, 700);
  // within the window, Check sends the same PayPal-Request-Id: PayPal gives the first answer back
  mocks.state.paypalRefundLost = 'after';
  r = await adm('order-refund', { order_id: o.order_id, amount: '3.00', reason: 'Order cancelled', request_key: 'p2' }); assert.equal(r.status, 202);
  const id2 = (await refundRows(o.order_id)).find(x => x.request_key === 'p2').id;
  r = await adm('refund-check', { refund_id: id2 }); assert.equal(r.data.status, 'succeeded');
  assert.equal(mocks.state.paypalRefunds.length, 2); assert.equal((await orderRow(o.order_id)).refunded_cents, 1000);
  // too old to check automatically: staff check PayPal, then mark it as not refunded
  mocks.state.paypalRefundLost = 'before';
  r = await adm('order-refund', { order_id: o.order_id, amount: '1.00', reason: 'Order cancelled', request_key: 'p3' }); assert.equal(r.status, 202);
  const id3 = (await refundRows(o.order_id)).find(x => x.request_key === 'p3').id;
  await d.update('refunds', `id=eq.${id3}`, { created_at: new Date(Date.now() - 7 * 3600000).toISOString() });
  r = await adm('refund-check', { refund_id: id3 }); assert.equal(r.data.manual, true); assert.equal(r.data.status, 'pending');
  r = await adm('refund-check', { refund_id: id3, not_refunded: true }); assert.equal(r.data.status, 'failed');
  assert.equal(mocks.state.paypalRefunds.length, 2); assert.equal((await orderRow(o.order_id)).refunded_cents, 1000);
  // a PayPal payment part refunded the old way (only a note was kept): PayPal says it has a refund, so it's blocked here
  const o2 = await paidPaypal();
  mocks.state.paypalCaptureStatus[o2.capture] = 'PARTIALLY_REFUNDED';
  const info = await adm('order-money', { order_id: o2.order_id }); assert.match(info.data.block, /before refunds were recorded here/);
  r = await adm('order-refund', { order_id: o2.order_id, full: true, reason: 'Order cancelled' }); assert.equal(r.status, 409); assert.equal(r.data.refund_blocked, true);
});

test('refunds: an order with no saved payment reference is sent to Stripe or PayPal; a cancelled order stays cancelled when refunded', async () => {
  await moneyReset();
  const o = await paidStripe();
  await d.update('orders', `id=eq.${o.order_id}`, { provider_ref: null });
  let info = await adm('order-money', { order_id: o.order_id }); assert.match(info.data.block, /refund it in Stripe or PayPal/);
  let r = await adm('order-refund', { order_id: o.order_id, full: true, reason: 'Order cancelled' });
  assert.equal(r.status, 409); assert.match(r.data.error, /refund it in Stripe or PayPal/); assert.equal(r.data.refund_blocked, true);
  // cancel a paid order, then refund it in full: still Cancelled, and shown as refunded
  const o2 = await paidStripe();
  assert.equal((await adm('order-transition', { order_id: o2.order_id, to: 'cancelled', notify: false })).status, 200);
  r = await adm('order-refund', { order_id: o2.order_id, full: true, reason: 'Order cancelled' });
  assert.equal(r.status, 200); assert.equal(r.data.order_status, 'cancelled'); assert.equal(r.data.left_cents, 0);
  // an unpaid checkout can't be refunded
  const o3 = await newOrder('stripe');
  r = await adm('order-refund', { order_id: o3.order_id, full: true, reason: 'Order cancelled' }); assert.equal(r.status, 409); assert.match(r.data.error, /hasn't been paid/);
});

test('invoices: generate for an older paid order (dated with its payment), the $1,000 rule', async () => {
  await moneyReset({ invoices: false });
  const o = await paidStripe();   // paid while invoices were off
  await d.update('orders', `id=eq.${o.order_id}`, { paid_at: '2026-10-02T03:00:00Z' });
  process.env.INVOICES_ENABLED = 'true';
  await adm('business-save', { legal_name: 'Example Signs Pty Ltd', abn: VALID_ABN });
  const g = await adm('invoice-generate', { order_id: o.order_id });
  assert.equal(g.status, 200); assert.equal(g.data.number, 'AV-000001');
  const row = await orderRow(o.order_id);
  assert.equal(new Date(row.invoice_issued_at).toISOString(), '2026-10-02T03:00:00.000Z');
  assert.equal(row.invoice_sent_at, null, 'generating does not email it');
  assert.equal((await adm('invoice-generate', { order_id: o.order_id })).data.number, 'AV-000001', 'same number the second time');
  // a sale of $1,000 or more: the buyer is named on the invoice (their name if no business name)
  const big = await paidStripe({ lines: [{ ...LINE_BANNER, qty: 10 }] });
  const brow = await orderRow(big.order_id); assert.ok(brow.total_cents >= 100000, `total ${brow.total_cents}`);
  const att = mocks.state.emails.filter(m => /tax invoice/i.test(m.subject)).at(-1).attachments[0];
  const { execFileSync } = await import('node:child_process'); const fs = await import('node:fs');
  const f = `/tmp/inv-big-${process.pid}.pdf`; fs.writeFileSync(f, Buffer.from(att.content, 'base64'));
  try { const t = execFileSync('pdftotext', [f, '-'], { encoding: 'utf8' }); assert.match(t, /BILL TO\s+Jo Buyer/); assert.match(t, /Tax invoice/); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.unlinkSync(f);
});

test('invoices: test payments (Stripe test keys, PayPal sandbox, test gateway, Vercel previews) never use a real number', async () => {
  await moneyReset({ live: false });
  const o = await paidStripe(); let row = await orderRow(o.order_id);
  assert.equal(row.invoice_number, 'TEST-AV-000001');
  const r = await adm('order-refund', { order_id: o.order_id, amount: '2.00', reason: 'Order cancelled' }); assert.equal(r.status, 200);
  assert.equal((await refundRows(o.order_id))[0].adjustment_number, 'TEST-AN-000001');
  // a preview deployment, even with live-style keys
  liveMode(); process.env.VERCEL_ENV = 'preview';
  const p = await paidStripe(); assert.equal((await orderRow(p.order_id)).invoice_number, 'TEST-AV-000002');
  delete process.env.VERCEL_ENV;
  // real money: the real series starts at AV-000001, untouched by the tests above
  const real = await paidStripe(); assert.equal((await orderRow(real.order_id)).invoice_number, 'AV-000001');
  const att = mocks.state.emails.filter(m => /tax invoice/i.test(m.subject)).find(m => m.attachments && m.attachments[0].filename.includes('TEST-AV-000001'));
  const { execFileSync } = await import('node:child_process'); const fs = await import('node:fs');
  const f = `/tmp/inv-test-${process.pid}.pdf`; fs.writeFileSync(f, Buffer.from(att.attachments[0].content, 'base64'));
  try { assert.match(execFileSync('pdftotext', [f, '-'], { encoding: 'utf8' }), /TEST ONLY/); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.unlinkSync(f);
  testMode(); delete process.env.REFUNDS_ENABLED; delete process.env.INVOICES_ENABLED;
});

// ---------------------------------------------------------------------------------------------------------
// Eyelets dropdown on corflute (EYELETS_ENABLED)
const EY_ROW = (label, position, extra = {}) => ({ label, position, price_rule: 'none', amount: 0, count_mode: 'fixed', fixed_count: null, spacing_mm: null, active: true, is_default: false, ...extra });
const EY_SEED = [EY_ROW('No eyelets', 0, { is_default: true }), EY_ROW('Eyelets - corners', 1), EY_ROW('Eyelets - centre-top', 2)];
const EY_PRICED = [EY_ROW('No eyelets', 0, { is_default: true }), EY_ROW('Corners', 1, { price_rule: 'per_sign', amount: 2.5, fixed_count: 4 }),
  EY_ROW('Every 500mm', 2, { price_rule: 'per_eyelet', amount: 0.5, count_mode: 'around', spacing_mm: 500 }),
  EY_ROW('Old choice', 3, { price_rule: 'per_sign', amount: 1, active: false })];
async function eyReset(on, rows = EY_SEED) {
  await reset();
  if (on) process.env.EYELETS_ENABLED = 'true'; else delete process.env.EYELETS_ENABLED;
  await d.remove('eyelet_choices', 'id=not.is.null'); await d.insert('eyelet_choices', rows);
  await d.update('products', 'slug=in.(corflute-signs,corflute-signs-custom-dimensions)', { eyelets: true });
}
const CF_STD = (Eyelets, qty = 1, extra = {}) => ({ slug: 'corflute-signs', qty, opts: { Material: 'Corflute Signs 3mm', Size: '600mm x 400mm', Printing: 'Single Side', ...(Eyelets ? { Eyelets } : {}) }, ...extra });
const CF_CUSTOM = (Eyelets, qty = 1, size = '1000 × 500 mm') => ({ slug: 'corflute-signs-custom-dimensions', qty, opts: { Material: 'Corflute Signs 5mm', Printing: 'Single Side', 'Custom size': size, ...(Eyelets ? { Eyelets } : {}) } });
const eyQuote = (lines, extra = {}) => call(checkout.POST, '/api/checkout?action=quote', { method: 'POST', body: { lines, postcode: '2164', ...extra } });
const psqlRun = sql => execFileSync('psql', ['-h', '/tmp', '-U', 'postgres', '-d', process.env.TEST_PGDATABASE || 'cms', '-qc', sql]);

test('eyelets: switched off, or the database update not run, nothing changes', async () => {
  await eyReset(false);
  let cfgR = await call(checkout.GET, '/api/checkout?action=config'); assert.equal(cfgR.data.eyelets, undefined);
  let q = await eyQuote([CF_STD(null, 2), CF_CUSTOM('Eyelets - corners')]);
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.deepEqual(q.data.lines.map(l => l.unit_cents), [768, 1600]);     // today's prices (5mm custom 1000 x 500 at $32/m2)
  // switched on, but the table and column aren't there yet
  process.env.EYELETS_ENABLED = 'true';
  psqlRun('alter table public.eyelet_choices rename to eyelet_choices_hidden; alter table public.products rename column eyelets to eyelets_hidden;');
  try {
    cfgR = await call(checkout.GET, '/api/checkout?action=config'); assert.equal(cfgR.status, 200); assert.equal(cfgR.data.eyelets, undefined);
    q = await eyQuote([CF_STD(null, 2), CF_CUSTOM('Eyelets - corners')]);
    assert.equal(q.status, 200, JSON.stringify(q.data)); assert.deepEqual(q.data.lines.map(l => l.unit_cents), [768, 1600]);
    const o = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'simulator', customer: CUSTOMER, lines: [CF_CUSTOM('Eyelets - corners')] } });
    assert.equal(o.status, 201, JSON.stringify(o.data));
    const it = (await d.select('order_items', `select=options&order_id=eq.${o.data.order_id}`))[0];
    assert.equal(it.options.Eyelets, 'Eyelets - corners');
  } finally {
    psqlRun('alter table public.eyelet_choices_hidden rename to eyelet_choices; alter table public.products rename column eyelets_hidden to eyelets;');
  }
  delete process.env.EYELETS_ENABLED;
});

test('eyelets: switched on with the existing choices, every price is exactly today\'s', async () => {
  await eyReset(true);
  const cfgR = await call(checkout.GET, '/api/checkout?action=config');
  assert.deepEqual(cfgR.data.eyelets.choices.map(c => [c.label, c.rule, c.amount_cents, c.default]),
    [['No eyelets', 'none', 0, true], ['Eyelets - corners', 'none', 0, false], ['Eyelets - centre-top', 'none', 0, false]]);
  assert.match(cfgR.data.eyelets.help, /hang it/);
  const q = await eyQuote([CF_STD('No eyelets'), CF_STD(null, 3), CF_CUSTOM('Eyelets - corners'), CF_CUSTOM('Eyelets - centre-top', 2)]);
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.deepEqual(q.data.lines.map(l => l.unit_cents), [768, 768, 1600, 1600]);
  // and every other product's price is unchanged (the full before and after list is compared separately)
  const cat = await loadCatalogue(d, ['pull-up-banner', 'foamboard', 'corflute-insertable-a-frame']);
  assert.equal(unitCents(cat.products['pull-up-banner'], 5, {}), 10800);
});

test('eyelets: a charge per sign or per eyelet, worked out on the server from the size, with GST, and sent to Stripe and PayPal', async () => {
  await eyReset(true, EY_PRICED);
  process.env.DISCOUNTS_ENABLED = 'false';
  const lines = [CF_STD('No eyelets'), CF_STD('Corners', 3), CF_CUSTOM('Every 500mm', 2)];
  const q = await eyQuote(lines);
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.deepEqual(q.data.lines.map(l => [l.unit_cents, l.line_cents]), [[768, 768], [1018, 3054], [1900, 3800]]);   // 1600 + 6 x $0.50
  assert.equal(q.data.subtotal_cents, 768 + 3054 + 3800);
  // GST: one eleventh of everything charged, the eyelets included (delivery's GST is the same with or without them)
  const { gstIn } = await import('../api/_lib/discounts.js');
  const plain = await eyQuote([CF_STD('No eyelets'), CF_STD('No eyelets', 3), CF_CUSTOM('No eyelets', 2)]);
  assert.equal(q.data.delivery_cents, plain.data.delivery_cents);
  assert.equal(q.data.gst_cents - plain.data.gst_cents, gstIn(7622) - gstIn(768 * 4 + 3200));
  assert.equal(q.data.total_cents, 7622 + q.data.delivery_cents);
  const ship = { inc_gst_cents: q.data.delivery_cents };
  // a made-up price, count or wording from the browser makes no difference
  const fake = await eyQuote([{ ...CF_CUSTOM('Every 500mm', 2), unit_price: 0.01, price: 0.01, unit_cents: 1, eyelets_count: 1, eyelets_cents: 1 }]);
  assert.deepEqual(fake.data.lines.map(l => l.unit_cents), [1900]);
  for (const bad of ['Every 500mm (1 eyelets, +$0.01 per sign)', 'Old choice', 'Every 50mm']) {
    const r = await eyQuote([CF_CUSTOM(bad)]); assert.equal(r.status, 400, bad); assert.match(r.data.error, /no longer available/);
  }
  // Stripe: the card page charges the server's total, with eyelets inside each sign's price
  const o = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'stripe', customer: CUSTOMER, lines } });
  assert.equal(o.status, 201, JSON.stringify(o.data));
  const order = await d.one('orders', `select=*&id=eq.${o.data.order_id}`);
  assert.equal(order.total_cents, 7622 + ship.inc_gst_cents);
  const sp = mocks.state.stripeSessions.at(-1).params;
  let sum = 0; for (let i = 0; sp[`line_items[${i}][quantity]`]; i++) sum += +sp[`line_items[${i}][quantity]`] * +sp[`line_items[${i}][price_data][unit_amount]`];
  assert.equal(sum, order.total_cents);
  assert.equal(sp['line_items[1][price_data][unit_amount]'], '1018');
  assert.match(sp['line_items[2][price_data][product_data][description]'], /Every 500mm \(6 eyelets, \+\$3\.00 per sign\)/);
  const items = await d.select('order_items', `select=options,unit_cents,line_cents,eyelets_label,eyelets_count,eyelets_cents&order_id=eq.${o.data.order_id}&order=position`);
  assert.deepEqual(items.map(i => [i.eyelets_label, i.eyelets_count, i.eyelets_cents]), [['No eyelets', null, 0], ['Corners', 4, 750], ['Every 500mm', 6, 600]]);
  assert.equal(items[0].options.Eyelets, 'No eyelets');   // no "$0.00" anywhere
  // PayPal: the items add up to the item total PayPal is told
  const pp = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'paypal', customer: CUSTOMER, lines } });
  assert.equal(pp.status, 201, JSON.stringify(pp.data));
  const pu = Object.values(mocks.state.paypalOrders).at(-1).body.purchase_units[0];
  const itemSum = pu.items.reduce((t, i) => t + Math.round(+i.unit_amount.value * 100) * +i.quantity, 0);
  assert.equal(itemSum, Math.round(+pu.amount.breakdown.item_total.value * 100)); assert.equal(itemSum, 7622);
});

test('eyelets: a product discount code comes off the eyelets charge too, as it does the rest of the sign', async () => {
  await eyReset(true, EY_PRICED);
  await d.remove('discount_codes', 'id=not.is.null'); process.env.DISCOUNTS_ENABLED = 'true';
  await mkCode({ code: 'EYE10', applies_to: 'products', kind: 'percent', percent: '10' });
  const q = await eyQuote([CF_CUSTOM('Every 500mm', 2)], { discount_code: 'EYE10' });
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.equal(q.data.product_discount_cents, 380);   // 10% of $38.00, eyelets included
  process.env.DISCOUNTS_ENABLED = 'false';
});

test('eyelets: orders placed before the change still show the same way in the dashboard, emails and tax invoice', async () => {
  await eyReset(false);
  const before = await call(checkout.POST, '/api/checkout?action=create', { method: 'POST', body: { provider: 'stripe', customer: CUSTOMER, lines: [CF_CUSTOM('Eyelets - corners')] } });
  assert.equal(before.status, 201, JSON.stringify(before.data));
  const bo = { ...before.data, row: await d.one('orders', `select=*&id=eq.${before.data.order_id}`) };
  assert.equal((await postStripe(stripeEvent(bo))).status, 200);
  process.env.EYELETS_ENABLED = 'true'; process.env.INVOICES_ENABLED = 'true';
  await d.remove('business_details', 'id=gte.0');
  await act(adminToken, 'business-save', { legal_name: 'Example Signs Pty Ltd', trading_name: 'Avanti Print & Design', abn: '51824753556', phone: '(02) 9729 0139', email: 'info@avantiprint.com.au' });
  const item = (await d.select('order_items', `select=*&order_id=eq.${before.data.order_id}`))[0];
  assert.equal(item.options.Eyelets, 'Eyelets - corners'); assert.equal(item.eyelets_label, null);
  // the confirmation email (sent while switched off) and the dashboard's order data
  assert.ok(mocks.state.emails.some(m => /Eyelets - corners/.test(m.html || '')));
  const st = await call(checkout.GET, `/api/checkout?action=status&id=${before.data.order_id}&t=${bo.row.public_token}`);
  assert.equal(st.data.items[0].options.Eyelets, 'Eyelets - corners');
  // a tax invoice made now still prints it
  const g = await act(adminToken, 'invoice-generate', { order_id: before.data.order_id });
  assert.equal(g.status, 200, JSON.stringify(g.data));
  const { invoicePdf } = await import('../api/_lib/invoices.js');
  const o = await loadOrderForTest(d, before.data.order_id);
  const pdf = await invoicePdf(d, o, config());
  const f = `/tmp/ey-inv-${process.pid}.pdf`; fs.writeFileSync(f, pdf);
  try { assert.match(execFileSync('pdftotext', ['-layout', f, '-'], { encoding: 'utf8' }), /Eyelets - corners/); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.unlinkSync(f);
  delete process.env.INVOICES_ENABLED; delete process.env.EYELETS_ENABLED;
  await eyReset(false);
});

test('checkout config: the checks run side by side, the edge keeps a healthy answer for a minute, a failed one never', async () => {
  await eyReset(true); process.env.DISCOUNTS_ENABLED = 'true'; process.env.INVOICES_ENABLED = 'true';
  const real = globalThis.fetch; let now = 0, most = 0;
  globalThis.fetch = async (...a) => { now++; most = Math.max(most, now); try { return await real(...a); } finally { now--; } };
  let r;
  try { r = await call(checkout.GET, '/api/checkout?action=config'); } finally { globalThis.fetch = real; }
  assert.equal(r.status, 200);
  assert.equal(r.data.eyelets.choices.length, 3);
  assert.equal(r.data.discounts, true); assert.equal(r.data.invoices, true);
  assert.ok(most >= 4, `database lookups at once: ${most}`);                       // discounts, invoices, the choices, the products column
  assert.match(r.headers.get('cache-control'), /^public, max-age=0, s-maxage=60, stale-while-revalidate=\d+$/);
  // the database can't be reached: checkout still gets its providers, nothing is switched on, and nothing is kept
  const url = process.env.SUPABASE_URL; process.env.SUPABASE_URL = 'http://127.0.0.1:9';
  try { r = await call(checkout.GET, '/api/checkout?action=config'); } finally { process.env.SUPABASE_URL = url; }
  assert.equal(r.status, 200);
  assert.equal(r.data.eyelets, undefined); assert.equal(r.data.discounts, false);
  assert.ok(r.data.providers.length > 0);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  delete process.env.EYELETS_ENABLED; delete process.env.DISCOUNTS_ENABLED; delete process.env.INVOICES_ENABLED; await eyReset(false);
});
