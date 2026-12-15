const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Exercise the actual worker logic with no Stripe or database connection.
const source = fs.readFileSync(path.join(__dirname, '../supabase/functions/payments/index.ts'), 'utf8');
const functions = ['refreshDriverAccount', 'syncOnlineAccounts', 'processJobs'].map(name => {
  const start = source.indexOf('async function ' + name + '(');
  assert.ok(start >= 0);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}).join('\n');
const code = ts.transpile(functions, { target: ts.ScriptTarget.ES2022 });

function worker(live, fail = false) {
  const calls = [];
  const db = {
    async rpc(name, args) {
      calls.push({ name, args });
      if (name === 'payments_claim_jobs') return { data: { refunds: [], transfers: [] } };
      if (name === 'online_payouts_to_refresh') {
        if (fail) throw Error('unavailable');
        return { data: ['error', 'active', 'inactive'].map(id => ({ driver_id: id, stripe_account_id: 'acct_' + id })) };
      }
      return {};
    },
  };
  const processJobs = vm.runInNewContext(code + '\nprocessJobs', {
    json: value => value, stripeLivemode: () => live,
    async stripe(method, url) {
      if (method !== 'GET' || url.endsWith('_error')) throw Error('unavailable');
      return { capabilities: { transfers: url.endsWith('_active') ? 'active' : 'inactive' } };
    },
  });
  return { calls, run: () => processJobs(db) };
}

test('rechecks live accounts independently, including revocations', async () => {
  const { calls, run } = worker(true);
  await run();
  const updates = calls.filter(call => call.name === 'payments_set_driver_account');
  assert.deepEqual(updates.map(({ args }) => [args.p_driver_id, args.p_livemode, args.p_transfers_enabled]),
    [['active', true, true], ['inactive', true, false]]);
});

test('test worker never refreshes live accounts', async () => {
  const { calls, run } = worker(false);
  await run();
  assert.deepEqual(calls.map(call => call.name), ['payments_claim_jobs']);
});

test('unavailable recheck does not fail payment jobs', async () => {
  const { run } = worker(true, true);
  const result = await run();
  assert.equal(result.transfers, 0);
  assert.equal(result.refunds, 0);
});

// The app displays the returned message verbatim, including for HTTP 500 responses.
const failureStart = source.indexOf('function paymentFailure(');
const failure = vm.runInNewContext(ts.transpile(
  source.slice(failureStart, source.indexOf('\n}', failureStart) + 2),
  { target: ts.ScriptTarget.ES2022 },
) + '\npaymentFailure');

test('platform activation failure points the driver to the restaurant', () => {
  const error = new Error('Your account must be activated in order to create accounts. You can activate your accounts at https://dashboard.stripe.com/account/onboarding.');
  const message = failure('driver-onboarding', error);
  assert.match(message, /liberação do Seu Paulo na Stripe/);
  assert.doesNotMatch(message, /pagamento|https|Tente de novo/);
});

test('driver errors stay separate from checkout and hide internal details', () => {
  for (const action of ['driver-onboarding', 'driver-dashboard', 'driver-status']) {
    const message = failure(action, new Error('internal failure'));
    assert.match(message, /recebimento/);
    assert.doesNotMatch(message, /internal failure|pagamento/);
  }
  assert.equal(failure('start', new Error('unexpected')), 'Não foi possível concluir o pagamento. Tente de novo.');
  assert.equal(failure('sync', new Error('Configuração ausente ou inválida')), 'Pagamentos indisponíveis no momento.');
});
