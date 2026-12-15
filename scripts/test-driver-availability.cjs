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
