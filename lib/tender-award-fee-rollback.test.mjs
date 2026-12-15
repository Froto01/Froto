import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { calculateTransactionFee } from './fee-engine.mjs';

// Route-specific tests, intentionally isolated from other security draft files.
const config = {"kind":"tender","route":"tenders","type":"TENDER_JOB","parent":"tender","child":"tenderResponse","open":"OPEN","body":{"responseId":"winner"},"trace":["parent","children","winner","job","event","rule"],"provider":"supplier","buyer":"owner","source":"job","jobs":1,"events":1,"notifications":2,"loserStatus":"UNSUCCESSFUL"};
const compile = (path) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const routeCompiled = compile('../app/api/' + config.route + '/[id]/award/route.ts');
const feeModule = { exports: {} };
new Function('require', 'module', 'exports', compile('./fee-snapshots.ts'))((name) => {
  assert.equal(name, '@/lib/fee-engine.mjs');
  return { calculateTransactionFee };
}, feeModule, feeModule.exports);
const rule = (overrides = {}) => ({
  id: 'rule-1', code: 'SYNTHETIC', version: 1, transactionType: config.type,
  active: true, effectiveFrom: null, effectiveTo: null, payerType: 'PROVIDER',
  percentageBps: 300, gstBps: 1000, minimumFee: null, maximumFee: null, ...overrides,
});
function fixture(rules, { existing = null, notificationFailure = false, insertFailure = false } = {}) {
  const winner = { id: 'winner', amount: '400.00', companyId: 'supplier', status: 'SUBMITTED',
    company: { id: 'supplier', name: 'Supplier' }, bidderCompanyId: 'supplier',
    bidderCompany: { id: 'supplier', name: 'Supplier' }, listingId: 'source' };
  const parent = { id: 'source', title: 'Synthetic award', companyId: 'owner', company: { name: 'Owner' },
    createdByUserId: 'actor', status: config.open, awardedBidId: null, awardedOfferId: null,
    awardedResponseId: null, biddingClosesAt: new Date(0), offersCloseAt: new Date(0),
    responseClosesAt: new Date(0), auctionClosesAt: new Date(0), responses: [winner] };
  const initial = { parent, children: [winner, { id: 'loser', companyId: 'loser', bidderCompanyId: 'loser', status: 'SUBMITTED' }],
    jobs: [], events: [], fees: existing ? [existing] : [], notifications: [] };
  let committed = initial;
  const trace = [];
  const prisma = {
    user: { findUnique: async () => ({ id: 'actor', companies: [{ companyId: 'owner', role: 'OWNER' }] }) },
    // This synthetic journal deliberately models interactive transaction rollback.
    // It does not assert real PostgreSQL lock behavior.
    $transaction: async (callback, options) => {
      assert.equal(options.isolationLevel, 'Serializable');
      const stage = { parent: { ...parent }, children: initial.children.map(child => ({ ...child })),
        jobs: [], events: [], fees: [...initial.fees], notifications: [] };
      const parentModel = {
        findUnique: async () => stage.parent,
        updateMany: async ({ data }) => { trace.push('parent'); Object.assign(stage.parent, data); return { count: 1 }; },
      };
      const childModel = {
        findFirst: async () => stage.children[0],
        findUnique: async () => stage.children[0],
        findMany: async () => stage.children,
        updateMany: async ({ data }) => { trace.push('children'); stage.children.forEach(child => Object.assign(child, data)); return { count: 2 }; },
        update: async ({ where, data }) => { trace.push('winner'); Object.assign(stage.children.find(child => child.id === where.id), data); return stage.children[0]; },
      };
      const tx = {
        $queryRaw: async () => [{ id: 'source' }],
        [config.parent]: parentModel, [config.child]: childModel,
        job: { create: async ({ data }) => {
          trace.push('job'); stage.jobs.push({ id: 'job', ...data });
          if (data.events) { trace.push('event'); stage.events.push(data.events.create); }
          return stage.jobs[0];
        } },
        jobEvent: { create: async ({ data }) => { trace.push('event'); stage.events.push(data); return data; } },
        feeRule: { findMany: async ({ where, take }) => {
          trace.push('rule'); assert.equal(where.transactionType, config.type); assert.equal(where.active, true); assert.equal(take, 2);
          const at = where.AND[0].OR[1].effectiveFrom.lte;
          assert.deepEqual(where.AND, [
            { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
            { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
          ]);
          return rules.filter(item => item.active && item.transactionType === config.type &&
            (item.effectiveFrom === null || item.effectiveFrom <= at) &&
            (item.effectiveTo === null || item.effectiveTo > at)).slice(0, take);
        } },
        transactionFee: {
          createMany: async ({ data, skipDuplicates }) => {
            trace.push('fee'); assert.equal(skipDuplicates, true);
            if (stage.fees.some(item => item.idempotencyKey === data.idempotencyKey)) return { count: 0 };
            stage.fees.push(data);
            if (insertFailure) throw Error('Synthetic fee insertion failure');
            return { count: 1 };
          },
          findUniqueOrThrow: async ({ where }) => {
            const item = stage.fees.find(fee => fee.idempotencyKey === where.idempotencyKey); assert.ok(item); return item;
          },
        },
        notification: { create: async ({ data }) => {
          trace.push('notify'); stage.notifications.push(data);
          if (notificationFailure) throw Error('Synthetic notification failure');
          return data;
        } },
      };
      const result = await callback(tx);
      committed = stage;
      return result;
    },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', routeCompiled)((name) => {
    if (name === '@clerk/nextjs/server') return { auth: async () => ({ userId: 'synthetic-session' }) };
    if (name === 'next/server') return { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } };
    if (name === '@/lib/prisma') return { prisma };
    if (name === '@/lib/fee-snapshots') return feeModule.exports;
    throw Error('Unexpected import ' + name);
  }, mod, mod.exports);
  return { initial, trace, state: () => committed,
    run: () => mod.exports.POST({ json: async () => config.body }, { params: Promise.resolve({ id: 'source' }) }) };
}
function assertRolledBack(h) {
  assert.equal(h.state(), h.initial);
  assert.equal(h.state().parent.status, config.open);
  assert.deepEqual(h.state().children.map(child => child.status), ['SUBMITTED', 'SUBMITTED']);
  assert.deepEqual([h.state().jobs.length, h.state().events.length, h.state().fees.length, h.state().notifications.length], [0, 0, 0, 0]);
}
for (const [label, rules] of [
  ['missing', []], ['inactive', [rule({ active: false })]],
  ['expired', [rule({ effectiveTo: new Date(0) })]],
  ['future', [rule({ effectiveFrom: new Date('2999-01-01T00:00:00Z') })]],
  ['wrong type', [rule({ transactionType: 'OTHER' })]],
]) test(config.kind + ' award rolls back ' + label + ' fee rule', async () => {
  const h = fixture(rules);
  await assert.rejects(h.run(), /No applicable active fee rule/);
  assert.deepEqual(h.trace, config.trace); assertRolledBack(h);
});
for (const [label, selected, payer, expected] of [
  ['provider', rule(), config.provider, ['12.00', '1.20', '13.20']],
  ['buyer', rule({ payerType: 'BUYER' }), config.buyer, ['12.00', '1.20', '13.20']],
  ['valid zero', rule({ percentageBps: 0 }), config.provider, ['0.00', '0.00', '0.00']],
]) test(config.kind + ' award preserves ' + label + ' fee behavior', async () => {
  const h = fixture([selected]);
  if (payer === null) {
    await assert.rejects(h.run(), /without a buyer company/); assertRolledBack(h); return;
  }
  assert.equal((await h.run()).status, 200);
  const s = h.state(); assert.equal(s.parent.status, 'AWARDED');
  assert.deepEqual(s.children.map(child => child.status), ['AWARDED', config.loserStatus]);
  assert.deepEqual([s.jobs.length, s.events.length, s.fees.length, s.notifications.length], [config.jobs, config.events, 1, config.notifications]);
  const fee = s.fees[0]; assert.equal(fee.payerCompanyId, payer); assert.equal(fee.feeRuleId, selected.id);
  assert.equal(fee.idempotencyKey, config.type + ':' + config.source);
  assert.deepEqual([fee.feeExGst, fee.gstAmount, fee.feeIncGst], expected);
});
test(config.kind + ' award retains existing immutable snapshot', async () => {
  const existing = { idempotencyKey: config.type + ':' + config.source, feeRuleVersion: 1, payerCompanyId: 'old-payer', feeExGst: '7.00' };
  const h = fixture([rule({ version: 2 })], { existing });
  assert.equal((await h.run()).status, 200); assert.equal(h.state().fees.length, 1); assert.equal(h.state().fees[0], existing);
});
test(config.kind + ' award rolls back overlapping rules', async () => {
  const h = fixture([rule(), rule({ id: 'second' })]); await assert.rejects(h.run(), /Multiple active/);
  assert.deepEqual(h.trace, config.trace); assertRolledBack(h);
});
test(config.kind + ' award rolls back fee insertion failure', async () => {
  const h = fixture([rule()], { insertFailure: true }); await assert.rejects(h.run(), /Synthetic fee insertion failure/);
  assert.ok(h.trace.includes('fee')); assert.equal(h.trace.includes('notify'), false); assertRolledBack(h);
});
test(config.kind + ' award rolls back fee and all writes after notification failure', async () => {
  const h = fixture([rule()], { notificationFailure: true }); await assert.rejects(h.run(), /Synthetic notification failure/);
  assert.ok(h.trace.includes('fee')); assert.ok(h.trace.includes('notify')); assertRolledBack(h);
});
