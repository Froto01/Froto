import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(path, "utf8");
const market = read("app/platform/page.tsx");
const layout = read("app/platform/layout.tsx");
const header = read("components/public-brand-header.tsx");
const listing = read("app/platform/listings/new/page.tsx");
const dashboard = read("app/platform/dashboard/page.tsx");
const business = read("app/platform/activity/page.tsx");
const vercel = JSON.parse(read("vercel.json"));

test("candidate preserves one original brand logo and accessible shared marketplace controls", () => {
  assert.equal(header.split('/brand/froto-logo.svg').length - 1, 1);
  assert.equal(market.includes("froto-logo.svg"), false);
  assert.equal(market.includes("<header"), false);
  assert.match(market, /id="opportunity-search"/);
  assert.match(market, /aria-pressed=/);
  assert.match(market, /Live supply chain spot market/);
});
test("candidate keeps compact rows, expiry-aware actions and private offers", () => {
  assert.match(market, /aria-label="Available transport and storage capacity"/);
  assert.match(market, /aria-label="Open transport and storage requirements"/);
  assert.match(market, /listingBiddingState/);
  assert.match(market, /Private offers/);
});
test("candidate retains business role paths, listing review/drafts and reporting pages", () => {
  assert.match(layout, /direction\.transactionSide === "Buying"/);
  assert.match(listing, /Save draft on this browser/);
  assert.match(listing, /Restore saved draft/);
  assert.match(listing, /Create similar listing/);
  assert.match(dashboard, /platform\/activity/);
  assert.match(business, /listingPage/);
});
test("candidate and reporting base explicitly disable automatic Vercel deployment", () => {
  assert.equal(vercel.git.deploymentEnabled["feature/v2-reporting-contract-20261110"], false);
  assert.equal(vercel.git.deploymentEnabled["feature/v2-integrated-preview-20261117"], false);
});

test("integrated dashboard retains one shared branding surface", () => {
  const root = read("app/layout.tsx");
  assert.equal((root.match(/<PublicBrandHeader\s*\/>/g) ?? []).length, 1);
  assert.doesNotMatch(dashboard, /<header\b|\/brand\/froto-(?:logo|mark)\.svg/);
  assert.match(dashboard, /<h1[^>]*>\{company\.name\}<\/h1>/);
  assert.match(dashboard, /href="\/platform\/activity"/);
});


test("integrated My Business uses the shared logo/header while retaining management controls", () => {
  assert.doesNotMatch(business, /<header\b|\/brand\/froto-(?:logo|mark)\.svg/);
  assert.match(business, /<h1[^>]*>\{company\.name\}<\/h1>/);
  assert.match(business, /href="\/platform\/dashboard"/);
  assert.match(business, /listingPage/);
  assert.match(business, /requirementPage/);
});


test("Dashboard capacity summary replaces capped duplicate listing rows with full management count and link", () => {
  const countQuery = 'prisma.listing.count({ where: { companyId: company.id } })';
  assert.ok(dashboard.includes(countQuery));
  assert.ok(business.includes(countQuery));
  assert.ok(dashboard.includes("{allListingCount}"));
  assert.ok(dashboard.includes('href="/platform/activity?listingView=all#listings"'));
  assert.ok(business.includes('id="listings"'));
  assert.doesNotMatch(dashboard, /companyListings|prisma\.listing\.findMany/);
  assert.ok(dashboard.includes('listingView=active#listings'));
  assert.ok(business.includes("listingPagination.take"));
});

test("Dashboard requirements summary uses the same uncapped company total as paginated My Business", () => {
  const countQuery = 'prisma.spotRequirement.count({ where: { companyId: company.id } })';
  assert.ok(dashboard.includes(countQuery));
  assert.ok(business.includes(countQuery));
  assert.ok(dashboard.includes("{allRequirementCount}"));
  assert.ok(dashboard.includes('href="/platform/activity#spot-requirements"'));
  assert.ok(business.includes('id="spot-requirements"'));
  assert.doesNotMatch(dashboard, /companySpotRequirements|prisma\.spotRequirement\.findMany/);
  assert.ok(business.includes("skip: requirementPagination.skip"));
  assert.ok(business.includes("take: requirementPagination.take"));
  assert.ok(business.includes("of {allRequirementCount} customer requirements"));
  assert.ok(business.includes('requirement.status === "OPEN" && requirement.offersCloseAt && requirement.offersCloseAt.getTime() <= activityLoadedAt ? "Offers closed" : prettyStatus(requirement.status)'));
  assert.ok(business.includes('href={`/platform/spot-requirements/${requirement.id}`}'));
});


test("Dashboard tender summaries link complete company counts to separate My Business histories", () => {
  for (const query of [
    'prisma.tender.count({ where: { companyId: company.id } })',
    'prisma.tenderResponse.count({ where: { companyId: company.id } })',
  ]) {
    assert.ok(dashboard.includes(query));
    assert.ok(business.includes(query));
  }
  assert.ok(dashboard.includes("{allTenderCount}"));
  assert.ok(dashboard.includes("{responseCount}"));
  assert.ok(dashboard.includes('href="/platform/activity#tenders"'));
  assert.ok(dashboard.includes('href="/platform/activity#awards"'));
  assert.ok(dashboard.includes('href="/platform#tenders"'));
  assert.ok(!dashboard.includes("companyTenders"));
  assert.ok(!dashboard.includes("prisma.tender.findMany"));
  assert.ok(!dashboard.includes("dashboardLoadedAt"));
  assert.ok(business.includes('id="tenders"'));
  assert.ok(business.includes('id="awards"'));
  assert.ok(business.includes("of {allTenderCount} tenders"));
  assert.ok(business.includes("of {allResponseCount} tender responses"));
  assert.ok(business.includes("take: tenderPagination.take"));
  assert.ok(business.includes("take: responsePagination.take"));
  assert.ok(business.includes('href={`/platform/tenders/${tender.id}`}'));
  assert.ok(business.includes('href={`/platform/tenders/${response.tenderId}`}'));
});


test("Dashboard job-volume chart reuses the uncapped company-scoped Job count results", () => {
  const volume = read("components/dashboard-job-volume.tsx");
  assert.ok(dashboard.includes('import DashboardJobVolume from "@/components/dashboard-job-volume"'));
  assert.ok(dashboard.includes("<DashboardJobVolume unfinished={unfinishedJobCount} completed={completedJobCount} />"));
  assert.ok(dashboard.includes("prisma.job.count({ where: jobCountFilters.unfinished })"));
  assert.ok(dashboard.includes("prisma.job.count({ where: jobCountFilters.completed })"));
  assert.ok(volume.includes("Cancelled jobs and guest auctions are excluded"));
  assert.ok(volume.includes("not a completion rate, action count or payment measure"));
  assert.ok(volume.includes("Job counts unavailable."));
  assert.doesNotMatch(volume, /prisma|job\.amount|feeIncGst|paidAmount/);
});


test("Dashboard job cards drill down to matching company-scoped paginated Job records", () => {
  for (const view of ["unfinished", "provider", "completed"]) assert.ok(dashboard.includes(`/platform/activity?jobView=${view}#transactions`));
  assert.ok(business.includes("buildDashboardJobCountFilters(company.id)"));
  assert.ok(business.includes('jobView === "unfinished" ? jobFilters.unfinished : jobView === "provider" ? jobFilters.providerJobs : jobView === "completed" ? jobFilters.completed : null'));
  assert.ok(business.includes("prisma.job.count({ where: selectedJobFilter })"));
  assert.ok(business.includes("where: selectedJobFilter,"));
  assert.ok(business.includes("skip: jobPagination.skip"));
  assert.ok(business.includes("take: jobPagination.take"));
  assert.ok(business.includes("of {filteredJobCount} matching jobs"));
  assert.ok(business.includes("Guest auctions are excluded."));
  assert.ok(business.includes('jobView !== "history" ? <>'));
  assert.ok(business.includes("Recent history (up to 100 jobs and 100 guest auctions)"));
  assert.ok(business.includes("jobPage=\${jobPagination.page + 1}#transactions"));
  assert.ok(business.includes("jobPage=\${jobPagination.page - 1}#transactions"));
  const otherLinks = business.split("\n").filter(line => line.includes("/platform/activity?bidPage=") || line.includes("/platform/activity?openBidListingPage="));
  assert.equal(otherLinks.length, 16);
  for (const line of otherLinks) assert.ok(line.includes("jobView=${jobView}&jobPage=${jobPagination.page}"));
});


test("Job-volume graph links to the same filtered My Business views as Dashboard counts", () => {
  const volume = read("components/dashboard-job-volume.tsx");
  for (const view of ["unfinished", "completed"]) {
    const href = `/platform/activity?jobView=${view}#transactions`;
    assert.ok(volume.includes(href));
    assert.ok(dashboard.includes(href));
    assert.ok(business.includes(`jobView === "${view}"`));
  }
  assert.ok(volume.includes("href={row.href}"));
  assert.ok(volume.includes("aria-label={"));
  assert.ok(volume.includes("focus-visible:outline-2"));
  assert.ok(volume.includes("row.value.toLocaleString"));
  assert.doesNotMatch(volume, /prisma|feeIncGst|paidAmount/);
});


test("completion requests use one shared display-only predicate and paginated drill-down", () => {
  for (const source of [dashboard, business]) assert.ok(source.includes("buildCompletionRequestFilter(company.id, membership.role)"));
  assert.ok(dashboard.includes("completionRequestFilter ? prisma.job.count({ where: completionRequestFilter }) : Promise.resolve(null)"));
  assert.ok(dashboard.includes("completionRequestCount !== null"));
  assert.ok(dashboard.includes('href="/platform/activity?jobView=completion#transactions"'));
  assert.ok(business.includes('requestedJobView === "completion" && completionRequestFilter'));
  assert.ok(business.includes('jobView === "completion" ? completionRequestFilter'));
  assert.ok(business.includes('completionRequestFilter ? [{ view: "completion"'));
  assert.ok(business.includes("The completion request view is not available for your current company role"));
  assert.ok(business.includes("where: selectedJobFilter,"));
});


test("Dashboard replaces duplicated capped job rows with the complete company job history link", () => {
  assert.ok(dashboard.includes("prisma.job.count({ where: jobCountFilters.all })"));
  assert.ok(dashboard.includes("{allJobCount}"));
  assert.ok(dashboard.includes('href="/platform/activity?jobView=all#transactions"'));
  assert.doesNotMatch(dashboard, /prisma\.job\.findMany|jobs\.length|jobs\.map\(/);
  assert.ok(dashboard.includes("prisma.jobEvent.findMany"));
  assert.ok(dashboard.includes('title="Recent job activity"'));
  assert.ok(business.includes('requestedJobView === "all"'));
  assert.ok(business.includes('jobView === "all" ? jobFilters.all'));
  assert.ok(business.includes('{ view: "all", label: "All company jobs" }'));
  assert.ok(business.includes("prisma.job.count({ where: selectedJobFilter })"));
  assert.ok(business.includes("where: selectedJobFilter,"));
  assert.ok(business.includes("skip: jobPagination.skip"));
  assert.ok(business.includes("take: jobPagination.take"));
  assert.ok(business.includes('href={`/platform/jobs/${job.id}`}'));
  assert.ok(business.includes("Recent history (up to 100 jobs and 100 guest auctions)"));
  assert.ok(business.includes("guestAuctions.map"));
});
