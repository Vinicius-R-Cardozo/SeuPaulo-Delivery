import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';

// Only run against a disposable local Supabase project.
const envPath = process.argv[2];
const demoPath = process.argv[3];
assert(envPath && demoPath, 'Usage: node scripts/test-app-review.mjs <local-status.env> <demo.json>');
const workerSecret = process.env.SP_QA_WORKER_SECRET;
assert(workerSecret, 'Set the local order-live worker secret before testing');
const env = Object.fromEntries((await readFile(envPath, 'utf8')).trim().split(/\r?\n/)
  .map(line => line.match(/^([A-Z0-9_]+)="?(.*?)"?$/)).filter(Boolean).map(([, key, value]) => [key, value]));
const url = new URL(env.API_URL);
assert(url.protocol === 'http:' && url.hostname === '127.0.0.1', 'Use a disposable local Supabase URL');
const auth = { persistSession: false, autoRefreshToken: false };
const admin = createClient(url.href, env.SERVICE_ROLE_KEY, { auth });
const run = randomUUID().slice(0, 8);
const password = 'Qa!' + run + 'Buteco2026';
const revisions = {};

function value(result, description) {
  assert(!result.error, description + ' ' + (result.error?.message ?? ''));
  return result.data;
}

async function account(label, role) {
  const email = `review-${label}-${run}@example.com`;
  const { user } = value(await admin.auth.admin.createUser({
    email, password, email_confirm: true, user_metadata: { role, full_name: 'Revisão ' + label, phone: '31990000000' },
  }), 'Create ' + label);
  const db = createClient(url.href, env.ANON_KEY, { auth });
  const login = value(await db.auth.signInWithPassword({ email, password }), 'Sign in ' + label);
  value(await db.rpc('accept_legal_documents', revisions), 'Accept revised terms');
  return { id: user.id, email, db, accessToken: login.session.access_token };
}

async function driverAccount(label) {
  const driver = await account(label, 'driver');
  value(await admin.from('drivers').insert({
    id: driver.id, status: 'approved', vehicle_type: 'bicicleta', plate: '', model: 'Bicicleta de teste', color: 'Preta',
  }), 'Approve test courier');
  const vehicle = value(await admin.from('driver_vehicles').select('id').eq('driver_id', driver.id).single(), 'Approved vehicle');
  value(await admin.from('driver_payout_accounts').insert({
    driver_id: driver.id, stripe_account_id: 'acct_local_' + run + '_' + label, livemode: true,
    transfers_enabled: true, details_submitted: true,
  }), 'Simulate payout eligibility locally');
  return { ...driver, vehicleId: vehicle.id };
}

async function requestDeletion(account, candidate = password) {
  const verifier = createClient(url.href, env.ANON_KEY, { auth });
  const login = await verifier.auth.signInWithPassword({ email: account.email, password: candidate });
  if (login.error) return null;
  try {
    return value(await verifier.rpc('request_delivery_account_deletion'), 'Queue account deletion');
  } finally {
    await verifier.auth.signOut({ scope: 'local' });
  }
}

async function runDeletionWorker() {
  const response = await fetch(new URL('/functions/v1/order-live', url), {
    method: 'POST',
    headers: { 'x-order-live-secret': workerSecret, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 200, 'Order-live worker invocation');
}

for (const kind of ['terms', 'privacy']) {
  const existing = value(await admin.from('legal_documents').select('revision').eq('kind', kind)
    .order('revision', { ascending: false }).limit(1).maybeSingle(), 'Read latest local legal document');
  if (!existing) {
    const body = await readFile(new URL('../src/data/legal/' + kind + '.txt', import.meta.url), 'utf8');
    value(await admin.from('legal_documents').insert({ kind, revision: 1, body }), 'Publish local ' + kind);
  }
  revisions['p_' + kind + '_revision'] = existing?.revision ?? 1;
}

const customer = await account('cliente', 'customer');
const driver = await driverAccount('entregador');
const videoAccount = await account('video', 'customer');
const reviewer = await account('apple-cliente', 'customer');
const reviewerDriver = await driverAccount('apple-entregador');

const product = value(await customer.db.from('products').select('id,price,name')
  .eq('category_slug', 'pratos').gt('price', 0).limit(1).single(), 'Find an available lunch item');

async function createOrder(buyer) {
  const address = value(await buyer.db.from('addresses').insert({
    user_id: buyer.id, label: 'casa', street: 'Rua Milton Vieira Pinto', number: '40', neighborhood: 'Angola',
    city: 'Betim', state: 'MG', zip: '32604-148', lat: -19.9709, lng: -44.2027, is_default: true,
  }).select().single(), 'Add serviced address');
  const order = value(await buyer.db.rpc('place_order', {
    p_items: [{ id: randomUUID(), productId: product.id, quantity: 1, notes: 'Instrução particular de teste', addons: [] }],
    p_fulfillment: 'delivery', p_address_id: address.id, p_payment_method: 'card', p_idempotency_key: randomUUID(),
  }), 'Place order via app RPC');
  // Deliberately synthetic payment. No live Stripe account or payment credential is used.
  value(await admin.from('payments').insert({
    order_id: order.id, method: 'card', provider: 'demo', status: 'approved', amount: order.total,
  }), 'Seed a payment record locally');
  value(await admin.from('orders').update({ payment_status: 'approved', status: 'confirmed' }).eq('id', order.id),
    'Make a locally paid order available');
  return order;
}

const order = await createOrder(customer);
assert.equal(await requestDeletion(customer, 'wrong-password'), null);
const customerRequest = await requestDeletion(customer);
assert.match(customerRequest, /^[0-9a-f-]{36}$/);
assert.equal(await requestDeletion(customer), customerRequest, 'Duplicate requests reuse the original protocol');
const forged = await customer.db.rpc('finish_delivery_account_deletion', { p_lease: randomUUID(), p_result: 'erase' });
assert(forged.error, 'Client cannot execute the privileged worker RPC');
await runDeletionWorker();
assert(value(await admin.from('profiles').select('id').eq('id', customer.id).single(), 'Pending delivery retains its customer'));
value(await driver.db.rpc('go_online_with_vehicle', { p_vehicle_id: driver.vehicleId }), 'Go online with the approved vehicle');
const offers = value(await driver.db.rpc('available_delivery_offers'), 'Load local courier offers');
assert(offers.some(offer => offer.id === order.id));
for (const status of ['accepted', 'at_restaurant', 'on_the_way', 'arrived']) {
  value(await driver.db.rpc('advance_order', { p_order_id: order.id, p_status: status, p_note: null }), 'Advance to ' + status);
  if (status === 'on_the_way') {
    const ticket = value(await driver.db.rpc('delivery_tracking_ticket', { p_order_id: order.id }), 'Issue tracking ticket');
    assert.equal(value(await driver.db.rpc('report_delivery_location', {
      p_order_id: order.id, p_ticket: ticket, p_lat: -19.965, p_lng: -44.201, p_at: new Date().toISOString(),
    }), 'Publish courier location'), true);
    const position = value(await customer.db.from('orders').select('driver_lat').eq('id', order.id).single(), 'View tracking as customer');
    assert.equal(position.driver_lat, -19.965);
  }
}
const { code } = value(await customer.db.from('order_delivery_codes').select('code').eq('order_id', order.id).single(), 'Read customer code');
const wrong = code === '0000' ? '1111' : '0000';
assert.equal(value(await driver.db.rpc('confirm_delivery', { p_order_id: order.id, p_code: wrong }), 'Reject wrong code').ok, false);
assert.equal(value(await driver.db.rpc('confirm_delivery', { p_order_id: order.id, p_code: code }), 'Confirm correct code').ok, true);
console.log('PASS checkout, offer, tracking, invalid and valid handoff code');

const file = driver.id + '/reenvios/qa.txt';
value(await admin.storage.from('driver-docs').upload(file, 'synthetic QA document', { contentType: 'text/plain' }), 'Store test document');
assert.match(await requestDeletion(driver), /^[0-9a-f-]{36}$/);
await runDeletionWorker();
await runDeletionWorker();
assert(value(await admin.from('profiles').select('id').eq('id', driver.id).single(), 'Pending payout retains the courier profile until settlement'));
value(await admin.from('driver_transfers').update({ status: 'sent' }).eq('order_id', order.id), 'Settle synthetic payout');
for (let attempt = 0; attempt < 6; attempt++) await runDeletionWorker();
for (const disposable of [customer, driver]) {
  const login = await disposable.db.auth.signInWithPassword({ email: disposable.email, password });
  assert(login.error, 'Deleted account cannot sign in');
  assert.equal(value(await admin.from('profiles').select('id').eq('id', disposable.id).maybeSingle(), 'Check removed profile'), null);
}
assert((await admin.storage.from('driver-docs').download(file)).error, 'Driver document removed');
const history = value(await admin.from('orders').select('*').eq('id', order.id).single(), 'Read retained order');
assert.equal(history.status, 'delivered');
for (const field of ['customer_id', 'customer_phone', 'address', 'driver_id', 'driver_lat', 'driver_lng']) assert.equal(history[field], null);
assert(history.items.every(item => !Object.hasOwn(item, 'notes')));
assert.equal(value(await admin.from('payments').select('status').eq('order_id', order.id).single(), 'Read retained payment').status, 'approved');
assert.deepEqual(value(await admin.from('driver_transfers').select('status,driver_id').eq('order_id', order.id).single(), 'Read retained payout'),
  { status: 'sent', driver_id: null });
console.log('PASS deletion of both roles, removal of storage, denied logins, retained financial records');

const demoOrder = await createOrder(reviewer);
const demoCode = value(await reviewer.db.from('order_delivery_codes').select('code').eq('order_id', demoOrder.id).single(), 'Demo code').code;
await writeFile(demoPath, JSON.stringify({
  environment: 'local-only',
  customer: { email: reviewer.email, password },
  driver: { email: reviewerDriver.email, password },
  deletionVideo: { email: videoAccount.email, password },
  order: { id: demoOrder.id, code: demoOrder.code, handoff: demoCode, item: product.name },
}, null, 2), { mode: 0o600 });
console.log('PASS independent local demo customer, approved courier, paid offer and disposable account prepared');
