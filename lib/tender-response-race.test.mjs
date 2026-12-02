import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Isolated, secret-free handler assertions. All unexpected database operations fail.
const path = fileURLToPath(new URL('../app/api/tenders/[id]/responses/route.ts', import.meta.url));
const source = readFileSync(path, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const baseTender = () => ({
  id: 'tender-1', title: 'Synthetic load', companyId: 'buyer-company',
  status: 'OPEN', awardedResponseId: null, responseClosesAt: new Date(Date.now() + 60000),
});
const request = (body = { amount: 250 }) => ({ json: async () => body });
const context = { params: Promise.resolve({ id: 'tender-1' }) };
const membership = { companyId: 'supplier-company', role: 'STAFF' };
const viewer = { id: 'synthetic-user', companies: [membership] };

function route({ user = viewer, authenticated = true, rows = [{ id: 'tender-1' }], tender = baseTender(), error = null } = {}) {
  const trace = [];
  const inserts = [];
  const forbidden = name => () => { throw new Error(`Unexpected query or write: ${name}`); };
  const tx = {
    $queryRaw: async (strings, ...values) => {
      trace.push('lock');
      assert.match(strings.join('?'), /SELECT "id" FROM "Tender" WHERE "id" = \? FOR UPDATE/);
      assert.deepEqual(values, ['tender-1']);
      return rows;
    },
    tender: { findUnique: async ({ where }) => {
      trace.push('read');
      assert.deepEqual(where, { id: 'tender-1' });
      return tender;
    } },
    tenderResponse: { create: async ({ data }) => {
      trace.push('insert');
      inserts.push(data);
      assert.equal(data.tenderId, 'tender-1');
      assert.equal(data.companyId, 'supplier-company');
      assert.equal(data.submittedByUserId, 'synthetic-user');
      return { id: 'response-1', amount: data.amount };
    } },
    notification: { create: async ({ data }) => {
      trace.push('notify');
      assert.equal(data.companyId, 'buyer-company');
      assert.equal(data.metadata.respondingCompanyId, 'supplier-company');
      return {};
    } },
  };
  const prisma = {
    user: { findUnique: async () => user },
    $transaction: async (fn, options) => {
      trace.push('transaction');
      assert.equal(options.isolationLevel, 'Serializable');
      if (error) throw error;
      return fn(tx);
    },
  };
  for (const name of ['guestAuction', 'feeRule', 'transactionFee']) prisma[name] = new Proxy({}, { get: () => forbidden(name) });
  const compiledModule = { exports: {} };
  new Function('require', 'module', 'exports', compiled)((name) => {
    if (name === '@clerk/nextjs/server') return { auth: async () => ({ userId: authenticated ? 'clerk-test' : null }) };
    if (name === 'next/server') return { NextResponse: { json: (data, options = {}) => ({ status: options.status ?? 200, body: data }) } };
    if (name === '@/lib/prisma') return { prisma };
    throw new Error(`Unexpected module import: ${name}`);
  }, compiledModule, compiledModule.exports);
  return { POST: compiledModule.exports.POST, trace, inserts };
}

test('unsigned request is denied before any database query', async () => {
  const r = route({ authenticated: false });
  assert.equal((await r.POST(request(), context)).status, 401);
  assert.deepEqual(r.trace, []);
});
test('unregistered user is denied before transaction', async () => {
  const r = route({ user: null });
  assert.equal((await r.POST(request(), context)).status, 403);
  assert.deepEqual(r.trace, []);
});
test('user with no company membership cannot respond', async () => {
  const r = route({ user: { id: 'synthetic-user', companies: [] } });
  assert.equal((await r.POST(request(), context)).status, 403);
  assert.deepEqual(r.trace, []);
});
test('bad JSON and nonpositive amount do not start transaction', async () => {
  const r = route();
  assert.equal((await r.POST({ json: async () => { throw new SyntaxError('no json'); } }, context)).status, 400);
  assert.equal((await r.POST(request({ amount: 0 }), context)).status, 400);
  assert.deepEqual(r.trace, []);
});
test('parent row missing stops before response insert', async () => {
  const r = route({ rows: [] });
  assert.equal((await r.POST(request(), context)).status, 404);
  assert.deepEqual(r.trace, ['transaction', 'lock']);
});
test('tender deleted after lock stops before insert', async () => {
  const r = route({ tender: null });
  assert.equal((await r.POST(request(), context)).status, 404);
  assert.deepEqual(r.trace, ['transaction', 'lock', 'read']);
});
test('own company is denied after parent lock', async () => {
  const r = route({ tender: { ...baseTender(), companyId: 'supplier-company' } });
  assert.equal((await r.POST(request(), context)).status, 403);
  assert.deepEqual(r.trace, ['transaction', 'lock', 'read']);
});
for (const [name, changes] of [
  ['already awarded', { status: 'AWARDED', awardedResponseId: 'winning-response' }],
  ['closed', { status: 'CLOSED' }],
  ['awarded marker only', { awardedResponseId: 'winning-response' }],
  ['expired', { responseClosesAt: new Date(0) }],
]) {
  test(`tender ${name} after lock returns 409 with no writes`, async () => {
    const r = route({ tender: { ...baseTender(), ...changes } });
    assert.equal((await r.POST(request(), context)).status, 409);
    assert.deepEqual(r.trace, ['transaction', 'lock', 'read']);
  });
}
test('valid sealed response inserts and notifies only after lock and recheck', async () => {
  const r = route();
  const response = await r.POST(request({ amount: 250, serviceDescription: 'Test service' }), context);
  assert.equal(response.status, 201);
  assert.deepEqual(response.body, { success: true, responseId: 'response-1', amount: 250 });
  assert.deepEqual(r.trace, ['transaction', 'lock', 'read', 'insert', 'notify']);
});
for (const code of ['P2002', 'P2034']) {
  test(`database ${code} contention maps to conflict without writes`, async () => {
    const r = route({ error: Object.assign(new Error('synthetic failure'), { code }) });
    assert.equal((await r.POST(request(), context)).status, 409);
    assert.deepEqual(r.trace, ['transaction']);
  });
}
test('unexpected database failure remains observable to server error handling', async () => {
  const failure = new Error('unexpected synthetic DB failure');
  const r = route({ error: failure });
  await assert.rejects(r.POST(request(), context), e => e === failure);
});

// The existing positive-number check alone admitted sub-cent values, including
// values that Decimal(12,2) could round to zero. No transaction may start.
for (const amount of [0.001, 0.004, 1.005, 10000000000]) {
  test(`unrepresentable tender amount ${amount} fails before any write`, async () => {
    const r = route();
    assert.equal((await r.POST(request({ amount }), context)).status, 400);
    assert.deepEqual(r.trace, []);
  });
}
for (const amount of [0.01, 123.45, 9999999999.99]) {
  test(`representable tender amount ${amount} is preserved exactly`, async () => {
    const r = route();
    const response = await r.POST(request({ amount }), context);
    assert.equal(response.status, 201);
    assert.equal(response.body.amount, amount);
    assert.deepEqual(r.trace, ['transaction', 'lock', 'read', 'insert', 'notify']);
  });
}

for (const [label, body] of [
  ['null body', null], ['array body', []], ['boolean body', true], ['string body', '250'],
  ['missing amount', {}], ['boolean amount', { amount: true }],
  ['array amount', { amount: [250] }], ['object amount', { amount: { value: 250 } }],
  ['hex amount', { amount: '0xff' }], ['exponent string', { amount: '2.5e2' }],
  ['precision lost during coercion', { amount: '250.00000000000000001' }],
  ['nontext service', { amount: 250, serviceDescription: 123 }],
  ['nontext lead time', { amount: 250, leadTime: ['today'] }],
  ['nontext notes', { amount: 250, notes: { text: 'note' } }],
]) {
  test(`malformed tender response (${label}) rejects before transaction`, async () => {
    const r = route();
    assert.equal((await r.POST(request(body), context)).status, 400);
    assert.deepEqual(r.trace, []);
    assert.deepEqual(r.inserts, []);
  });
}

for (const [input, expected] of [['0.01', 0.01], [' 0250.50 ', 250.5], ['9999999999.99', 9999999999.99]]) {
  test(`valid decimal string ${input} preserves amount and normalized optional text`, async () => {
    const r = route();
    const result = await r.POST(request({ amount: input, serviceDescription: ' Test service ', leadTime: null, notes: '  ' }), context);
    assert.equal(result.status, 201);
    assert.equal(result.body.amount, expected);
    assert.equal(r.inserts[0].amount, expected);
    assert.equal(r.inserts[0].serviceDescription, 'Test service');
    assert.equal(r.inserts[0].leadTime, null);
    assert.equal(r.inserts[0].notes, null);
    assert.deepEqual(r.trace, ['transaction', 'lock', 'read', 'insert', 'notify']);
  });
}
