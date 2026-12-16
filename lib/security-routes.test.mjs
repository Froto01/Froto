import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Exercise the real route handlers with synthetic identities and database rows.
// Any unexpected query/write fails, so a rejection must occur before mutation.
function handler(file, user, models = {}, signedIn = true) {
  const fail = (name) => () => { throw new Error(`Unexpected database operation: ${name}`); };
  const prisma = new Proxy({
    ...models,
    user: { findUnique: async () => user },
    $transaction: models.$transaction ?? (async (fn) => fn(prisma)),
  }, { get(target, key) {
    if (key in target) return target[key];
    return new Proxy({}, { get: (_, method) => fail(`${String(key)}.${String(method)}`) });
  } });
  const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const compiledModule = { exports: {} };
  const require = (name) => {
    if (name === '@clerk/nextjs/server') return { auth: async () => ({ userId: signedIn ? 'test-session' : null }) };
    if (name === 'next/server') return { NextResponse: { json: (body, options = {}) => ({ status: options.status ?? 200, body: JSON.parse(JSON.stringify(body)) }) } };
    if (name === 'next/navigation') return { redirect: (url) => { throw new Error(`REDIRECT:${url}`); } };
    if (name === '@/lib/prisma') return { prisma };
    if (name === '@/lib/fee-snapshots') return { createJobFeeSnapshotIfApplicable: models.feeSnapshot ?? fail('create fee'), createGuestAuctionFeeSnapshotIfApplicable: models.feeSnapshot ?? fail('create guest fee') };
    throw new Error(`Unexpected import: ${name}`);
  };
  new Function('require', 'module', 'exports', code)(require, compiledModule, compiledModule.exports);
  return compiledModule.exports;
}
const viewer = (companyId = 'company-b', role = 'OWNER', id = 'viewer') => ({ id, companies: companyId ? [{ companyId, role }] : [] });
const request = (body = {}) => ({ json: async () => body });
const context = { params: Promise.resolve({ id: 'source' }) };
const now = new Date();

const spotOfferFile = 'app/api/spot-requirements/[id]/offers/route.ts';
const openSpot = { id: 'source', companyId: 'company-a', status: 'OPEN', offersCloseAt: null, awardedOfferId: null };
for (const [name, file, model, body, awardedKey] of [
  ['marketplace', 'app/api/listings/[id]/award/route.ts', 'listing', { bidId: 'bid' }, 'awardedBidId'],
  ['tender', 'app/api/tenders/[id]/award/route.ts', 'tender', { responseId: 'response' }, 'awardedResponseId'],
  ['spot', 'app/api/spot-requirements/[id]/award/route.ts', 'spotRequirement', { offerId: 'offer', closeEarly: true }, 'awardedOfferId'],
]) {
  test(`${name} award maps serialization conflict to HTTP 409`, async () => {
    const route = handler(file, viewer('company-a'), {
      $transaction: async (_fn, options) => {
        assert.equal(options.isolationLevel, 'Serializable');
        throw Object.assign(new Error('Serialization conflict'), { code: 'P2034' });
      },
    });
    assert.equal((await route.POST(request(body), context)).status, 409);
  });
  test(`${name} repeat award is rejected before any write`, async () => {
    const route = handler(file, viewer('company-a'), {
      ...(name === 'spot' ? { $queryRaw: async () => [{ id: 'source' }] } : {}),
      [model]: { findUnique: async () => ({ id: 'source', companyId: 'company-a', status: 'AWARDED', [awardedKey]: 'winner' }) },
    });
    assert.equal((await route.POST(request(body), context)).status, 409);
  });
  test(`${name} award leaves unexpected database errors observable`, async () => {
    const error = new Error('Unexpected database failure');
    const route = handler(file, viewer('company-a'), { $transaction: async () => { throw error; } });
    await assert.rejects(route.POST(request(body), context), candidate => candidate === error);
  });
}
for (const [name, file, model, bidModel, body, source, offer] of [
  ['spot', 'app/api/spot-requirements/[id]/award/route.ts', 'spotRequirement', 'spotOffer', { offerId: 'offer', closeEarly: true }, openSpot, { id: 'offer', companyId: 'company-b', status: 'SUBMITTED', amount: 250, company: { name: 'Provider' } }],
  ['marketplace', 'app/api/listings/[id]/award/route.ts', 'listing', 'bid', { bidId: 'bid' }, { id: 'source', companyId: 'company-a', status: 'ACTIVE', awardedBidId: null, biddingClosesAt: new Date(0) }, { id: 'bid', listingId: 'source', bidderCompanyId: 'company-b', amount: 250, bidderCompany: { name: 'Provider' } }],
]) {
  test(`${name} lost conditional award claim stops before job or notifications`, async () => {
    const route = handler(file, viewer('company-a'), {
      ...(name === 'spot' ? { $queryRaw: async () => [{ id: 'source' }] } : {}),
      [model]: {
        findUnique: async () => source,
        updateMany: async ({ where }) => {
          assert.equal(where.id, 'source');
          assert.equal(where.status, source.status);
          assert.equal(where[name === 'spot' ? 'awardedOfferId' : 'awardedBidId'], null);
          return { count: 0 };
        },
      },
      [bidModel]: { findFirst: async () => offer, findUnique: async () => offer, findMany: async () => [] },
    });
    assert.equal((await route.POST(request(body), context)).status, 409);
  });
  test(`${name} successful award creates one job and rejects its repeat`, async () => {
    const state = { ...source };
    const jobs = [];
    const fees = [];
    const notifications = [];
    const route = handler(file, viewer('company-a'), {
      ...(name === 'spot' ? { $queryRaw: async () => [{ id: 'source' }] } : {}),
      [model]: {
        findUnique: async () => state,
        updateMany: async ({ where, data }) => {
          assert.equal(where.id, state.id);
          assert.equal(where.status, state.status);
          Object.assign(state, data);
          return { count: 1 };
        },
      },
      [bidModel]: {
        findFirst: async () => offer, findUnique: async () => offer, findMany: async () => [],
        updateMany: async () => ({ count: 1 }),
        update: async () => offer,
      },
      job: { create: async ({ data }) => { jobs.push(data); return { id: 'new-job', ...data }; } },
      feeSnapshot: async (data) => { fees.push(data); return { id: "synthetic-fee" }; },
      notification: { create: async ({ data }) => { notifications.push(data); return data; } },
    });
    const response = await route.POST(request(body), context);
    assert.equal(response.status, 200);
    assert.equal(response.body.jobId, 'new-job');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].amount, 250);
    assert.equal(jobs[0].events.create.eventType, 'AWARDED');
    assert.equal(fees.length, 1);
    assert.ok(notifications.length > 0);
    assert.equal((await route.POST(request(body), context)).status, 409);
    assert.equal(jobs.length, 1);
    assert.equal(fees.length, 1);
  });
}
function listingBidRoute(overrides = {}) {
  const writes = [];
  const bidder = viewer();
  bidder.companies[0].company = { name: 'Test bidder', verified: false };
  const route = handler('app/api/listings/[id]/bids/route.ts', bidder, {
    listing: { findUnique: async () => ({ id: 'source', title: 'Test listing', companyId: 'company-a', status: 'ACTIVE', awardedBidId: null, biddingClosesAt: null, startingBid: 0, minimumBidIncrement: 0.01, ...overrides }) },
    bid: {
      findFirst: async () => null,
      create: async ({ data }) => { writes.push(data); return { ...data, id: 'bid', createdAt: now }; },
    },
    notification: { create: async () => ({}) },
  });
  return { route, writes };
}
for (const amount of [19.99, 0.29]) {
  test(`marketplace bid accepts valid cents ${amount}`, async () => {
    const { route, writes } = listingBidRoute();
    assert.equal((await route.POST(request({ amount }), context)).status, 201);
    assert.equal(writes[0].amount, amount);
    assert.equal(writes[0].bidderCompanyId, 'company-b');
  });
}
for (const [name, overrides, amount, status] of [
  ['excess precision', {}, 19.999, 400],
  ['closed window', { biddingClosesAt: new Date(0) }, 250, 409],
  ['own company', { companyId: 'company-b' }, 250, 400],
  ['below minimum', { startingBid: 500 }, 250, 400],
]) {
  test(`marketplace bid rejects ${name} without writing`, async () => {
    const { route, writes } = listingBidRoute(overrides);
    assert.equal((await route.POST(request({ amount }), context)).status, status);
    assert.equal(writes.length, 0);
  });
}
for (const method of ['POST', 'PATCH']) {
  test(`spot offer ${method} rejects an unsigned user before database access`, async () => {
    assert.equal((await handler(spotOfferFile, null, {}, false)[method](request({ amount: 250 }), context)).status, 401);
  });
  test(`spot offer ${method} rejects the requirement owner before writes`, async () => {
    const route = handler(spotOfferFile, viewer('company-a'), { spotRequirement: { findUnique: async () => openSpot } });
    assert.equal((await route[method](request({ amount: 250 }), context)).status, 403);
  });
  for (const [state, requirement] of [
    ['expired', { ...openSpot, offersCloseAt: new Date(0) }],
    ['closed', { ...openSpot, status: 'CLOSED' }],
    ['awarded', { ...openSpot, awardedOfferId: 'winner' }],
  ]) {
    test(`spot offer ${method} rejects an ${state} requirement before writes`, async () => {
      const route = handler(spotOfferFile, viewer(), { spotRequirement: { findUnique: async () => requirement } });
      assert.equal((await route[method](request({ amount: 250 }), context)).status, 409);
    });
  }
}
test('spot revision cannot select a rival offer by supplied identifier', async () => {
  const route = handler(spotOfferFile, viewer(), {
    spotRequirement: { findUnique: async () => openSpot },
    spotOffer: { findUnique: async ({ where }) => {
      assert.deepEqual(where, { spotRequirementId_companyId: { spotRequirementId: 'source', companyId: 'company-b' } });
      return null;
    } },
  });
  assert.equal((await route.PATCH(request({ offerId: 'rival-private', amount: 1 }), context)).status, 404);
});
function writableSpot() {
  const writes = [];
  const offer = { id: 'own-offer', spotRequirementId: 'source', companyId: 'company-b', status: 'SUBMITTED', amount: 250, updatedAt: now };
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async (parts, id) => {
      assert.match(parts.join('?'), /FROM "SpotRequirement" WHERE "id" = \? FOR UPDATE/);
      assert.equal(id, 'source');
      return [{ id: 'source' }];
    },
    spotRequirement: { findUnique: async () => openSpot },
    spotOffer: {
      findUnique: async ({ where }) => {
        if ('id' in where) {
          assert.equal(where.id, 'own-offer');
          return offer;
        }
        assert.equal(where.spotRequirementId_companyId.companyId, 'company-b');
        return offer;
      },
      create: async ({ data }) => { writes.push(data); return { ...data, id: 'own-offer', status: 'SUBMITTED', createdAt: now }; },
      updateMany: async ({ where, data }) => {
        assert.deepEqual(where, { id: 'own-offer', spotRequirementId: 'source', companyId: 'company-b', status: 'SUBMITTED' });
        writes.push(data);
        Object.assign(offer, data);
        return { count: 1 };
      },
    },
    notification: { create: async () => ({}) },
  });
  return { route, writes };
}
for (const method of ['POST', 'PATCH']) {
  for (const amount of [19.99, 0.29, 250, 987.65]) {
    test(`spot offer ${method} accepts valid cents ${amount}`, async () => {
      const { route, writes } = writableSpot();
      const response = await route[method](request({ amount, offerId: 'rival-private' }), context);
      assert.equal(response.status, method === 'POST' ? 201 : 200);
      assert.equal(writes.length, 1);
      assert.equal(writes[0].amount, amount);
      assert.equal(writes[0].submittedByUserId, 'viewer');
      if (method === 'POST') assert.equal(writes[0].companyId, 'company-b');
    });
  }
  for (const amount of [0, -1, 19.999, 'not-a-number']) {
    test(`spot offer ${method} rejects invalid amount ${amount} without writing`, async () => {
      const { route, writes } = writableSpot();
      assert.equal((await route[method](request({ amount }), context)).status, 400);
      assert.equal(writes.length, 0);
    });
  }
}


test('spot revision uses Serializable, rechecks requirement and guards own SUBMITTED offer', async () => {
  const { route, writes } = writableSpot();
  const response = await route.PATCH(request({ amount: 299 }), context);
  assert.equal(response.status, 200);
  assert.equal(response.body.amount, 299);
  assert.equal(writes.length, 1);
});

test('spot revision rejects an award committed after the initial requirement read', async () => {
  let reads = 0;
  let writes = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => ++reads === 1 ? openSpot : { ...openSpot, status: 'AWARDED', awardedOfferId: 'winner' } },
    spotOffer: { findUnique: async () => ({ id: 'own-offer', status: 'SUBMITTED' }), updateMany: async () => { writes++; return { count: 1 }; } },
  });
  assert.equal((await route.PATCH(request({ amount: 299 }), context)).status, 409);
  assert.equal(reads, 2);
  assert.equal(writes, 0);
});

test('spot revision rejects an offer awarded between preflight and transactional recheck', async () => {
  let reads = 0, writes = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => openSpot },
    spotOffer: {
      findUnique: async () => ({ id: 'own-offer', status: ++reads === 1 ? 'SUBMITTED' : 'AWARDED' }),
      updateMany: async () => { writes++; return { count: 1 }; },
    },
  });
  assert.equal((await route.PATCH(request({ amount: 299 }), context)).status, 409);
  assert.equal(writes, 0);
});

test('spot revision lost conditional row claim returns 409 without returning stale amount', async () => {
  let writes = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => openSpot },
    spotOffer: {
      findUnique: async () => ({ id: 'own-offer', status: 'SUBMITTED' }),
      updateMany: async ({ where }) => {
        assert.equal(where.status, 'SUBMITTED');
        writes++;
        return { count: 0 };
      },
    },
  });
  const response = await route.PATCH(request({ amount: 299 }), context);
  assert.equal(response.status, 409);
  assert.equal('amount' in response.body, false);
  assert.equal(writes, 1);
});

test('spot revision serializable conflict P2034 maps to 409, other errors are not concealed', async () => {
  const preflight = { spotRequirement: { findUnique: async () => openSpot }, spotOffer: { findUnique: async () => ({ id: 'own-offer', status: 'SUBMITTED' }) } };
  const conflict = handler(spotOfferFile, viewer(), {
    ...preflight,
    $transaction: async (_fn, options) => {
      assert.equal(options.isolationLevel, 'Serializable');
      throw Object.assign(new Error('synthetic conflict'), { code: 'P2034' });
    },
  });
  assert.equal((await conflict.PATCH(request({ amount: 299 }), context)).status, 409);
  const unexpected = new Error('unexpected database error');
  const failure = handler(spotOfferFile, viewer(), { ...preflight, $transaction: async () => { throw unexpected; } });
  await assert.rejects(failure.PATCH(request({ amount: 299 }), context), err => err === unexpected);
});

test('spot revision checks latest closing time inside serializable transaction', async () => {
  let reads = 0, writes = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => ++reads === 1 ? openSpot : { ...openSpot, offersCloseAt: new Date(0) } },
    spotOffer: { findUnique: async () => ({ id: 'own-offer', status: 'SUBMITTED' }), updateMany: async () => { writes++; return { count: 1 }; } },
  });
  assert.equal((await route.PATCH(request({ amount: 299 }), context)).status, 409);
  assert.equal(writes, 0);
});

test('platform admin guard rejects unauthenticated access', async () => {
  await assert.rejects(handler('lib/platform-admin.ts', null, {}, false).requirePlatformAdmin(), /REDIRECT:\/auth-test/);
});
test('platform admin guard rejects a regular company owner', async () => {
  await assert.rejects(handler('lib/platform-admin.ts', { ...viewer(), platformRole: 'USER' }).requirePlatformAdmin(), /REDIRECT:\/platform\/dashboard/);
});
test('platform admin guard accepts a platform administrator', async () => {
  const admin = { ...viewer(), platformRole: 'PLATFORM_ADMIN' };
  assert.equal((await handler('lib/platform-admin.ts', admin).requirePlatformAdmin()).id, admin.id);
});

for (const [name, file, model, body] of [
  ['marketplace', 'app/api/listings/[id]/award/route.ts', 'listing', { bidId: 'bid' }],
  ['tender', 'app/api/tenders/[id]/award/route.ts', 'tender', { responseId: 'response' }],
  ['spot', 'app/api/spot-requirements/[id]/award/route.ts', 'spotRequirement', { offerId: 'offer' }],
]) {
  test(`${name} award rejects unauthenticated requests before database access`, async () => {
    assert.equal((await handler(file, null, {}, false).POST(request(body), context)).status, 401);
  });
  test(`${name} award rejects another company before writing`, async () => {
    const route = handler(file, viewer(), {
      ...(name === 'spot' ? { $queryRaw: async () => [] } : {}),
      [model]: { findUnique: async () => ({ id: 'source', companyId: 'company-a' }) },
    });
    assert.equal((await route.POST(request(body), context)).status, 403);
  });
  test(`${name} award rejects a staff member before reading the source`, async () => {
    assert.equal((await handler(file, viewer('company-a', 'STAFF')).POST(request(body), context)).status, 403);
  });
}

test('private job detail rejects a company outside both counterparties', async () => {
  const route = handler('app/api/jobs/[id]/route.ts', viewer('outsider'), { job: { findUnique: async () => ({ buyerCompanyId: 'buyer', providerCompanyId: 'provider', amount: 12345, events: [{ note: 'private completion details' }] }) } });
  const response = await route.GET(request(), context);
  assert.equal(response.status, 403);
  assert.equal(JSON.stringify(response.body).includes('private completion details'), false);
});

for (const [status, next] of [['AWARDED', 'ACCEPTED'], ['ACCEPTED', 'IN_PROGRESS'], ['IN_PROGRESS', 'DELIVERED'], ['DELIVERED', 'COMPLETED']]) {
  test(`unrelated company cannot move a job from ${status} to ${next}`, async () => {
    const route = handler('app/api/jobs/[id]/status/route.ts', viewer('outsider'), { job: { findUnique: async () => ({ status, buyerCompanyId: 'buyer', providerCompanyId: 'provider' }) } });
    assert.equal((await route.POST(request({ status: next, note: 'test completion' }), context)).status, 403);
  });
  const wrongSide = next === 'DELIVERED' ? 'provider' : 'buyer';
  test(`wrong counterparty cannot perform ${next}`, async () => {
    const route = handler('app/api/jobs/[id]/status/route.ts', viewer(wrongSide), { job: { findUnique: async () => ({ status, buyerCompanyId: 'buyer', providerCompanyId: 'provider' }) } });
    assert.equal((await route.POST(request({ status: next, note: 'test completion' }), context)).status, 403);
  });
}
test('completed job cannot be completed a second time', async () => {
  const route = handler('app/api/jobs/[id]/status/route.ts', viewer('provider'), { job: { findUnique: async () => ({ status: 'COMPLETED', buyerCompanyId: 'buyer', providerCompanyId: 'provider' }) } });
  assert.equal((await route.POST(request({ status: 'COMPLETED' }), context)).status, 409);
});
test('review for an unrelated job is rejected before creating review or notification', async () => {
  const route = handler('app/api/jobs/[id]/reviews/route.ts', viewer('outsider'), { job: { findUnique: async () => ({ status: 'COMPLETED', buyerCompanyId: 'buyer', providerCompanyId: 'provider' }) } });
  assert.equal((await route.POST(request({ rating: 5, comment: 'test' }), context)).status, 403);
});

const bid = (id, amount, companyId) => ({ id, amount, bidderCompanyId: companyId, companyId, serviceDescription: `${id}-service`, leadTime: null, notes: `${id}-notes`, status: 'SUBMITTED', createdAt: now, updatedAt: now, bidderCompany: { id: companyId, name: companyId }, company: { id: companyId, name: companyId } });
const own = bid('own', 250, 'company-b');
const rival = bid('rival-private', 987.65, 'company-c');
for (const [name, file, sourceModel, bidModel, key, ownKey, ownerId] of [
  ['guest auction', 'app/api/guest-auctions/[id]/bids/route.ts', 'guestAuction', 'guestAuctionBid', 'guestAuctionId_bidderCompanyId', 'ownBid', 'guest-owner'],
  ['spot requirement', 'app/api/spot-requirements/[id]/offers/route.ts', 'spotRequirement', 'spotOffer', 'spotRequirementId_companyId', 'ownOffer', 'viewer'],
]) {
  const source = { id: 'source', companyId: 'company-a', createdByUserId: ownerId, status: 'OPEN', awardedBidId: null, awardedOfferId: null };
  const models = {
    guestAuction: { count: async () => 0 },
    [sourceModel]: { findUnique: async () => source, count: async () => 0 },
    [bidModel]: {
      findUnique: async ({ where }) => {
        const scope = where[key];
        assert.equal(scope.guestAuctionId ?? scope.spotRequirementId, 'source');
        assert.equal(scope.bidderCompanyId ?? scope.companyId, 'company-b');
        return own;
      },
      findMany: async () => [own, rival],
    },
    review: { findMany: async () => [{ rating: 4 }] },
    guestAuctionReview: { findMany: async () => [] },
    job: { count: async () => 1 },
  };
  test(`${name} bidder sees only their own sealed price and notes`, async () => {
    const response = await handler(file, viewer('company-b', 'OWNER', 'bidder'), models).GET(request(), context);
    assert.equal(response.status, 200);
    assert.equal(response.body.privacy, 'SEALED');
    assert.equal(response.body[ownKey].amount, 250);
    const serialized = JSON.stringify(response.body);
    for (const secret of ['987.65', 'rival-private', 'company-c']) assert.equal(serialized.includes(secret), false);
  });
  test(`${name} poster can compare both bids and provider reviews`, async () => {
    const response = await handler(file, viewer('company-a', 'OWNER', ownerId), models).GET(request(), context);
    assert.equal(response.body.privacy, 'OWNER_CAN_COMPARE_ALL');
    const rows = response.body.bids ?? response.body.offers;
    assert.equal(rows.length, 2);
    assert.equal(rows[1].amount, 987.65);
    assert.equal(rows[1].company.ratingAverage, 4);
  });
  test(`${name} unrelated guest has no access to private bids`, async () => {
    assert.equal((await handler(file, viewer(null, 'OWNER', 'other-guest'), models).GET(request(), context)).status, 403);
  });
}

test('losing spot bidder receives no job link or competing offer identifier', async () => {
  const route = handler('app/api/spot-requirements/[id]/route.ts', viewer('company-b'), {
    spotRequirement: { findUnique: async () => ({ id: 'source', companyId: 'company-a', requiredFrom: now, createdAt: now, updatedAt: now, _count: { offers: 2 }, awardedOfferId: 'rival-private', job: { id: 'private-job' } }) },
    spotOffer: { findUnique: async () => own },
  });
  const response = await route.GET(request(), context);
  assert.equal(response.body.requirement.job, null);
  assert.equal('awardedOfferId' in response.body.requirement, false);
  assert.equal('offerCount' in response.body.requirement, false);
  assert.equal(JSON.stringify(response.body).includes('rival-private'), false);
});

function matches(row, where) {
  return Object.entries(where).every(([key, value]) => key === 'OR' ? value.some(part => matches(row, part)) : row[key] === value);
}
const notifications = [
  { id: 'own-company', companyId: 'company-b', recipientUserId: null },
  { id: 'own-personal', companyId: null, recipientUserId: 'viewer' },
  { id: 'other-company', companyId: 'company-c', recipientUserId: null },
  { id: 'other-person', companyId: 'company-b', recipientUserId: 'someone-else' },
].map(row => ({ ...row, createdAt: now, title: row.id, message: row.id }));
const notificationModels = {
  notification: {
    findMany: async ({ where }) => notifications.filter(row => matches(row, where)),
    findFirst: async ({ where }) => notifications.find(row => matches(row, where)) ?? null,
  },
  $queryRaw: async (strings, userId) => { assert.equal(userId, 'viewer'); return []; },
};
test('notification list excludes other companies and another individual recipient', async () => {
  const response = await handler('app/api/notifications/route.ts', viewer(), notificationModels).GET();
  assert.deepEqual(response.body.notifications.map(row => row.id), ['own-company', 'own-personal']);
  assert.equal(response.body.unreadCount, 2);
});
for (const id of ['other-company', 'other-person']) {
  test(`cannot mark ${id} notification read`, async () => {
    assert.equal((await handler('app/api/notifications/route.ts', viewer(), notificationModels).PATCH(request({ id }))).status, 404);
  });
}

const guestAwardFile = 'app/api/guest-auctions/[id]/award/route.ts';
const openGuest = { id: 'source', createdByUserId: 'guest-owner', title: 'Simulated guest job', status: 'OPEN', auctionClosesAt: new Date('2020-01-01'), awardedBidId: null };
test('guest award rejects a lost conditional claim before fee and notification writes', async () => {
  const route = handler(guestAwardFile, viewer(null, 'OWNER', 'guest-owner'), {
    guestAuction: { findUnique: async () => openGuest, updateMany: async query => {
      assert.deepEqual(query.where, { id: 'source', status: 'OPEN', awardedBidId: null });
      return { count: 0 };
    } },
    guestAuctionBid: { findFirst: async () => ({ id: 'bid', amount: '250.00', bidderCompany: { id: 'provider', name: 'Provider', verified: false } }) },
  });
  assert.equal((await route.POST(request({ bidId: 'bid' }), context)).status, 409);
});
test('guest award maps Serializable conflicts to 409', async () => {
  const route = handler(guestAwardFile, viewer(null, 'OWNER', 'guest-owner'), { $transaction: async (_fn, options) => {
    assert.equal(options.isolationLevel, 'Serializable');
    throw Object.assign(new Error('serialization conflict'), { code: 'P2034' });
  } });
  assert.equal((await route.POST(request({ bidId: 'bid' }), context)).status, 409);
});
test('guest award rejects unrelated user without writes', async () => {
  const route = handler(guestAwardFile, viewer(null, 'OWNER', 'other-guest'), { guestAuction: { findUnique: async () => openGuest } });
  assert.equal((await route.POST(request({ bidId: 'bid' }), context)).status, 403);
});
test('guest successful award and repeat create only one fee and winner notification', async () => {
  let state = { ...openGuest }; let fees = 0; let notifications = 0;
  const route = handler(guestAwardFile, viewer(null, 'OWNER', 'guest-owner'), {
    guestAuction: { findUnique: async () => state, updateMany: async ({ data }) => { state = { ...state, ...data }; return { count: 1 }; } },
    guestAuctionBid: { findFirst: async () => ({ id: 'bid', amount: '250.00', bidderCompany: { id: 'provider', name: 'Provider', verified: false } }), updateMany: async () => ({}), update: async () => ({}) },
    feeSnapshot: async input => { assert.equal(input.sourceId, 'source'); assert.equal(input.providerCompanyId, 'provider'); fees++; },
    notification: { create: async () => { notifications++; } },
  });
  assert.equal((await route.POST(request({ bidId: 'bid' }), context)).status, 200);
  assert.equal((await route.POST(request({ bidId: 'bid' }), context)).status, 409);
  assert.equal(fees, 1); assert.equal(notifications, 1);
});
for (const amount of [19.999, 19.99]) test(`guest bid precision ${amount}`, async () => {
  let writes = 0;
  const route = handler('app/api/guest-auctions/[id]/bids/route.ts', viewer(), {
    guestAuction: { findUnique: async () => ({ ...openGuest, auctionClosesAt: new Date('2099-01-01') }) },
    guestAuctionBid: { create: async ({ data }) => { writes++; return { ...data, id: 'bid', status: 'SUBMITTED', createdAt: new Date() }; } },
  });
  const result = await route.POST(request({ amount }), context);
  assert.equal(result.status, amount === 19.99 ? 201 : 400);
  assert.equal(writes, amount === 19.99 ? 1 : 0);
});

test('spot POST takes parameterized parent row lock before final recheck and insert', async () => {
  const events = [];
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async (parts, id) => {
      events.push('lock');
      assert.match(parts.join('?'), /FROM "SpotRequirement" WHERE "id" = \? FOR UPDATE/);
      assert.equal(id, 'source');
      return [{ id }];
    },
    spotRequirement: { findUnique: async () => { events.push('read'); return openSpot; } },
    spotOffer: { create: async ({ data }) => { events.push('insert'); return { ...data, id: 'bid', status: 'SUBMITTED', createdAt: now }; } },
    notification: { create: async () => { events.push('notify'); } },
  });
  assert.equal((await route.POST(request({ amount: 299 }), context)).status, 201);
  assert.deepEqual(events, ['read', 'lock', 'read', 'insert', 'notify']);
});

test('spot POST refuses an award committed after the preflight read, without writing', async () => {
  let reads = 0, writes = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => ++reads === 1 ? openSpot : { ...openSpot, status: 'AWARDED', awardedOfferId: 'winner' } },
    spotOffer: { create: async () => { writes++; return {}; } },
  });
  assert.equal((await route.POST(request({ amount: 299 }), context)).status, 409);
  assert.equal(reads, 2);
  assert.equal(writes, 0);
});

test('spot POST refuses a closing window crossed while waiting for parent lock', async () => {
  let reads = 0, writes = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => ++reads === 1 ? openSpot : { ...openSpot, offersCloseAt: new Date(0) } },
    spotOffer: { create: async () => { writes++; return {}; } },
  });
  assert.equal((await route.POST(request({ amount: 299 }), context)).status, 409);
  assert.equal(writes, 0);
});

test('spot POST refuses missing parent row under lock without creating offer', async () => {
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [],
    spotRequirement: { findUnique: async () => openSpot },
  });
  assert.equal((await route.POST(request({ amount: 299 }), context)).status, 404);
});

test('spot POST preserves own-company prohibition if ownership changes since preflight', async () => {
  let reads = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => ++reads === 1 ? openSpot : { ...openSpot, companyId: 'company-b' } },
  });
  assert.equal((await route.POST(request({ amount: 299 }), context)).status, 403);
});

test('spot POST maps duplicate and serialization conflicts to 409 without exposing errors', async () => {
  for (const code of ['P2002', 'P2034']) {
    const route = handler(spotOfferFile, viewer(), {
      spotRequirement: { findUnique: async () => openSpot },
      $transaction: async (_fn, options) => {
        assert.equal(options.isolationLevel, 'Serializable');
        throw Object.assign(new Error('synthetic internal database detail'), { code });
      },
    });
    const response = await route.POST(request({ amount: 299 }), context);
    assert.equal(response.status, 409);
    assert.equal(JSON.stringify(response.body).includes('internal database detail'), false);
  }
});

test('spot POST does not conceal unexpected database errors', async () => {
  const error = new Error('unexpected synthetic failure');
  const route = handler(spotOfferFile, viewer(), {
    spotRequirement: { findUnique: async () => openSpot },
    $transaction: async () => { throw error; },
  });
  await assert.rejects(route.POST(request({ amount: 299 }), context), candidate => candidate === error);
});

// Both mutation methods must reject malformed/unrepresentable amounts before
// entering any transaction, including values Number() previously coerced.
for (const method of ['POST', 'PATCH']) {
  for (const [label, body] of [
    ['null payload', null],
    ['array payload', []],
    ['boolean amount', { amount: true }],
    ['array amount', { amount: [250] }],
    ['object amount', { amount: {} }],
    ['scientific string', { amount: '2.5e2' }],
    ['subcent string rounded by Number', { amount: '0.290000000000000001' }],
    ['decimal storage overflow', { amount: 10000000000 }],
    ['decimal string overflow', { amount: '10000000000.00' }],
  ]) {
    test(`spot ${method} rejects ${label} before transaction`, async () => {
      const route = handler(spotOfferFile, viewer(), {
        spotRequirement: { findUnique: async () => openSpot },
        spotOffer: { findUnique: async () => ({ id: 'own-offer', status: 'SUBMITTED' }) },
        $transaction: async () => { assert.fail('invalid offer entered transaction'); },
      });
      assert.equal((await route[method](request(body), context)).status, 400);
    });
  }
  for (const [label, amount, expected] of [
    ['ordinary decimal string', ' 250.50 ', 250.5],
    ['minimum positive cent', 0.01, 0.01],
    ['maximum storage amount', '9999999999.99', 9999999999.99],
  ]) {
    test(`spot ${method} preserves ${label}`, async () => {
      const { route, writes } = writableSpot();
      const response = await route[method](request({ amount }), context);
      assert.equal(response.status, method === 'POST' ? 201 : 200);
      assert.equal(writes.length, 1);
      assert.equal(writes[0].amount, expected);
    });
  }
  test(`spot ${method} rejects malformed JSON before transaction`, async () => {
    const route = handler(spotOfferFile, viewer(), {
      spotRequirement: { findUnique: async () => openSpot },
      spotOffer: { findUnique: async () => ({ id: 'own-offer', status: 'SUBMITTED' }) },
      $transaction: async () => { assert.fail('invalid JSON entered transaction'); },
    });
    assert.equal((await route[method]({ json: async () => { throw new SyntaxError('synthetic invalid JSON'); } }, context)).status, 400);
  });
}

test('spot PATCH locks the parent before its final read and conditional offer write', async () => {
  const events = [];
  const offer = { id: 'own-offer', status: 'SUBMITTED', amount: 250, updatedAt: now };
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async (parts, id) => {
      assert.match(parts.join('?'), /FROM "SpotRequirement" WHERE "id" = \? FOR UPDATE/);
      assert.equal(id, 'source');
      events.push('lock');
      return [{ id }];
    },
    spotRequirement: { findUnique: async () => { events.push('parent'); return openSpot; } },
    spotOffer: {
      findUnique: async ({ where }) => { events.push(where.id ? 'result' : 'offer'); return offer; },
      updateMany: async ({ where, data }) => {
        assert.deepEqual(where, { id: 'own-offer', spotRequirementId: 'source', companyId: 'company-b', status: 'SUBMITTED' });
        events.push('write'); Object.assign(offer, data); return { count: 1 };
      },
    },
  });
  assert.equal((await route.PATCH(request({ amount: 299 }), context)).status, 200);
  assert.deepEqual(events, ['parent', 'offer', 'lock', 'parent', 'offer', 'write', 'result']);
});
test('spot PATCH lost parent lock returns conflict before any offer mutation', async () => {
  let reads = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [],
    spotRequirement: { findUnique: async () => { reads++; return openSpot; } },
    spotOffer: { findUnique: async () => ({ id: 'own-offer', status: 'SUBMITTED' }) },
  });
  assert.equal((await route.PATCH(request({ amount: 299 }), context)).status, 409);
  assert.equal(reads, 1);
});
test('spot PATCH rechecks existing own-company prohibition after parent lock', async () => {
  let reads = 0;
  const route = handler(spotOfferFile, viewer(), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => ++reads === 1 ? openSpot : { ...openSpot, companyId: 'company-b' } },
    spotOffer: { findUnique: async () => ({ id: 'own-offer', status: 'SUBMITTED' }) },
  });
  assert.equal((await route.PATCH(request({ amount: 299 }), context)).status, 409);
  assert.equal(reads, 2);
});

const spotAwardFile = 'app/api/spot-requirements/[id]/award/route.ts';
for (const [label, value] of [['null', null], ['array', []], ['string', 'offer'], ['number', 12], ['boolean', true]]) {
  test(`spot award rejects malformed ${label} JSON before transaction`, async () => {
    const route = handler(spotAwardFile, viewer('company-a'), {
      $transaction: async () => { throw new Error('Unexpected transaction'); },
    });
    assert.equal((await route.POST(request(value), context)).status, 400);
  });
}
test('spot award locks owned parent before reading offer and scopes its conditional claim', async () => {
  const events = [];
  const route = handler(spotAwardFile, viewer('company-a'), {
    $queryRaw: async (parts, id, companyId) => {
      assert.match(parts.join('?'), /FROM "SpotRequirement" WHERE "id" = \? AND "companyId" = \? FOR UPDATE/);
      assert.equal(id, 'source');
      assert.equal(companyId, 'company-a');
      events.push('lock');
      return [{ id }];
    },
    spotRequirement: {
      findUnique: async () => { events.push('parent'); return openSpot; },
      updateMany: async ({ where }) => {
        assert.deepEqual(where, { id: 'source', companyId: 'company-a', status: 'OPEN', awardedOfferId: null });
        events.push('claim');
        return { count: 0 };
      },
    },
    spotOffer: {
      findFirst: async () => { events.push('offer'); return { id: 'offer', companyId: 'company-b', status: 'SUBMITTED', amount: 250 }; },
      findMany: async () => { events.push('companies'); return []; },
    },
  });
  assert.equal((await route.POST(request({ offerId: 'offer', closeEarly: true }), context)).status, 409);
  assert.deepEqual(events, ['lock', 'parent', 'offer', 'companies', 'claim']);
});
for (const [label, parent, status] of [
  ['missing', null, 404],
  ['foreign', { ...openSpot, companyId: 'other' }, 403],
  ['owned but no lock', openSpot, 409],
]) {
  test(`spot award rejects ${label} parent before reading an offer or writing`, async () => {
    const route = handler(spotAwardFile, viewer('company-a'), {
      $queryRaw: async () => [],
      spotRequirement: { findUnique: async () => parent },
    });
    assert.equal((await route.POST(request({ offerId: 'offer', closeEarly: true }), context)).status, status);
  });
}
test('spot award propagates a fee snapshot failure before notifications', async () => {
  const failure = new Error('Synthetic fee snapshot failure');
  const offer = { id: 'offer', companyId: 'company-b', status: 'SUBMITTED', amount: 250, company: { name: 'Provider' } };
  const route = handler(spotAwardFile, viewer('company-a'), {
    $queryRaw: async () => [{ id: 'source' }],
    spotRequirement: { findUnique: async () => openSpot, updateMany: async () => ({ count: 1 }) },
    spotOffer: { findFirst: async () => offer, findMany: async () => [], updateMany: async () => ({ count: 1 }), update: async () => offer },
    job: { create: async () => ({ id: 'synthetic-job' }) },
    feeSnapshot: async () => { throw failure; },
  });
  await assert.rejects(route.POST(request({ offerId: 'offer', closeEarly: true }), context), error => error === failure);
});

// Actual fee selector and calculator, staged synthetic database writes (not PostgreSQL).
function spotFeeFixture(createSnapshot, rules, { existing = null, failNotification = false, failInsert = false } = {}) {
  const original = { parent: { ...openSpot }, offers: [{ id: 'offer', companyId: 'company-b', status: 'SUBMITTED', amount: 250, company: { name: 'Provider' } }, { id: 'loser', companyId: 'company-c', status: 'SUBMITTED' }], jobs: [], events: [], fees: existing ? [existing] : [], notifications: [] };
  let committed = structuredClone(original);
  const attempted = [];
  let rolledBack = false;
  const route = handler(spotAwardFile, viewer('company-a'), {
    feeSnapshot: createSnapshot,
    $transaction: async (fn, options) => {
      assert.equal(options.isolationLevel, 'Serializable');
      const state = structuredClone(committed);
      const tx = {
        $queryRaw: async () => [{ id: 'source' }],
        spotRequirement: {
          findUnique: async () => state.parent,
          updateMany: async ({ data }) => { attempted.push('parent'); Object.assign(state.parent, data); return { count: 1 }; },
        },
        spotOffer: {
          findFirst: async () => state.offers[0],
          findMany: async () => state.offers.map(({ companyId }) => ({ companyId })),
          updateMany: async ({ data }) => { attempted.push('offers'); state.offers.forEach(o => Object.assign(o, data)); return { count: 2 }; },
          update: async ({ data }) => { attempted.push('winner'); Object.assign(state.offers[0], data); return state.offers[0]; },
        },
        job: { create: async ({ data }) => { attempted.push('job', 'event'); state.jobs.push({ id: 'job', ...data }); state.events.push(data.events.create); return { id: 'job' }; } },
        feeRule: { findMany: async ({ where, take }) => {
          assert.equal(where.transactionType, 'MARKETPLACE_JOB');
          assert.equal(where.active, true);
          assert.equal(take, 2);
          const from = where.AND[0].OR[1].effectiveFrom.lte;
          const to = where.AND[1].OR[1].effectiveTo.gt;
          assert.equal(from, to);
          return rules.filter(r => r.active && r.transactionType === where.transactionType && (!r.effectiveFrom || r.effectiveFrom <= from) && (!r.effectiveTo || r.effectiveTo > to)).slice(0, take);
        } },
        transactionFee: {
          createMany: async ({ data, skipDuplicates }) => {
            attempted.push('fee'); assert.equal(skipDuplicates, true);
            if (failInsert) throw new Error('synthetic snapshot insert failure');
            if (!state.fees.some(f => f.idempotencyKey === data.idempotencyKey)) state.fees.push(data);
            return { count: 1 };
          },
          findUniqueOrThrow: async ({ where }) => {
            const fee = state.fees.find(f => f.idempotencyKey === where.idempotencyKey);
            assert.ok(fee); return fee;
          },
        },
        notification: { create: async ({ data }) => {
          attempted.push('notification'); state.notifications.push(data);
          if (failNotification && state.notifications.length === 2) throw new Error('synthetic notification failure');
          return data;
        } },
      };
      try { const result = await fn(tx); committed = state; return result; }
      catch (error) { rolledBack = true; throw error; }
    },
  });
  return { run: () => route.POST(request({ offerId: 'offer', closeEarly: true }), context), original, committed: () => committed, attempted, rolledBack: () => rolledBack };
}
const spotFeeRule = (overrides = {}) => ({ id: 'rule', code: 'FROTO_MARKETPLACE_SUCCESS', version: 1, transactionType: 'MARKETPLACE_JOB', active: true, effectiveFrom: null, effectiveTo: null, payerType: 'PROVIDER', percentageBps: 300, minimumFee: '10.00', maximumFee: '500.00', gstBps: 1000, ...overrides });
function registerSpotFeeTests(createSnapshot) {
  for (const [label, rules] of [
    ['missing', []], ['inactive', [spotFeeRule({ active: false })]],
    ['expired', [spotFeeRule({ effectiveTo: new Date(0) })]],
    ['future', [spotFeeRule({ effectiveFrom: new Date('2099-01-01') })]],
    ['wrong transaction type', [spotFeeRule({ transactionType: 'TENDER_JOB' })]],
  ]) test(`spot award rolls back every staged write for ${label} fee rule`, async () => {
    const f = spotFeeFixture(createSnapshot, rules);
    await assert.rejects(f.run(), /No applicable active fee rule/);
    assert.equal(f.rolledBack(), true);
    assert.deepEqual(f.attempted, ['parent', 'offers', 'winner', 'job', 'event']);
    assert.deepEqual(f.committed(), f.original);
  });
  for (const [label, overrides, expectedPayer, expectedFee] of [
    ['provider', {}, 'company-b', '10.00'],
    ['buyer', { payerType: 'BUYER' }, 'company-a', '10.00'],
    ['explicit zero', { percentageBps: 0, minimumFee: null, maximumFee: null }, 'company-b', '0.00'],
  ]) test(`spot award preserves valid ${label} fee rule`, async () => {
    const f = spotFeeFixture(createSnapshot, [spotFeeRule(overrides)]);
    assert.equal((await f.run()).status, 200);
    const s = f.committed();
    assert.equal(s.parent.status, 'AWARDED'); assert.equal(s.offers[0].status, 'AWARDED'); assert.equal(s.offers[1].status, 'NOT_SELECTED');
    assert.equal(s.jobs.length, 1); assert.equal(s.events.length, 1); assert.equal(s.notifications.length, 2);
    assert.equal(s.fees.length, 1); assert.equal(s.fees[0].payerCompanyId, expectedPayer);
    assert.equal(s.fees[0].feeExGst, expectedFee); assert.equal(s.fees[0].transactionType, 'MARKETPLACE_JOB');
    assert.equal(s.fees[0].sourceId, 'job'); assert.equal(s.fees[0].metadata.awardedSpotOfferId, 'offer');
    assert.equal((await f.run()).status, 409); assert.equal(f.committed().fees.length, 1);
  });
  test('spot award preserves an existing immutable snapshot', async () => {
    const oldFee = { idempotencyKey: 'MARKETPLACE_JOB:job', feeExGst: '12.34', payerCompanyId: 'company-b', metadata: { original: true } };
    const f = spotFeeFixture(createSnapshot, [spotFeeRule()], { existing: oldFee });
    assert.equal((await f.run()).status, 200);
    assert.deepEqual(f.committed().fees, [oldFee]);
  });
  for (const [label, rules, opts, error] of [
    ['duplicate fee rules', [spotFeeRule(), spotFeeRule({ id: 'other' })], {}, /Multiple active/],
    ['invalid payer', [spotFeeRule({ payerType: 'GUEST' })], {}, /must use BUYER or PROVIDER/],
    ['snapshot insert failure', [spotFeeRule()], { failInsert: true }, /synthetic snapshot insert failure/],
    ['second notification failure', [spotFeeRule()], { failNotification: true }, /synthetic notification failure/],
  ]) test(`spot award rolls back on ${label}`, async () => {
    const f = spotFeeFixture(createSnapshot, rules, opts);
    await assert.rejects(f.run(), error);
    assert.equal(f.rolledBack(), true); assert.deepEqual(f.committed(), f.original);
    assert.ok(f.attempted.includes('job')); assert.ok(f.attempted.includes('event'));
    if (opts.failNotification) assert.deepEqual(f.attempted.slice(-3), ['fee', 'notification', 'notification']);
  });
}

const spotSnapshotSource = readFileSync(fileURLToPath(new URL('./fee-snapshots.ts', import.meta.url)), 'utf8');
const spotSnapshotCode = ts.transpileModule(spotSnapshotSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const spotSnapshotModule = { exports: {} };
const spotFeeEngine = await import('./fee-engine.mjs');
new Function('require', 'module', 'exports', spotSnapshotCode)((name) => {
  if (name === '@/lib/fee-engine.mjs') return spotFeeEngine;
  throw new Error(`Unexpected import: ${name}`);
}, spotSnapshotModule, spotSnapshotModule.exports);
registerSpotFeeTests(spotSnapshotModule.exports.createJobFeeSnapshotIfApplicable);
