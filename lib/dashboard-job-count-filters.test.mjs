import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCompletionRequestFilter, buildDashboardJobCountFilters, buildOpenBidListingCountFilter } from "./dashboard-job-count-filters.ts";

const filters = (id = "company-a") => buildDashboardJobCountFilters(id);
const job = (id, buyer, provider, status = "AWARDED") => ({ id, buyerCompanyId: buyer, providerCompanyId: provider, status });
// Synthetic predicate checks filter intent; not a database, auth or UI integration test.
function matches(record, where) {
  const side = where.OR
    ? where.OR.some((part) => Object.entries(part).every(([key, value]) => record[key] === value))
    : Object.entries(where).filter(([key]) => key !== "status").every(([key, value]) => record[key] === value);
  if (!side) return false;
  if (typeof where.status === "string") return record.status === where.status;
  if (where.status?.notIn?.includes(record.status)) return false;
  if (where.status?.not === record.status) return false;
  return true;
}

test("requires an explicit company and never widens to all tenants", () => {
  assert.throws(() => filters(" "), /company ID/);
  const query = filters();
  assert.deepEqual(query.unfinished.OR, [
    { buyerCompanyId: "company-a" }, { providerCompanyId: "company-a" },
  ]);
  assert.deepEqual(query.providerJobs.providerCompanyId, "company-a");
});

test("unfinished excludes both completed and cancelled, unlike not COMPLETED", () => {
  const jobs = [
    job("active", "company-a", "other", "IN_PROGRESS"),
    job("award", "other", "company-a"),
    job("complete", "company-a", "other", "COMPLETED"),
    job("cancel", "company-a", "other", "CANCELLED"),
    job("foreign", "other", "third"),
  ];
  assert.deepEqual(jobs.filter((j) => matches(j, filters().unfinished)).map((j) => j.id), ["active", "award"]);
});

test("provider job count cannot accidentally count buyer-only jobs", () => {
  const jobs = [
    job("buyer", "company-a", "other"),
    job("provider", "other", "company-a"),
    job("complete-provider", "other", "company-a", "COMPLETED"),
    job("cancel-provider", "other", "company-a", "CANCELLED"),
    job("foreign", "other", "third"),
  ];
  assert.deepEqual(jobs.filter((j) => matches(j, filters().providerJobs)).map((j) => j.id), ["provider", "complete-provider"]);
});

test("a dual-sided job is one record, and completed counts both participating sides", () => {
  const jobs = [
    job("dual", "company-a", "company-a", "COMPLETED"),
    job("provider", "other", "company-a", "COMPLETED"),
    job("foreign", "other", "third", "COMPLETED"),
  ];
  assert.equal(jobs.filter((j) => matches(j, filters().completed)).length, 2);
  assert.equal(jobs.filter((j) => matches(j, filters().providerJobs)).length, 2);
});

test("dashboard queries use the same company-scoped filters and accurate labels", () => {
  const source = readFileSync(new URL("../app/platform/dashboard/page.tsx", import.meta.url), "utf8");
  assert.match(source, /buildDashboardJobCountFilters\(company\.id\)/);
  assert.match(source, /prisma\.job\.count\(\{ where: jobCountFilters\.unfinished \}\)/);
  assert.match(source, /prisma\.job\.count\(\{ where: jobCountFilters\.providerJobs \}\)/);
  assert.match(source, /prisma\.job\.count\(\{ where: jobCountFilters\.completed \}\)/);
  assert.match(source, /label: "Provider jobs"/);
  assert.doesNotMatch(source, /label: "Jobs won"/);
});

const openSnapshot = new Date("2026-11-12T00:00:00.000Z");

test("open bid listing rule is scoped, distinct per listing, and time-aware", () => {
  assert.deepEqual(buildOpenBidListingCountFilter("company-a", openSnapshot), {
    status: "ACTIVE",
    awardedBidId: null,
    OR: [{ biddingClosesAt: null }, { biddingClosesAt: { gt: openSnapshot } }],
    bids: { some: { bidderCompanyId: "company-a" } },
  });
});

test("open bid listing rule rejects missing tenant or invalid snapshot", () => {
  assert.throws(() => buildOpenBidListingCountFilter("", openSnapshot), /company ID/);
  assert.throws(() => buildOpenBidListingCountFilter("company-a", new Date("invalid")), /snapshot/);
});

test("synthetic open listing matrix: repeat bids count once, expiry boundary excludes closed", () => {
  const query = buildOpenBidListingCountFilter("company-a", openSnapshot);
  const listings = [
    { id: "open", status: "ACTIVE", awardedBidId: null, biddingClosesAt: new Date("2026-11-12T00:01:00Z"), bids: ["company-a", "company-a"] },
    { id: "no-deadline", status: "ACTIVE", awardedBidId: null, biddingClosesAt: null, bids: ["company-a"] },
    { id: "at-boundary", status: "ACTIVE", awardedBidId: null, biddingClosesAt: openSnapshot, bids: ["company-a"] },
    { id: "past", status: "ACTIVE", awardedBidId: null, biddingClosesAt: new Date("2026-11-11T23:59:59Z"), bids: ["company-a"] },
    { id: "awarded", status: "ACTIVE", awardedBidId: "bid-1", biddingClosesAt: null, bids: ["company-a"] },
    { id: "paused", status: "PAUSED", awardedBidId: null, biddingClosesAt: null, bids: ["company-a"] },
    { id: "other-company", status: "ACTIVE", awardedBidId: null, biddingClosesAt: null, bids: ["company-b"] },
  ];
  const matching = listings.filter((listing) =>
    listing.status === query.status &&
    listing.awardedBidId === query.awardedBidId &&
    (listing.biddingClosesAt === null || listing.biddingClosesAt > query.OR[1].biddingClosesAt.gt) &&
    listing.bids.includes(query.bids.some.bidderCompanyId)
  );
  assert.deepEqual(matching.map(({ id }) => id), ["open", "no-deadline"]);
});

test("Dashboard and My Business use the same uncapped listing-count source", () => {
  const dashboard = readFileSync(new URL("../app/platform/dashboard/page.tsx", import.meta.url), "utf8");
  const activity = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  assert.match(dashboard, /buildOpenBidListingCountFilter\(company\.id, new Date\(\)\)/);
  assert.match(dashboard, /prisma\.listing\.count\(\{ where: openBidListingFilter \}\)/);
  assert.match(activity, /const openBidListingFilter = buildOpenBidListingCountFilter\(company\.id, new Date\(\)\)/);
  assert.match(activity, /prisma\.listing\.count\(\{ where: openBidListingFilter \}\)/);
  assert.match(dashboard, /label: "Open listings bid on"/);
  assert.match(activity, /Open listings bid on/);
  assert.doesNotMatch(activity, /const activeBidListings = new Set/);
});

test("My Business uncapped listing and tender totals use the selected company", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  assert.match(source, /prisma\.listing\.count\(\{ where: \{ companyId: company\.id \} \}\)/);
  assert.match(source, /prisma\.tender\.count\(\{ where: \{ companyId: company\.id \} \}\)/);
  assert.match(source, /\{allListingCount\}<\/p>/);
  assert.match(source, /\{allTenderCount\}<\/p>/);
  assert.doesNotMatch(source, />All listings<\/p>[^\n]*\{listings\.length\}/);
  assert.doesNotMatch(source, />My tenders<\/p>[^\n]*\{tenders\.length\}/);
});

test("My Business paginates both listings and tenders from complete company-scoped totals", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  assert.match(source, /filteredListingCount/);
  assert.match(source, /listingPagination\.take/);
  assert.match(source, /tenderPagination\.take/);
  assert.match(source, /tenderPagination = listingPage\(tenderPageParam, allTenderCount\)/);
  assert.match(source, /aria-label="My Tenders pagination"/);
  assert.doesNotMatch(source, /Search and pagination for older records are not available yet/);
});


test("completion request projection is provider-side and only for existing eligible roles", () => {
  const expected = {
    providerCompanyId: "company-a", buyerCompanyId: { not: "company-a" }, status: "DELIVERED",
    OR: [{ listingId: { not: null } }, { tenderId: { not: null } }, { spotRequirementId: { not: null } }],
  };
  for (const role of ["OWNER", "ADMIN", "MANAGER", "DISPATCHER", "WAREHOUSE"]) {
    assert.deepEqual(buildCompletionRequestFilter("company-a", role), expected);
  }
  for (const role of ["STAFF", "VIEWER", "", "UNKNOWN"]) assert.equal(buildCompletionRequestFilter("company-a", role), null);
  assert.throws(() => buildCompletionRequestFilter("", "OWNER"), /company ID/);
});

test("completion request predicate excludes buyer-only, foreign, dual-sided, orphan and non-delivered jobs", () => {
  const q = buildCompletionRequestFilter("company-a", "MANAGER");
  const make = (id, buyer, provider, status, source = "listingId") => ({
    id, buyerCompanyId: buyer, providerCompanyId: provider, status,
    listingId: null, tenderId: null, spotRequirementId: null, ...(source ? { [source]: "source" } : {}),
  });
  const fixtures = [
    make("listing", "b", "company-a", "DELIVERED"), make("tender", "b", "company-a", "DELIVERED", "tenderId"),
    make("spot", "b", "company-a", "DELIVERED", "spotRequirementId"),
    make("buyer", "company-a", "b", "DELIVERED"), make("foreign", "b", "c", "DELIVERED"),
    make("dual", "company-a", "company-a", "DELIVERED"), make("orphan", "b", "company-a", "DELIVERED", null),
    ...["AWARDED", "ACCEPTED", "IN_PROGRESS", "COMPLETED", "CANCELLED", "UNKNOWN"].map(status => make(status, "b", "company-a", status)),
  ];
  const matching = fixtures.filter(j => j.providerCompanyId === q.providerCompanyId && j.buyerCompanyId !== q.buyerCompanyId.not && j.status === q.status && q.OR.some(clause => Object.keys(clause).every(key => j[key] !== clause[key].not)));
  assert.deepEqual(matching.map(j => j.id), ["listing", "tender", "spot"]);
});

test("completion projection stays aligned with existing job detail and mutation rules", () => {
  const status = readFileSync(new URL("../app/api/jobs/[id]/status/route.ts", import.meta.url), "utf8");
  const detail = readFileSync(new URL("../app/platform/jobs/[id]/page.tsx", import.meta.url), "utf8");
  const roles = status.split("const PROVIDER_ACTION_ROLES = new Set([")[1].split("]);")[0].match(/"[A-Z_]+"/g).map(role => JSON.parse(role));
  assert.deepEqual(roles, ["OWNER", "ADMIN", "MANAGER", "DISPATCHER", "WAREHOUSE"]);
  assert.ok(status.includes('{ from: "DELIVERED", to: "COMPLETED", actor: "PROVIDER" }'));
  assert.ok(detail.includes('job.status === "DELIVERED" && job.viewerSide === "PROVIDER"'));
});


test("all company jobs includes both sides, cancelled and unknown statuses, without duplicate or foreign records", () => {
  const fixtures = [
    job("buyer", "company-a", "other"),
    job("provider", "other", "company-a", "COMPLETED"),
    job("dual", "company-a", "company-a", "CANCELLED"),
    job("unknown", "other", "company-a", "UNKNOWN"),
    job("foreign", "other", "third"),
  ];
  assert.deepEqual(fixtures.filter(j => matches(j, filters().all)).map(j => j.id), ["buyer", "provider", "dual", "unknown"]);
  assert.deepEqual(filters().all, { OR: [{ buyerCompanyId: "company-a" }, { providerCompanyId: "company-a" }] });
});
