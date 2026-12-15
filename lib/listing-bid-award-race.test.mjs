import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { calculateTransactionFee } from './fee-engine.mjs';

// Secret-free real-handler synthetic tests. No real PostgreSQL, auth or email.
const file = fileURLToPath(new URL('../app/api/listings/[id]/bids/route.ts', import.meta.url));
const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const req = (amount = 110) => ({ json: async () => ({ amount }) });
const context = { params: Promise.resolve({ id: 'listing-1' }) };
const listing = () => ({
  id: 'listing-1', title: 'Synthetic capacity', companyId: 'owner-company',
  status: 'ACTIVE', awardedBidId: null, biddingClosesAt: null,
  startingBid: 100, minimumBidIncrement: 5,
});
const user = { id: 'user-1', companies: [{
  companyId: 'bidder-company', role: 'STAFF',
  company: { name: 'Synthetic provider', verified: false },
}] };

function harness({
  signedIn = true, actor = user, rows = [{ id: 'listing-1' }],
  row = listing(), highest = null, conflicts = 0, fatal = null,
} = {}) {
  const trace = [], writes = [];
  const tx = {
    $queryRaw: async (strings, ...values) => {
      trace.push('lock');
      assert.match(strings.join('?'), /SELECT "id" FROM "Listing" WHERE "id" = \? FOR UPDATE/);
      assert.deepEqual(values, ['listing-1']);
      return rows;
    },
    listing: { findUnique: async ({ where }) => {
      trace.push('read');
      assert.deepEqual(where, { id: 'listing-1' });
      return row;
    } },
    bid: {
      findFirst: async ({ where }) => {
        trace.push('highest');
        assert.deepEqual(where, { listingId: 'listing-1' });
        return highest;
      },
      create: async ({ data }) => {
        trace.push('insert');
        assert.equal(data.listingId, 'listing-1');
        assert.equal(data.bidderCompanyId, 'bidder-company');
        assert.equal(data.placedByUserId, 'user-1');
        writes.push(data);
        return { id: 'bid-1', ...data, createdAt: new Date('2026-11-20T00:00:00Z') };
      },
    },
    notification: { create: async ({ data }) => {
      trace.push('notify');
      assert.equal(data.metadata.listingId, 'listing-1');
      return data;
    } },
  };
  const prisma = {
    user: { findUnique: async () => { trace.push('user'); return actor; } },
    $transaction: async (fn, options) => {
      trace.push('transaction');
      assert.equal(options.isolationLevel, 'Serializable');
      if (fatal) throw fatal;
      if (conflicts > 0) {
        conflicts--;
        throw Object.assign(new Error('Synthetic conflict'), { code: 'P2034' });
      }
      return fn(tx);
    },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', compiled)((name) => {
    if (name === '@clerk/nextjs/server') return { auth: async () => ({ userId: signedIn ? 'test-clerk-user' : null }) };
    if (name === 'next/server') return { NextResponse: { json: (body, options = {}) => ({ status: options.status ?? 200, body }) } };
    if (name === '@/lib/prisma') return { prisma };
    throw new Error('Unexpected import ' + name);
  }, mod, mod.exports);
  return { POST: mod.exports.POST, trace, writes };
}
test('unsigned denies before DB', async () => {
  const h = harness({ signedIn: false });
  assert.equal((await h.POST(req(), context)).status, 401);
  assert.deepEqual(h.trace, []);
});
test('unknown user denies before transaction', async () => {
  const h = harness({ actor: null });
  assert.equal((await h.POST(req(), context)).status, 409);
  assert.deepEqual(h.trace, ['user']);
});
test('company-less user denies before transaction', async () => {
  const h = harness({ actor: { id: 'user-1', companies: [] } });
  assert.equal((await h.POST(req(), context)).status, 409);
  assert.deepEqual(h.trace, ['user']);
});
test('invalid JSON and decimal precision do not touch DB', async () => {
  const h = harness();
  assert.equal((await h.POST({ json: async () => { throw Error('bad'); } }, context)).status, 400);
  assert.equal((await h.POST(req(109.999), context)).status, 400);
  assert.deepEqual(h.trace, []);
});
test('parent row missing at lock stops before read or insert', async () => {
  const h = harness({ rows: [] });
  assert.equal((await h.POST(req(), context)).status, 404);
  assert.deepEqual(h.trace, ['user', 'transaction', 'lock']);
});
test('deleted parent under lock is rejected', async () => {
  const h = harness({ row: null });
  assert.equal((await h.POST(req(), context)).status, 404);
  assert.deepEqual(h.trace, ['user', 'transaction', 'lock', 'read']);
});
for (const [name, diff] of [
  ['already awarded', { status: 'AWARDED', awardedBidId: 'winner' }],
  ['award marker', { awardedBidId: 'winner' }],
  ['inactive', { status: 'CANCELLED' }],
  ['expired', { biddingClosesAt: new Date(0) }],
  ['self-bid', { companyId: 'bidder-company' }],
]) {
  test(name + ' denies before bid insert or notification', async () => {
    const h = harness({ row: { ...listing(), ...diff } });
    assert.equal((await h.POST(req(), context)).status, name === 'self-bid' ? 400 : 409);
    assert.deepEqual(h.trace, ['user', 'transaction', 'lock', 'read']);
    assert.equal(h.writes.length, 0);
  });
}
test('re-read latest highest bid under lock before amount check', async () => {
  const h = harness({ highest: { amount: 120, bidderCompanyId: 'other' } });
  assert.equal((await h.POST(req(120), context)).status, 400);
  assert.deepEqual(h.trace, ['user', 'transaction', 'lock', 'read', 'highest']);
});
test('bid writes once, only after locking and rechecking', async () => {
  const h = harness();
  const result = await h.POST(req(), context);
  assert.equal(result.status, 201);
  assert.equal(result.body.bid.id, 'bid-1');
  assert.equal(result.body.minimumNextBid, 115);
  assert.deepEqual(h.trace, ['user', 'transaction', 'lock', 'read', 'highest', 'insert', 'notify']);
  assert.equal(h.writes.length, 1);
});
test('P2034 retries and then re-locks current parent before write', async () => {
  const h = harness({ conflicts: 2 });
  assert.equal((await h.POST(req(), context)).status, 201);
  assert.equal(h.trace.filter(x => x === 'transaction').length, 3);
  assert.equal(h.trace.filter(x => x === 'lock').length, 1);
  assert.equal(h.writes.length, 1);
});
test('three P2034 conflicts return 409, not an unhandled 500', async () => {
  const h = harness({ conflicts: 4 });
  const res = await h.POST(req(), context);
  assert.equal(res.status, 409);
  assert.match(res.body.error, /Refresh and try again/);
  assert.equal(h.trace.filter(x => x === 'transaction').length, 3);
  assert.equal(h.writes.length, 0);
});
test('unexpected transaction failure is not hidden', async () => {
  const error = Error('Unexpected synthetic database failure');
  const h = harness({ fatal: error });
  await assert.rejects(h.POST(req(), context), ex => ex === error);
  assert.equal(h.writes.length, 0);
});

test('malformed JSON shapes and coerced non-number inputs reject without database access', async () => {
  for (const body of [null, [], {}, { amount: true }, { amount: [110] }, { amount: {} }]) {
    const h = harness();
    assert.equal((await h.POST({ json: async () => body }, context)).status, 400);
    assert.deepEqual(h.trace, []);
  }
});
for (const amount of [10_000_000_000, '10000000000.00', 9_999_999_999.999]) {
  test('unrepresentable bid rejects before DB: ' + amount, async () => {
    const h = harness();
    assert.equal((await h.POST(req(amount), context)).status, 400);
    assert.deepEqual(h.trace, []);
  });
}
test('maximum representable bid is accepted unchanged', async () => {
  const h = harness();
  const res = await h.POST(req(9_999_999_999.99), context);
  assert.equal(res.status, 201);
  assert.equal(h.writes[0].amount, 9_999_999_999.99);
});
test('numeric string remains accepted', async () => {
  const h = harness();
  assert.equal((await h.POST(req('110.25'), context)).status, 201);
  assert.equal(h.writes[0].amount, 110.25);
});
test('exact minimum in cents is accepted after lock despite floating point addition', async () => {
  const h = harness({ row: { ...listing(), startingBid: 0.1, minimumBidIncrement: 0.2 } });
  const res = await h.POST(req(0.3), context);
  assert.equal(res.status, 201);
  assert.equal(h.writes[0].amount, 0.3);
  assert.equal(res.body.minimumNextBid, 0.5);
});
test('one cent below exact minimum remains rejected', async () => {
  const h = harness({ row: { ...listing(), startingBid: 0.1, minimumBidIncrement: 0.2 } });
  assert.equal((await h.POST(req(0.29), context)).status, 400);
  assert.equal(h.writes.length, 0);
});
test('next minimum response is expressed in exact cents after a valid bid', async () => {
  const h = harness({ row: { ...listing(), startingBid: 0, minimumBidIncrement: 0.2 } });
  const res = await h.POST(req(0.4), context);
  assert.equal(res.status, 201);
  assert.equal(res.body.minimumNextBid, 0.6);
});
test('latest highest bid uses exact cents, not stale starting amount', async () => {
  const h = harness({ row: { ...listing(), minimumBidIncrement: 0.2 }, highest: { amount: 0.1, bidderCompanyId: 'other' } });
  const res = await h.POST(req(0.3), context);
  assert.equal(res.status, 201);
  assert.equal(h.writes[0].amount, 0.3);
});

for (const amount of ['0x6e', '0b1101110', '0o156', '1.1e2', '+110', '110.000000000000001', '9999999999.9900000001', '110.000', '110.', '.5', '']) {
  test('reject original non-currency string before DB: ' + JSON.stringify(amount), async () => {
    const h = harness();
    assert.equal((await h.POST(req(amount), context)).status, 400);
    assert.deepEqual(h.trace, []);
    assert.equal(h.writes.length, 0);
  });
}
for (const [amount, expected] of [[' 110.25 ', 110.25], ['000110.20', 110.2], ['9999999999.99', 9999999999.99]]) {
  test('preserve ordinary decimal string: ' + JSON.stringify(amount), async () => {
    const h = harness();
    assert.equal((await h.POST(req(amount), context)).status, 201);
    assert.equal(h.writes[0].amount, expected);
  });
}

const awardCompiled = ts.transpileModule(readFileSync(new URL('../app/api/listings/[id]/award/route.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function awardHarness({ rows = [{ id: 'listing-1' }], row = { ...listing(), biddingClosesAt: new Date(0) }, role = 'OWNER', claim = 1, feeError = null, conflict = false, bidListingId = 'listing-1' } = {}) {
  const trace = [];
  const tx = {
    $queryRaw: async (strings, ...values) => {
      trace.push('lock');
      assert.match(strings.join('?'), /SELECT "id" FROM "Listing" WHERE "id" = \? FOR UPDATE/);
      assert.deepEqual(values, ['listing-1']);
      return rows;
    },
    listing: {
      findUnique: async () => { trace.push('read'); return row; },
      updateMany: async ({ where }) => {
        trace.push('claim');
        assert.deepEqual(where, { id: 'listing-1', companyId: 'owner-company', status: 'ACTIVE', awardedBidId: null });
        return { count: claim };
      },
    },
    bid: {
      findUnique: async () => { trace.push('bid'); return { id: 'bid-1', listingId: bidListingId, bidderCompanyId: 'bidder-company', amount: 110, bidderCompany: { name: 'Synthetic provider' } }; },
      findMany: async () => { trace.push('bidders'); return [{ bidderCompanyId: 'bidder-company' }]; },
    },
    job: { create: async () => { trace.push('job'); return { id: 'job-1' }; } },
    notification: { create: async () => { trace.push('notify'); } },
  };
  const prisma = {
    user: { findUnique: async () => { trace.push('user'); return { id: 'owner', companies: [{ companyId: 'owner-company', role }] }; } },
    $transaction: async (fn, options) => {
      trace.push('transaction');
      assert.equal(options.isolationLevel, 'Serializable');
      if (conflict) throw Object.assign(new Error('synthetic conflict'), { code: 'P2034' });
      return fn(tx);
    },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', awardCompiled)((name) => {
    if (name === '@clerk/nextjs/server') return { auth: async () => ({ userId: 'synthetic-owner' }) };
    if (name === 'next/server') return { NextResponse: { json: (body, options = {}) => ({ status: options.status ?? 200, body }) } };
    if (name === '@/lib/prisma') return { prisma };
    if (name === '@/lib/fee-snapshots') return { createJobFeeSnapshotIfApplicable: async ({ tx: feeTx }) => { assert.equal(feeTx, tx); trace.push('fee'); if (feeError) throw feeError; } };
    throw Error('Unexpected import ' + name);
  }, mod, mod.exports);
  return { trace, run: (body = { bidId: 'bid-1' }) => mod.exports.POST({ json: async () => body }, context) };
}
test('marketplace award takes bid parent lock before state and company-scoped claim', async () => {
  const h = awardHarness();
  assert.equal((await h.run()).status, 200);
  assert.deepEqual(h.trace, ['user','transaction','lock','read','bid','bidders','claim','job','fee','notify']);
});
test('marketplace award missing parent stops before reading bids', async () => {
  const h = awardHarness({ rows: [] });
  assert.equal((await h.run()).status, 404);
  assert.deepEqual(h.trace, ['user','transaction','lock']);
});
test('marketplace award rejects foreign company after lock', async () => {
  const h = awardHarness({ row: { ...listing(), companyId: 'other' } });
  assert.equal((await h.run()).status, 403);
  assert.deepEqual(h.trace, ['user','transaction','lock','read']);
});
test('marketplace award rejects unauthorized role before transaction', async () => {
  const h = awardHarness({ role: 'STAFF' });
  assert.equal((await h.run()).status, 403);
  assert.deepEqual(h.trace, ['user']);
});
test('marketplace award rejects awarded state and open bidding window after lock', async () => {
  for (const row of [{ ...listing(), awardedBidId: 'other' }, { ...listing(), biddingClosesAt: new Date(Date.now() + 60000) }]) {
    const h = awardHarness({ row });
    assert.equal((await h.run()).status, 409);
    assert.deepEqual(h.trace, ['user','transaction','lock','read']);
  }
});
test('marketplace award rejects bid from another listing', async () => {
  const h = awardHarness({ bidListingId: 'other' });
  assert.equal((await h.run()).status, 400);
  assert.deepEqual(h.trace, ['user','transaction','lock','read','bid']);
});
test('marketplace award lost claim has no job fee or notification', async () => {
  const h = awardHarness({ claim: 0 });
  assert.equal((await h.run()).status, 409);
  assert.deepEqual(h.trace, ['user','transaction','lock','read','bid','bidders','claim']);
});
test('marketplace award fee failure escapes transaction before notification', async () => {
  const feeError = Error('synthetic fee failure');
  const h = awardHarness({ feeError });
  await assert.rejects(h.run(), e => e === feeError);
  assert.deepEqual(h.trace, ['user','transaction','lock','read','bid','bidders','claim','job','fee']);
});
test('marketplace award conflict returns 409', async () => {
  const h = awardHarness({ conflict: true });
  assert.equal((await h.run()).status, 409);
  assert.deepEqual(h.trace, ['user','transaction']);
});
test('marketplace award rejects null and malformed JSON shapes without DB access', async () => {
  const h = awardHarness();
  for (const body of [null, [], 123, 'bid-1', {}, { bidId: 123 }]) assert.equal((await h.run(body)).status, 400);
  assert.deepEqual(h.trace, []);
});


const realFeeModule = { exports: {} };
new Function('require', 'module', 'exports', ts.transpileModule(
  readFileSync(new URL('./fee-snapshots.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText)((name) => {
  assert.equal(name, '@/lib/fee-engine.mjs');
  return { calculateTransactionFee };
}, realFeeModule, realFeeModule.exports);

const feeRule = (overrides = {}) => ({
  id: 'rule', code: 'SYNTHETIC', version: 1, transactionType: 'MARKETPLACE_JOB',
  active: true, effectiveFrom: null, effectiveTo: null, payerType: 'PROVIDER',
  percentageBps: 300, gstBps: 1000, minimumFee: null, maximumFee: null, ...overrides,
});
// Mock the transaction's commit/rollback contract; no real DB or credential access.
function awardJournal(rules, { existing = null, notificationFailure = false } = {}) {
  const initial = { listing: { ...listing(), biddingClosesAt: new Date(0) }, jobs: [], events: [], fees: existing ? [existing] : [], notifications: [] };
  let committed = initial;
  const trace = [];
  const prisma = {
    user: { findUnique: async () => ({ id: 'owner', companies: [{ companyId: 'owner-company', role: 'OWNER' }] }) },
    $transaction: async (callback, options) => {
      assert.equal(options.isolationLevel, 'Serializable');
      const stage = { listing: { ...initial.listing }, jobs: [], events: [], fees: [...initial.fees], notifications: [] };
      const tx = {
        $queryRaw: async () => [{ id: 'listing-1' }],
        listing: {
          findUnique: async () => stage.listing,
          updateMany: async ({ data }) => { trace.push('claim'); Object.assign(stage.listing, data); return { count: 1 }; },
        },
        bid: {
          findUnique: async () => ({ id: 'bid-1', listingId: 'listing-1', bidderCompanyId: 'bidder-company', amount: '110.00', bidderCompany: { name: 'Synthetic bidder' } }),
          findMany: async () => [{ bidderCompanyId: 'bidder-company' }, { bidderCompanyId: 'loser-company' }],
        },
        job: { create: async ({ data }) => {
          trace.push('job', 'event'); stage.jobs.push({ id: 'job-1', ...data }); stage.events.push(data.events.create); return stage.jobs[0];
        } },
        feeRule: { findMany: async ({ where, take }) => {
          trace.push('rule'); assert.equal(where.transactionType, 'MARKETPLACE_JOB'); assert.equal(where.active, true); assert.equal(take, 2);
          const at = where.AND[0].OR[1].effectiveFrom.lte;
          assert.deepEqual(where.AND, [
            { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
            { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
          ]);
          return rules.filter(rule => rule.active && rule.transactionType === where.transactionType &&
            (rule.effectiveFrom === null || rule.effectiveFrom <= at) &&
            (rule.effectiveTo === null || rule.effectiveTo > at)).slice(0, take);
        } },
        transactionFee: {
          createMany: async ({ data, skipDuplicates }) => {
            trace.push('fee'); assert.equal(skipDuplicates, true);
            if (stage.fees.some(fee => fee.idempotencyKey === data.idempotencyKey)) return { count: 0 };
            stage.fees.push(data); return { count: 1 };
          },
          findUniqueOrThrow: async ({ where }) => {
            const fee = stage.fees.find(fee => fee.idempotencyKey === where.idempotencyKey); assert.ok(fee); return fee;
          },
        },
        notification: { create: async ({ data }) => {
          trace.push('notify'); stage.notifications.push(data);
          if (notificationFailure) throw new Error('Synthetic notification failure');
        } },
      };
      const result = await callback(tx);
      committed = stage;
      return result;
    },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', awardCompiled)((name) => {
    if (name === '@clerk/nextjs/server') return { auth: async () => ({ userId: 'synthetic-owner' }) };
    if (name === 'next/server') return { NextResponse: { json: (body, options = {}) => ({ status: options.status ?? 200, body }) } };
    if (name === '@/lib/prisma') return { prisma };
    if (name === '@/lib/fee-snapshots') return realFeeModule.exports;
    throw Error('Unexpected import ' + name);
  }, mod, mod.exports);
  return { initial, trace, state: () => committed, run: () => mod.exports.POST({ json: async () => ({ bidId: 'bid-1' }) }, context) };
}
for (const [label, rules] of [
  ['missing', []], ['inactive', [feeRule({ active: false })]],
  ['expired', [feeRule({ effectiveTo: new Date(0) })]],
  ['future', [feeRule({ effectiveFrom: new Date('2999-01-01T00:00:00Z') })]],
  ['wrong type', [feeRule({ transactionType: 'TENDER_JOB' })]],
]) test('marketplace award rejects and rolls back ' + label + ' fee rule', async () => {
  const h = awardJournal(rules);
  await assert.rejects(h.run(), /No applicable active fee rule/);
  assert.deepEqual(h.trace, ['claim', 'job', 'event', 'rule']);
  assert.equal(h.state(), h.initial);
  assert.equal(h.state().listing.status, 'ACTIVE');
  assert.deepEqual([h.state().jobs.length, h.state().events.length, h.state().fees.length, h.state().notifications.length], [0, 0, 0, 0]);
});
for (const [label, rule, payer, ex, inc] of [
  ['provider', feeRule(), 'owner-company', '3.30', '3.63'],
  ['buyer', feeRule({ payerType: 'BUYER' }), 'bidder-company', '3.30', '3.63'],
  ['valid explicit zero', feeRule({ percentageBps: 0 }), 'owner-company', '0.00', '0.00'],
]) test('marketplace award preserves ' + label + ' fee rule', async () => {
  const h = awardJournal([rule]); assert.equal((await h.run()).status, 200);
  const s = h.state(); assert.equal(s.listing.status, 'AWARDED');
  assert.deepEqual([s.jobs.length, s.events.length, s.fees.length, s.notifications.length], [1, 1, 1, 2]);
  assert.equal(s.fees[0].payerCompanyId, payer); assert.equal(s.fees[0].feeRuleId, rule.id);
  assert.equal(s.fees[0].feeExGst, ex); assert.equal(s.fees[0].feeIncGst, inc);
  assert.equal(s.fees[0].idempotencyKey, 'MARKETPLACE_JOB:job-1');
  assert.deepEqual(s.fees[0].metadata, { listingId: 'listing-1', awardedBidId: 'bid-1' });
});
test('marketplace award retains existing immutable snapshot', async () => {
  const existing = { idempotencyKey: 'MARKETPLACE_JOB:job-1', feeRuleVersion: 1, payerCompanyId: 'old-payer', feeExGst: '7.00' };
  const h = awardJournal([feeRule({ version: 2 })], { existing });
  assert.equal((await h.run()).status, 200); assert.equal(h.state().fees.length, 1); assert.equal(h.state().fees[0], existing);
});
test('marketplace award rolls back fee too when notification fails', async () => {
  const h = awardJournal([feeRule()], { notificationFailure: true });
  await assert.rejects(h.run(), /Synthetic notification failure/);
  assert.ok(h.trace.includes('fee')); assert.ok(h.trace.includes('notify')); assert.equal(h.state(), h.initial);
});
test('marketplace award rolls back when rules overlap', async () => {
  const h = awardJournal([feeRule(), feeRule({ id: 'second' })]);
  await assert.rejects(h.run(), /Multiple active/);
  assert.equal(h.state(), h.initial); assert.deepEqual(h.trace, ['claim', 'job', 'event', 'rule']);
});
