const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const orderId = '17097fb6-f821-4d1e-9f97-325fb4691424';
const route = '/app/pedido/' + orderId;
const settle = () => new Promise(resolve => setImmediate(resolve));

function load(file, mocks, globals = {}, suffix = '') {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const context = { exports: {}, console, ...globals, require(name) {
    if (!(name in mocks)) throw new Error('Unexpected dependency: ' + name);
    return mocks[name];
  } };
  vm.runInNewContext(output + suffix, context, { filename: file });
  return context;
}

function pushHarness() {
  let session = { user: { id: 'customer' } };
  let pending = { platform: 'ios-sandbox', route, routeId: 'tap-1' };
  const opened = [], acknowledgements = [], events = new Map();
  const native = {
    state: async () => ({ ...pending }),
    handledRoute: async ({ id }) => {
      acknowledgements.push(id);
      if (pending.routeId === id) pending = { platform: 'ios-sandbox' };
    },
    enable: async () => {}, clear: async () => {},
    addListener: async (_, callback) => {
      events.set('push', callback);
      return { remove() {} };
    },
  };
  const context = load('src/services/appPush.ts', {
    '@capacitor/core': { Capacitor: { isNativePlatform: () => true }, registerPlugin: () => native },
    './supabase/client': { getSupabase: () => ({
      auth: { getSession: async () => ({ data: { session } }) },
      rpc: async () => ({ error: null }),
    }) },
    '@/utils/id': { uuid: () => 'installation' },
  }, {
    document: { hidden: false, addEventListener: (key, cb) => events.set(key, cb), removeEventListener() {} },
    window: { setInterval: () => 1, clearInterval() {} },
    localStorage: { getItem: () => 'installation', setItem() {} },
  });
  return { native, opened, acknowledgements, events, follow: () => context.exports.followAppPush('customer', p => opened.push(p)),
    session: value => { session = value; }, pending: value => { pending = value; } };
}

test('a cold notification opens the order once and acknowledges the tap', async () => {
  const h = pushHarness(); h.follow(); await settle();
  assert.deepEqual(h.opened, [route]);
  assert.deepEqual(h.acknowledgements, ['tap-1']);
  await h.events.get('visibilitychange')();
  assert.deepEqual(h.opened, [route]);
});

test('StrictMode cleanup cannot consume a tap belonging to the next subscriber', async () => {
  const h = pushHarness(); let release;
  const state = h.native.state;
  h.native.state = () => { h.native.state = state; return new Promise(resolve => { release = resolve; }); };
  const stop = h.follow(); stop(); h.follow();
  release({ platform: 'ios-sandbox', route, routeId: 'tap-1' });
  await settle();
  assert.deepEqual(h.opened, [route]);
  assert.deepEqual(h.acknowledgements, ['tap-1']);
});

test('an unauthenticated or mismatched session preserves the pending tap', async () => {
  const h = pushHarness(); h.session(null); h.follow(); await settle();
  assert.deepEqual(h.acknowledgements, []);
  h.session({ user: { id: 'another-account' } }); await h.events.get('push')();
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.acknowledgements, []);
  h.session({ user: { id: 'customer' } }); await h.events.get('push')();
  assert.deepEqual(h.opened, [route]);
});

test('notification routes cannot navigate outside the allowed app destinations', async () => {
  const h = pushHarness(); h.pending({ platform: 'ios-sandbox', route: 'https://example.invalid', routeId: 'bad' });
  h.follow(); await settle();
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.acknowledgements, ['bad']);
});

test('ETA snapshots use immediate APNs delivery and preserve ActivityKit content', async () => {
  const requests = [];
  class SignJWT {
    setProtectedHeader() { return this; } setIssuedAt() { return this; } setIssuer() { return this; }
    async sign() { return 'test-only-placeholder'; }
  }
  const context = load('supabase/functions/order-live/index.ts', {
    'npm:@supabase/supabase-js@2.116.0': { createClient() {} },
    'npm:jose@5.10.0': { importPKCS8: async () => ({}), SignJWT },
    './transactionEmail.ts': {},
    './accountDeletion.ts': {},
  }, {
    Deno: { env: { get: () => 'test-only-placeholder' }, serve() {} },
    AbortSignal, Date, URLSearchParams,
    fetch: async (url, options) => { requests.push({ url, ...options }); return { ok: true, status: 200 }; },
  }, '\nglobalThis.sendLive = send;');
  for (const eta of [11, 4]) {
    const state = { orderId, title: 'Saiu para entrega', step: 5, progress: 5, total: 7, eta, terminal: false };
    assert.equal(await context.sendLive({ platform: 'ios-sandbox', token: 'test-device-placeholder', state, revision: eta }), 'sent');
    const request = requests.at(-1), aps = JSON.parse(request.body).aps;
    assert.equal(request.headers['apns-priority'], '10');
    assert.equal(request.headers['apns-push-type'], 'liveactivity');
    assert.equal(new URL(request.url).hostname, 'api.sandbox.push.apple.com');
    assert.equal(aps['content-state'].eta, eta);
    assert.equal(aps.event, 'update');
    assert.ok(Math.abs(aps.timestamp - Date.now() / 1000) < 2);
  }
  await context.sendLive({ platform: 'ios-sandbox', token: 'test-device-placeholder', state: { orderId, terminal: true }, revision: 20 });
  const ended = JSON.parse(requests.at(-1).body).aps;
  assert.equal(ended.event, 'end');
  assert.ok(ended['dismissal-date'] < ended.timestamp);
});

test('cancelled and delivered activities dismiss immediately despite device clock skew', async () => {
  const requests = [];
  class SignJWT {
    setProtectedHeader() { return this; } setIssuedAt() { return this; } setIssuer() { return this; }
    async sign() { return 'test-only-placeholder'; }
  }
  const context = load('supabase/functions/order-live/index.ts', {
    'npm:@supabase/supabase-js@2.116.0': { createClient() {} },
    'npm:jose@5.10.0': { importPKCS8: async () => ({}), SignJWT },
    './transactionEmail.ts': {},
    './accountDeletion.ts': {},
  }, {
    Deno: { env: { get: () => 'test-only-placeholder' }, serve() {} },
    AbortSignal, Date, URLSearchParams,
    fetch: async (url, options) => { requests.push({ url, ...options }); return { ok: true, status: 200 }; },
  }, '\nglobalThis.sendLive = send;');
  for (const [title, progress] of [['A loja cancelou seu pedido', 0], ['Pedido entregue', 7]]) {
    const state = { orderId, title, step: progress, progress, total: 7, eta: null, terminal: true };
    assert.equal(await context.sendLive({ platform: 'ios-sandbox', token: 'test-device-placeholder', state, revision: 100 }), 'sent');
    const aps = JSON.parse(requests.at(-1).body).aps;
    // A device five minutes behind must remove the card now, not schedule it.
    const deviceNow = aps.timestamp - 5 * 60;
    assert.ok(Number.isInteger(aps['dismissal-date']) && aps['dismissal-date'] > 0);
    assert.ok(aps['dismissal-date'] < deviceNow);
    assert.equal(aps.event, 'end');
    assert.equal(aps['content-state'].title, title);
    assert.equal(aps['content-state'].progress, progress);
    assert.equal(aps['content-state'].total, 7);
    assert.equal(aps['content-state'].eta, null);
    assert.equal(aps['content-state'].revision, 100);
  }
});

test('historical orders are not recreated; opening an order starts its current server state', async () => {
  const displays = [];
  const state = { orderId, title: 'Saiu para entrega', step: 5, progress: 5, total: 7, eta: 4, terminal: false, revision: 1 };
  const native = { known: async () => ({ ids: [] }), display: async value => { displays.push(value); return {}; } };
  const db = {
    auth: { getSession: async () => ({ data: { session: { user: { id: 'customer' }, access_token: 'test-bearer-placeholder' } } }) },
    rpc: async () => ({ data: [state], error: null }),
    channel: () => ({ on() { return this; }, subscribe() { return this; } }), removeChannel() {},
  };
  const context = load('src/services/orderLive.ts', {
    '@capacitor/core': { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' }, registerPlugin: () => native },
    './supabase/client': { getSupabase: () => db, publicKey: 'test-public-placeholder', supabaseUrl: 'https://example.invalid' },
  }, {
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    window: { setInterval: () => 1, clearInterval() {} },
    localStorage: { getItem: () => 'installation', setItem() {} },
  });
  context.exports.followCustomerOrders('customer', () => {}); await settle();
  assert.equal(displays.length, 0);
  await context.exports.startCustomerLive({ id: orderId, customerId: 'customer', status: 'on_the_way' });
  assert.equal(displays.length, 1);
  assert.equal(displays[0].title, 'Saiu para entrega');
  assert.equal(displays[0].eta, 4);
  await context.exports.startCustomerLive({ id: orderId, customerId: 'customer', status: 'delivered' });
  assert.equal(displays.length, 1);
});
