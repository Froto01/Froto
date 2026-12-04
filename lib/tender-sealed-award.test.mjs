import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const file = new URL('../app/api/tenders/[id]/route.ts', import.meta.url);
const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const date = new Date('2025-01-01T00:00:00Z');
const response = (id, companyId, name, amount) => ({
  id, companyId, amount, company: { name, verified: true },
  serviceDescription: id + '-service', notes: id + '-notes', leadTime: 'fixture',
  status: 'SUBMITTED', createdAt: date,
});
const winner = response('private-winning-id', 'winner-company', 'Private Winner Name', 987.65);
const loser = response('loser-id', 'loser-company', 'Losing Supplier', 456.78);
const tender = (awarded = true) => ({
  id: 'tender-fixture', companyId: 'buyer-company', company: { name: 'Buyer', verified: true },
  status: awarded ? 'AWARDED' : 'OPEN', deliveryDate: date, responseClosesAt: date,
  awardedResponseId: awarded ? winner.id : null, awardedAt: awarded ? date : null,
  responses: [winner, loser], createdAt: date,
  job: awarded ? { id: 'private-job', status: 'AWARDED', buyerCompanyId: 'buyer-company', providerCompanyId: 'winner-company' } : null,
});
async function get(companyId, { signedIn = true, awarded = true, role = 'OWNER', missing = false } = {}) {
  const model = {
    user: { findUnique: async () => ({ id: 'fixture-user', companies: companyId ? [{ companyId, role }] : [] }) },
    tender: { findUnique: async ({ where }) => {
      assert.deepEqual(where, { id: 'tender-fixture' });
      return missing ? null : tender(awarded);
    } },
  };
  const m = { exports: {} };
  const requireMock = name => {
    if (name === '@clerk/nextjs/server') return { auth: async () => ({ userId: signedIn ? 'fixture-session' : null }) };
    if (name === 'next/server') return { NextResponse: { json: (body, opts = {}) => ({ body: JSON.parse(JSON.stringify(body)), status: opts.status ?? 200 }) } };
    if (name === '@/lib/prisma') return { prisma: model };
    throw Error('Unexpected import: ' + name);
  };
  new Function('require', 'module', 'exports', compiled)(requireMock, m, m.exports);
  return m.exports.GET({}, { params: Promise.resolve({ id: 'tender-fixture' }) });
}
function assertPrivate(body) {
  assert.equal(body.awardedResponseId, null);
  assert.equal(body.awardedCompanyName, null);
  assert.equal(body.awardedAmount, null);
  assert.equal(body.jobId, null);
  assert.equal(body.canOpenJob, false);
  assert.equal(body.tenderState, 'AWARDED');
  for (const secret of [winner.id, winner.company.name, String(winner.amount), winner.companyId, 'private-job']) {
    assert.equal(JSON.stringify(body).includes(secret), false, 'leaked ' + secret);
  }
}
test('losing supplier sees its own price and unsuccessful status, not winning offer', async () => {
  const { status, body } = await get('loser-company');
  assert.equal(status, 200);
  assertPrivate(body);
  assert.equal(body.viewerResponseAmount, 456.78);
  assert.equal(body.viewerResponseStatus, 'UNSUCCESSFUL');
  assert.deepEqual(body.responses.map(r => r.id), [loser.id]);
});
test('nonparticipating company sees awarded state but no private award details', async () => {
  const { body } = await get('other-company');
  assertPrivate(body); assert.deepEqual(body.responses, []);
});
test('signed-out public response keeps awarded state but not private award details', async () => {
  const { status, body } = await get(null, { signedIn: false });
  assert.equal(status, 200); assertPrivate(body); assert.deepEqual(body.responses, []);
});
test('signed-in user without company receives no private award details', async () => {
  const { body } = await get(null);
  assertPrivate(body); assert.deepEqual(body.responses, []);
});
test('winning company retains its own award amount, status and job link, not losing price', async () => {
  const { body } = await get('winner-company');
  assert.equal(body.awardedResponseId, winner.id);
  assert.equal(body.awardedAmount, winner.amount);
  assert.equal(body.awardedCompanyName, winner.company.name);
  assert.equal(body.viewerResponseStatus, 'AWARDED');
  assert.equal(body.jobId, 'private-job');
  assert.equal(body.canOpenJob, true);
  assert.deepEqual(body.responses.map(r => r.id), [winner.id]);
  assert.equal(JSON.stringify(body).includes(String(loser.amount)), false);
});
test('tender owner retains both offers and awarded job details', async () => {
  const { body } = await get('buyer-company');
  assert.equal(body.awardedAmount, winner.amount);
  assert.equal(body.awardedResponseId, winner.id);
  assert.equal(body.awardedCompanyName, winner.company.name);
  assert.equal(body.jobId, 'private-job');
  assert.deepEqual(body.responses.map(r => r.id), [winner.id, loser.id]);
});
test('existing owner staff view permissions are unchanged', async () => {
  const { body } = await get('buyer-company', { role: 'STAFF' });
  assert.equal(body.isOwner, true);
  assert.equal(body.canManage, undefined);
  assert.equal(body.canAward, false);
  assert.equal(body.awardedAmount, winner.amount);
});
test('before award, competing prices remain sealed and own response is visible', async () => {
  const { body } = await get('loser-company', { awarded: false });
  assert.equal(body.awardedAmount, null);
  assert.equal(body.awardedResponseId, null);
  assert.equal(body.viewerResponseStatus, 'SUBMITTED');
  assert.deepEqual(body.responses.map(r => r.id), [loser.id]);
  assert.equal(JSON.stringify(body).includes(String(winner.amount)), false);
});
test('missing tender still returns 404', async () => {
  assert.equal((await get('buyer-company', { missing: true })).status, 404);
});

 
// Exercise the actual compiled PATCH with synthetic DB operations only.
async function edit({ companyId = 'buyer-company', role = 'OWNER', signedIn = true,
  locked = true, current = {}, claimCount = 1, conflict = false } = {}) {
  const events = [];
  const closing = new Date(Date.now() + 3_600_000);
  const delivery = new Date(Date.now() + 7_200_000);
  const row = { id: 'tender-fixture', companyId: 'buyer-company', status: 'OPEN',
    awardedResponseId: null, responseClosesAt: closing, _count: { responses: 0 }, ...current };
  const tx = {
    $queryRaw: async (strings, id) => {
      events.push('lock');
      assert.match(strings.join('?'), /SELECT "id" FROM "Tender" WHERE "id" = \? FOR UPDATE/);
      assert.equal(id, row.id);
      return locked ? [{ id }] : [];
    },
    tender: {
      findUnique: async (args) => {
        events.push('read');
        assert.deepEqual(args, { where: { id: row.id }, include: { _count: { select: { responses: true } } } });
        return row;
      },
      updateMany: async ({ where, data }) => {
        events.push('claim');
        assert.equal(where.id, row.id);
        assert.equal(where.companyId, companyId);
        assert.equal(where.status, 'OPEN');
        assert.equal(where.awardedResponseId, null);
        assert.deepEqual(where.responses, { none: {} });
        assert.ok(where.responseClosesAt.gt instanceof Date);
        assert.ok(Math.abs(Date.now() - where.responseClosesAt.gt.getTime()) < 5000);
        assert.equal(data.title, 'Updated fixture');
        assert.equal(data.responseClosesAt.toISOString(), closing.toISOString());
        assert.equal('status' in data, false);
        assert.equal('companyId' in data, false);
        return { count: claimCount };
      },
    },
  };
  const model = {
    user: { findUnique: async () => ({ id: 'fixture-user', companies: companyId ? [{ companyId, role }] : [] }) },
    $transaction: async (fn, options) => {
      events.push('transaction');
      assert.deepEqual(options, { isolationLevel: 'Serializable' });
      if (conflict) throw Object.assign(new Error('synthetic serialization conflict'), { code: 'P2034' });
      return fn(tx);
    },
  };
  const m = { exports: {} };
  const requireMock = name => {
    if (name === '@clerk/nextjs/server') return { auth: async () => ({ userId: signedIn ? 'fixture-session' : null }) };
    if (name === 'next/server') return { NextResponse: { json: (body, opts = {}) => ({ body: JSON.parse(JSON.stringify(body)), status: opts.status ?? 200 }) } };
    if (name === '@/lib/prisma') return { prisma: model };
    throw Error('Unexpected import: ' + name);
  };
  new Function('require', 'module', 'exports', compiled)(requireMock, m, m.exports);
  const result = await m.exports.PATCH({ json: async () => ({
    title: 'Updated fixture', productDescription: 'Fixture', volume: '1', origin: 'A', destination: 'B',
    deliveryDate: delivery.toISOString(), responseClosesAt: closing.toISOString(),
  }) }, { params: Promise.resolve({ id: row.id }) });
  return { ...result, events };
}
test('tender edit locks parent before reading responses and conditionally claims eligible row', async () => {
  const r = await edit();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true, tenderId: 'tender-fixture' });
  assert.deepEqual(r.events, ['transaction', 'lock', 'read', 'claim']);
});
test('tender edit lost conditional claim is a conflict, not success', async () => {
  const r = await edit({ claimCount: 0 });
  assert.equal(r.status, 409);
  assert.deepEqual(r.events, ['transaction', 'lock', 'read', 'claim']);
});
test('tender edit rejects first response observed after acquiring parent lock', async () => {
  const r = await edit({ current: { _count: { responses: 1 } } });
  assert.equal(r.status, 409);
  assert.deepEqual(r.events, ['transaction', 'lock', 'read']);
});
test('tender edit rejects awarded row without attempting a write', async () => {
  const r = await edit({ current: { awardedResponseId: 'private-winning-id' } });
  assert.equal(r.status, 409);
  assert.deepEqual(r.events, ['transaction', 'lock', 'read']);
});
test('tender edit rejects cancelled row without attempting a write', async () => {
  const r = await edit({ current: { status: 'CANCELLED' } });
  assert.equal(r.status, 409);
  assert.deepEqual(r.events, ['transaction', 'lock', 'read']);
});
test('tender edit rejects expired row without attempting a write', async () => {
  const r = await edit({ current: { responseClosesAt: new Date(0) } });
  assert.equal(r.status, 409);
  assert.deepEqual(r.events, ['transaction', 'lock', 'read']);
});
test('tender edit preserves owner company boundary', async () => {
  const r = await edit({ companyId: 'other-company' });
  assert.equal(r.status, 403);
  assert.deepEqual(r.events, ['transaction', 'lock', 'read']);
});
test('tender edit preserves staff role restriction', async () => {
  const r = await edit({ role: 'STAFF' });
  assert.equal(r.status, 403);
  assert.deepEqual(r.events, []);
});
test('tender edit missing parent returns 404 without reading or writing', async () => {
  const r = await edit({ locked: false });
  assert.equal(r.status, 404);
  assert.deepEqual(r.events, ['transaction', 'lock']);
});
test('tender edit maps serializable conflict to 409', async () => {
  const r = await edit({ conflict: true });
  assert.equal(r.status, 409);
  assert.deepEqual(r.events, ['transaction']);
});
