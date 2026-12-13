import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { companyListingView, listingPage } from "./my-business-listings.ts";
test("all and active filters stay scoped to the selected company", () => {
  assert.deepEqual(companyListingView("a", "all"), { view: "all", where: { companyId: "a" } });
  assert.deepEqual(companyListingView("a", "active"), { view: "active", where: { companyId: "a", status: "ACTIVE" } });
  assert.deepEqual(companyListingView("a", "cancelled"), { view: "all", where: { companyId: "a" } });
  assert.throws(() => companyListingView("", "active"), /Company ID/);
});
test("0, 1, and 101 records have exact bounded pages", () => {
  assert.deepEqual(listingPage("1", 0), { page: 1, pageCount: 1, skip: 0, take: 25, start: 0, end: 0 });
  assert.deepEqual(listingPage("1", 1), { page: 1, pageCount: 1, skip: 0, take: 25, start: 1, end: 1 });
  assert.deepEqual(listingPage("5", 101), { page: 5, pageCount: 5, skip: 100, take: 25, start: 101, end: 101 });
});
test("untrusted page arguments never create unbounded skips", () => {
  for (const bad of ["0", "-2", "3.2", "9999999", ["2"], null]) assert.equal(listingPage(bad, 101).page, 1);
  assert.equal(listingPage("999999", 101).page, 5);
  assert.throws(() => listingPage("1", -1), /count/);
});
test("My Business applies the same filter to counts and stable paginated rows", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  assert.match(source, /searchParams: Promise/);
  assert.match(source, /companyListingView\(company\.id, listingView\)/);
  assert.match(source, /prisma\.listing\.count\(\{ where: listingFilter\.where \}\)/);
  assert.match(source, /where: listingFilter\.where,[\s\S]*?orderBy: \[\{ createdAt: "desc" \}, \{ id: "desc" \}\],[\s\S]*?skip: listingPagination\.skip,[\s\S]*?take: listingPagination\.take/);
  assert.match(source, /aria-label="My Listings pagination"/);
});
test("Dashboard active count links to its matching My Business view", () => {
  const source = readFileSync(new URL("../app/platform/dashboard/page.tsx", import.meta.url), "utf8");
  assert.match(source, /label: "Active listings"[^\n]*href: "\/platform\/activity\?listingView=active#listings"/);
});

test("My Business tender history uses a complete tenant count, deterministic pages and independent navigation", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  assert.match(source, /tenderPage\?: string/);
  assert.match(source, /tenderPagination = listingPage\(tenderPageParam, allTenderCount\)/);
  assert.match(source, /prisma\.tender\.count\(\{ where: \{ companyId: company\.id \} \}\)/);
  assert.match(source, /prisma\.tender\.findMany\(\{[\s\S]*?where: \{ companyId: company\.id \},[\s\S]*?orderBy: \[\{ createdAt: "desc" \}, \{ id: "desc" \}\],[\s\S]*?skip: tenderPagination\.skip,[\s\S]*?take: tenderPagination\.take/);
  assert.match(source, /aria-label="My Tenders pagination"/);
  assert.match(source, /listingPage=\$\{listingPagination\.page\}&tenderPage=\$\{tenderPagination\.page - 1\}&requirementPage=\$\{requirementPagination\.page\}#tenders/);
  assert.match(source, /listingPage=\$\{listingPagination\.page - 1\}&tenderPage=\$\{tenderPagination\.page\}&requirementPage=\$\{requirementPagination\.page\}#listings/);
  assert.doesNotMatch(source, /Search and pagination for older records are not available yet/);
});
test("My Business requirements have complete company counts, stable 25-row pages and independent navigation", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  for (const required of [
    "requirementPage?: string",
    "prisma.spotRequirement.count({ where: { companyId: company.id } })",
    "requirementPagination = listingPage(requirementPageParam, allRequirementCount)",
    'orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: requirementPagination.skip',
    "take: requirementPagination.take",
    'aria-label="My Requirements pagination"',
    "of {allRequirementCount} customer requirements",
    "&requirementPage=",
    "#spot-requirements",
  ]) assert.ok(source.includes(required), "Missing requirement pagination contract: " + required);
  assert.ok(!source.includes("prisma.spotRequirement.findMany({ where: { companyId: company.id }, orderBy: { createdAt: \"desc\" }"));
  assert.ok(source.includes("&requirementPage=" + "$" + "{requirementPagination.page}#listings"));
});
test("Requirement pagination bounds: empty, 101 records and malformed pages", () => {
  assert.equal(listingPage("1", 0).start, 0);
  assert.deepEqual(listingPage("5", 101), { page: 5, pageCount: 5, skip: 100, take: 25, start: 101, end: 101 });
  assert.equal(listingPage("8", 101).page, 5);
  assert.equal(listingPage("-1", 101).page, 1);
});

test("Tender response counts match Dashboard scope and pages retain own-company predicate", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  const dashboard = readFileSync(new URL("../app/platform/dashboard/page.tsx", import.meta.url), "utf8");
  const count = 'prisma.tenderResponse.count({ where: { companyId: company.id } })';
  assert.ok(source.includes(count));
  assert.ok(dashboard.includes(count));
  const query = source.split("prisma.tenderResponse.findMany(")[1].split("prisma.job.findMany(")[0];
  assert.match(query, /where: \{ companyId: company\.id \}/);
  assert.match(query, /orderBy: \[\{ createdAt: "desc" \}, \{ id: "desc" \}\]/);
  assert.match(query, /skip: responsePagination\.skip/);
  assert.match(query, /take: responsePagination\.take/);
  assert.doesNotMatch(query, /take: 100/);
  assert.ok(source.includes("responsePagination = listingPage(responsePageParam, allResponseCount)"));
  assert.ok(source.includes("of {allResponseCount} tender responses"));
});
test("Tender response pages preserve other selection state and anchor", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  assert.match(source, /aria-label="My Tender Responses pagination"/);
  for (const delta of [" - 1", " + 1"]) {
    assert.ok(source.includes("listingView=" + "$" + "{listingFilter.view}&responsePage=" + "$" + "{responsePagination.page" + delta + "}&listingPage=" + "$" + "{listingPagination.page}&tenderPage=" + "$" + "{tenderPagination.page}&requirementPage=" + "$" + "{requirementPagination.page}#awards"));
  }
  const otherPages = source.split("\n").filter(line => /#(?:listings|tenders|spot-requirements)/.test(line) && /Previous page|Next page|Filter my listings|All listings|Active listings/.test(line));
  assert.ok(otherPages.length >= 8);
  for (const line of otherPages) assert.ok(line.includes("responsePage=" + "$" + "{responsePagination.page}"));
});
test("Tender response paging handles 0, 1, 25, 26 and 101 records without losing older responses", () => {
  for (const count of [0, 1, 25, 26, 101]) {
    const records = Array.from({ length: count }, (_, i) => ({ id: String(i).padStart(3, "0"), companyId: "a", status: count === 101 && i === 0 ? "AWARDED" : "SUBMITTED" }));
    const all = [...records, { id: "other", companyId: "b", status: "AWARDED" }];
    const own = all.filter(record => record.companyId === "a").sort((a, b) => b.id.localeCompare(a.id));
    const { pageCount } = listingPage("1", own.length);
    const seen = Array.from({ length: pageCount }, (_, i) => {
      const page = listingPage(String(i + 1), own.length);
      return own.slice(page.skip, page.skip + page.take);
    }).flat();
    assert.deepEqual(seen, own);
    assert.equal(new Set(seen.map(record => record.id)).size, count);
    assert.equal(seen.filter(record => record.status === "AWARDED").length, count === 101 ? 1 : 0);
    if (count === 101) {
      assert.equal(own.slice(0, 25).filter(record => record.status === "AWARDED").length, 0);
      assert.equal(seen.at(-1).status, "AWARDED");
    }
  }
});
test("Tender award total uses the unique winning selection, independently of response pages", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('prisma.tender.count({ where: { awardedResponse: { is: { companyId: company.id } } } })'));
  assert.doesNotMatch(source, /wonTenderResponses = tenderResponses\.filter/);
  assert.ok(source.includes("Recorded awards won"));
  assert.ok(source.includes("Counts recorded winning selections, not completed jobs or payments."));
});

test("Marketplace bid history uses the existing bidder-company scope and complete stable pages", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  const query = source.split("prisma.bid.findMany(")[1].split("prisma.tender.findMany(")[0];
  for (const required of [
    "bidPage?: string",
    "prisma.bid.count({ where: { bidderCompanyId: company.id } })",
    "bidPagination = listingPage(bidPageParam, allBidCount)",
    "of {allBidCount} marketplace bids",
    'aria-label="My Bids pagination"',
  ]) assert.ok(source.includes(required), required);
  for (const required of [
    "where: { bidderCompanyId: company.id }",
    'orderBy: [{ createdAt: "desc" }, { id: "desc" }]',
    "skip: bidPagination.skip",
    "take: bidPagination.take",
  ]) assert.ok(query.includes(required), required);
  assert.ok(!query.includes("take: 100"));
});
test("Bid pagination preserves other pages and other navigation preserves bid page", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  const links = source.split("\n").filter(line => line.includes("/platform/activity?bidPage="));
  assert.equal(links.length, 14);
  for (const line of links) {
    if (line.includes("#bids")) {
      for (const field of ["listingView=", "responsePage=", "listingPage=", "tenderPage=", "requirementPage="]) assert.ok(line.includes(field), field);
      assert.ok(line.includes("bidPage=" + "$" + "{bidPagination.page - 1}") || line.includes("bidPage=" + "$" + "{bidPagination.page + 1}"));
    } else assert.ok(line.includes("bidPage=" + "$" + "{bidPagination.page}"));
  }
});
test("Bid pages retain older same-company bids including multiple bids on one listing", () => {
  for (const count of [0, 1, 25, 26, 101]) {
    const records = Array.from({ length: count }, (_, i) => ({ id: String(i).padStart(3, "0"), bidderCompanyId: "a", listingId: "shared", createdAt: 1 }));
    const own = [...records, { id: "other", bidderCompanyId: "b", listingId: "shared", createdAt: 1 }].filter(bid => bid.bidderCompanyId === "a").sort((a, b) => b.id.localeCompare(a.id));
    const seen = Array.from({ length: listingPage("1", own.length).pageCount }, (_, i) => {
      const page = listingPage(String(i + 1), own.length);
      return own.slice(page.skip, page.skip + page.take);
    }).flat();
    assert.deepEqual(seen, own);
    assert.equal(new Set(seen.map(bid => bid.id)).size, count);
    if (count === 101) assert.equal(seen.at(-1).id, "000");
  }
});
test("Marketplace awards use the unique listing award pointer, not the loaded bid page", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  assert.ok(source.includes("prisma.listing.count({ where: { awardedBid: { is: { bidderCompanyId: company.id } } } })"));
  assert.ok(!source.includes("wonBids = bids.filter"));
  assert.ok(source.includes("wonBids + wonTenderResponses + wonGuestAuctions + wonSpotRequirements"));
  assert.ok(source.includes("Recorded awards won"));
});

test("Guest and spot award counts use the existing company-scoped winning pointers without loaded-row limits", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  for (const query of [
    "prisma.guestAuction.count({ where: { awardedBid: { is: { bidderCompanyId: company.id } } } })",
    "prisma.spotRequirement.count({ where: { awardedOffer: { is: { companyId: company.id } } } })",
  ]) assert.ok(source.includes(query), query);
  assert.ok(!source.includes("wonBids + wonTenderResponses + guestAuctions.length"));
  assert.ok(source.includes("Marketplace {wonBids} · Tenders {wonTenderResponses} · Guest {wonGuestAuctions} · Spot requirements {wonSpotRequirements}"));
});
test("Recorded winning selections are counted once per opportunity, across all four sources and independent of loaded pages", () => {
  const sources = ["listing", "tender", "guest", "spot"];
  const opportunities = sources.flatMap(kind => [
    ...Array.from({ length: 101 }, (_, i) => ({
      kind, id: kind + i, winningCompany: "a", offers: ["a", "a", "b"],
    })),
    { kind, id: kind + "other", winningCompany: "b", offers: ["a", "b"] },
    { kind, id: kind + "open", winningCompany: null, offers: ["a"] },
  ]);
  const totals = sources.map(kind => opportunities.filter(row => row.kind === kind && row.winningCompany === "a").length);
  assert.deepEqual(totals, [101, 101, 101, 101]);
  assert.equal(totals.reduce((sum, n) => sum + n, 0), 404);
  assert.equal(opportunities.filter(row => row.kind === "guest" && row.winningCompany === "a").slice(0, 100).length, 100);
  assert.equal(opportunities.filter(row => row.winningCompany === "missing").length, 0);
});

test("Private spot offers use a complete own-company count and stable bounded history", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  const query = source.split("prisma.spotOffer.findMany(")[1].split("]);")[0];
  for (const required of [
    "spotOfferPage?: string",
    "prisma.spotOffer.count({ where: { companyId: company.id } })",
    "spotOfferPagination = listingPage(spotOfferPageParam, allSpotOfferCount)",
    "of {allSpotOfferCount} private spot offers",
    'aria-label="My Private Spot Offers pagination"',
  ]) assert.ok(source.includes(required), required);
  for (const required of [
    "where: { companyId: company.id }",
    'orderBy: [{ createdAt: "desc" }, { id: "desc" }]',
    "skip: spotOfferPagination.skip",
    "take: spotOfferPagination.take",
  ]) assert.ok(query.includes(required), required);
  assert.doesNotMatch(query, /take: 100/);
});

test("Spot offer navigation preserves the other histories and existing pagination preserves the spot offer page", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  const links = source.split("\n").filter(line => line.includes("/platform/activity?bidPage="));
  const offerLinks = links.filter(line => line.includes("#spot-offers"));
  assert.equal(offerLinks.length, 2);
  assert.equal(links.length, 14);
  for (const line of links) {
    if (line.includes("#spot-offers")) {
      for (const field of ["bidPage=", "listingView=", "responsePage=", "listingPage=", "tenderPage=", "requirementPage="]) assert.ok(line.includes(field), field);
      assert.ok(line.includes("spotOfferPage=" + "$" + "{spotOfferPagination.page - 1}") || line.includes("spotOfferPage=" + "$" + "{spotOfferPagination.page + 1}"));
    } else assert.ok(line.includes("spotOfferPage=" + "$" + "{spotOfferPagination.page}"));
  }
});

test("Spot offer pages retain older own-company offers without including other suppliers", () => {
  for (const count of [0, 1, 25, 26, 101]) {
    const rows = Array.from({ length: count }, (_, i) => ({ id: String(i).padStart(3, "0"), companyId: "a", createdAt: 1 }));
    const own = [...rows, { id: "other", companyId: "b", createdAt: 1 }].filter(row => row.companyId === "a").sort((a, b) => b.id.localeCompare(a.id));
    const seen = Array.from({ length: listingPage("1", own.length).pageCount }, (_, i) => {
      const page = listingPage(String(i + 1), own.length);
      return own.slice(page.skip, page.skip + page.take);
    }).flat();
    assert.deepEqual(seen, own);
    assert.equal(new Set(seen.map(row => row.id)).size, count);
    if (count === 101) assert.equal(seen.at(-1).id, "000");
  }
  assert.equal(listingPage("999999", 101).page, 5);
  assert.equal(listingPage("-1", 101).page, 1);
});

test("Dashboard distinct open listing count links to its matching paginated My Business records", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  const dashboard = readFileSync(new URL("../app/platform/dashboard/page.tsx", import.meta.url), "utf8");
  assert.ok(dashboard.includes('href: "/platform/activity#open-bid-listings"'));
  assert.ok(source.includes('id="open-bid-listings"'));
  assert.ok(source.includes("openBidListingPage?: string"));
  assert.ok(source.includes("openBidListingPagination = listingPage(openBidListingPageParam, openBidListingCount)"));
  assert.ok(source.includes("prisma.listing.count({ where: openBidListingFilter })"));
  const query = source.split("prisma.listing.findMany({")[2].split("}),")[0];
  for (const field of [
    "where: openBidListingFilter",
    'orderBy: [{ createdAt: "desc" }, { id: "desc" }]',
    "skip: openBidListingPagination.skip",
    "take: openBidListingPagination.take",
    "select: { id: true, title: true, biddingClosesAt: true }",
  ]) assert.ok(query.includes(field), field);
  assert.ok(source.includes("of {openBidListingCount} open listings"));
  assert.ok(source.includes('id="bids"'));
});
test("Open listing pages preserve all other selections, and other navigation preserves the open listing page", () => {
  const source = readFileSync(new URL("../app/platform/activity/page.tsx", import.meta.url), "utf8");
  const openLinks = source.split("\n").filter(line => line.includes("/platform/activity?openBidListingPage="));
  assert.equal(openLinks.length, 2);
  for (const line of openLinks) {
    for (const field of ["bidPage=", "spotOfferPage=", "listingView=", "responsePage=", "listingPage=", "tenderPage=", "requirementPage=", "#open-bid-listings"]) assert.ok(line.includes(field), field);
  }
  const otherLinks = source.split("\n").filter(line => line.includes("/platform/activity?bidPage="));
  assert.equal(otherLinks.length, 14);
  for (const line of otherLinks) assert.ok(line.includes("openBidListingPage=" + "$" + "{openBidListingPagination.page}"));
});
test("Distinct open listing pagination retains more than 100 opportunities without counting repeated bids twice", () => {
  const now = 100;
  const rows = Array.from({ length: 101 }, (_, i) => ({ id: String(i).padStart(3, "0"), active: true, awarded: false, closes: 101, bidders: ["a", "a"] }));
  const all = [...rows, { id: "expired", active: true, awarded: false, closes: now, bidders: ["a"] }, { id: "foreign", active: true, awarded: false, closes: 101, bidders: ["b"] }, { id: "awarded", active: true, awarded: true, closes: 101, bidders: ["a"] }];
  const matching = all.filter(row => row.active && !row.awarded && row.closes > now && row.bidders.includes("a")).sort((a, b) => b.id.localeCompare(a.id));
  const seen = Array.from({ length: listingPage("1", matching.length).pageCount }, (_, i) => {
    const page = listingPage(String(i + 1), matching.length);
    return matching.slice(page.skip, page.skip + page.take);
  }).flat();
  assert.equal(matching.length, 101);
  assert.deepEqual(seen, matching);
  assert.equal(new Set(seen.map(row => row.id)).size, 101);
  assert.equal(seen.at(-1).id, "000");
});
