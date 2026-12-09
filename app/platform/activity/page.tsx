import Link from "next/link";
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import {
  ArrowLeft,
  BarChart3,
  BriefcaseBusiness,
  CheckCircle2,
  CircleDollarSign,
  ClipboardList,
  ListChecks,
  PackageCheck,
  Pencil,
  Send,
  Trophy,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { prisma } from "@/lib/prisma";
import { buildCompletionRequestFilter, buildDashboardJobCountFilters, buildOpenBidListingCountFilter } from "@/lib/dashboard-job-count-filters";
import { companyListingView, listingPage } from "@/lib/my-business-listings";

function formatAUD(value: number) {
  return new Intl.NumberFormat("en-AU", {
    style: "currency",
    currency: "AUD",
    maximumFractionDigits: 0,
  }).format(value);
}

function formatAUDCents(value: number) {
  return new Intl.NumberFormat("en-AU", {
    style: "currency",
    currency: "AUD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatDateTime(value: Date) {
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(value);
}

function prettyStatus(status: string) {
  if (status === "IN_PROGRESS") return "In progress";
  if (status === "UNSUCCESSFUL") return "Unsuccessful";
  return status.charAt(0) + status.slice(1).toLowerCase().replaceAll("_", " ");
}

function listingStatus(status: string, biddingClosesAt: Date | null, awardedBidId: string | null) {
  if (awardedBidId || status === "AWARDED") return "Awarded";
  if (status === "CANCELLED") return "Cancelled";
  if (status !== "ACTIVE") return prettyStatus(status);
  if (biddingClosesAt && biddingClosesAt.getTime() <= Date.now()) return "Bidding closed";
  return "Live";
}

function tenderStatus(status: string, responseClosesAt: Date, awardedResponseId: string | null) {
  if (awardedResponseId || status === "AWARDED") return "Awarded";
  if (status === "CANCELLED") return "Cancelled";
  if (status !== "OPEN") return prettyStatus(status);
  if (responseClosesAt.getTime() <= Date.now()) return "Responses closed";
  return "Live";
}

async function loadActivityDisplayTimeMs() {
  // Capture the timestamp outside the JSX render path, as with the guest dashboard.
  return Date.now();
}

export default async function ActivityPage({ searchParams }: { searchParams: Promise<{ listingView?: string; listingPage?: string; tenderPage?: string; requirementPage?: string; responsePage?: string; bidPage?: string; spotOfferPage?: string; openBidListingPage?: string; jobView?: string; jobPage?: string }> }) {
  const { listingView, listingPage: pageParam, tenderPage: tenderPageParam, requirementPage: requirementPageParam, responsePage: responsePageParam, bidPage: bidPageParam, spotOfferPage: spotOfferPageParam, openBidListingPage: openBidListingPageParam, jobView: requestedJobView, jobPage: jobPageParam } = await searchParams;
  const { userId } = await auth();
  if (!userId) redirect("/auth-test");

  const user = await prisma.user.findUnique({
    where: { clerkId: userId },
    include: { companies: { take: 1, include: { company: true } } },
  });

  if (!user) redirect("/user-sync");
  const membership = user.companies[0];
  if (!membership) redirect("/start");

  const company = membership.company;
  const listingFilter = companyListingView(company.id, listingView);
  // This count uses distinct open listings, not the paginated bid history below.
  const openBidListingFilter = buildOpenBidListingCountFilter(company.id, new Date());
  const openBidListingCount = await prisma.listing.count({ where: openBidListingFilter });
  const openBidListingPagination = listingPage(openBidListingPageParam, openBidListingCount);
  // Full company totals are separate from the deliberately capped recent lists below.
  const [allListingCount, allTenderCount, allRequirementCount, allResponseCount, wonTenderResponses, allBidCount, wonBids, wonGuestAuctions, wonSpotRequirements, allSpotOfferCount] = await Promise.all([
    prisma.listing.count({ where: { companyId: company.id } }),
    prisma.tender.count({ where: { companyId: company.id } }),
    prisma.spotRequirement.count({ where: { companyId: company.id } }),
    prisma.tenderResponse.count({ where: { companyId: company.id } }),
    prisma.tender.count({ where: { awardedResponse: { is: { companyId: company.id } } } }),
    prisma.bid.count({ where: { bidderCompanyId: company.id } }),
    prisma.listing.count({ where: { awardedBid: { is: { bidderCompanyId: company.id } } } }),
    prisma.guestAuction.count({ where: { awardedBid: { is: { bidderCompanyId: company.id } } } }),
    prisma.spotRequirement.count({ where: { awardedOffer: { is: { companyId: company.id } } } }),
    prisma.spotOffer.count({ where: { companyId: company.id } }),
  ]);
  const filteredListingCount = listingFilter.view === "all" ? allListingCount : await prisma.listing.count({ where: listingFilter.where });
  const listingPagination = listingPage(pageParam, filteredListingCount);
  const tenderPagination = listingPage(tenderPageParam, allTenderCount);
  const requirementPagination = listingPage(requirementPageParam, allRequirementCount);
  const responsePagination = listingPage(responsePageParam, allResponseCount);
  const bidPagination = listingPage(bidPageParam, allBidCount);
  const spotOfferPagination = listingPage(spotOfferPageParam, allSpotOfferCount);

  const [listings, bids, tenders, tenderResponses, jobs, guestAuctions, guestFees, spotRequirements, spotOffers, openBidListings] = await Promise.all([
    prisma.listing.findMany({
      where: listingFilter.where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: listingPagination.skip,
      include: {
        _count: { select: { bids: true } },
        awardedBid: { include: { bidderCompany: { select: { name: true } } } },
      },
      take: listingPagination.take,
    }),
    prisma.bid.findMany({
      where: { bidderCompanyId: company.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: bidPagination.skip,
      include: { listing: { include: { company: { select: { name: true } } } } },
      take: bidPagination.take,
    }),
    prisma.tender.findMany({
      where: { companyId: company.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: tenderPagination.skip,
      include: {
        _count: { select: { responses: true } },
        awardedResponse: { include: { company: { select: { name: true } } } },
      },
      take: tenderPagination.take,
    }),
    prisma.tenderResponse.findMany({
      where: { companyId: company.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: responsePagination.skip,
      include: {
        tender: {
          include: {
            company: { select: { name: true } },
          },
        },
      },
      take: responsePagination.take,
    }),
    prisma.job.findMany({
      where: { OR: [{ buyerCompanyId: company.id }, { providerCompanyId: company.id }] },
      orderBy: { createdAt: "desc" },
      include: {
        listing: { select: { title: true } },
        tender: { select: { title: true } },
        spotRequirement: { select: { title: true } },
        buyerCompany: { select: { name: true } },
        providerCompany: { select: { name: true } },
        events: { orderBy: { createdAt: "asc" } },
      },
      take: 100,
    }),
    prisma.guestAuction.findMany({
      where: { awardedBid: { is: { bidderCompanyId: company.id } } },
      orderBy: { awardedAt: "desc" },
      include: {
        awardedBid: {
          select: {
            amount: true,
            bidderCompanyId: true,
          },
        },
      },
      take: 100,
    }),
    prisma.transactionFee.findMany({
      where: {
        transactionType: "GUEST_AUCTION",
        payerCompanyId: company.id,
      },
      orderBy: { calculatedAt: "desc" },
      take: 100,
    }),
    prisma.spotRequirement.findMany({ where: { companyId: company.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: requirementPagination.skip, include: { _count: { select: { offers: true } } }, take: requirementPagination.take }),
    prisma.spotOffer.findMany({ where: { companyId: company.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: spotOfferPagination.skip, include: { spotRequirement: { include: { company: { select: { name: true } } } } }, take: spotOfferPagination.take }),
    prisma.listing.findMany({
      where: openBidListingFilter,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: openBidListingPagination.skip,
      take: openBidListingPagination.take,
      select: { id: true, title: true, biddingClosesAt: true },
    }),
  ]);

  const jobFees = await prisma.transactionFee.findMany({
    where: { transactionType: "MARKETPLACE_JOB", sourceId: { in: jobs.map((job) => job.id) } },
    orderBy: { calculatedAt: "desc" },
    take: 100,
  });

  const guestFeeByAuctionId = new Map(guestFees.map((fee) => [fee.sourceId, fee]));
  const jobFeeByJobId = new Map(jobFees.map((fee) => [fee.sourceId, fee]));
  const completedJobs = jobs.filter((job) => job.status === "COMPLETED");
  const completedGuestAuctions = guestAuctions.filter((auction) => auction.status === "COMPLETED");
  const completedValue =
    completedJobs.reduce((sum, job) => sum + Number(job.amount), 0) +
    completedGuestAuctions.reduce((sum, auction) => sum + Number(auction.awardedBid?.amount ?? 0), 0);

  // Reuse the Dashboard predicates; the URL selects a view, never a tenant.
  const completionRequestFilter = buildCompletionRequestFilter(company.id, membership.role);
  const jobView = requestedJobView === "completion" && completionRequestFilter ? "completion" : requestedJobView === "all" || requestedJobView === "unfinished" || requestedJobView === "provider" || requestedJobView === "completed" ? requestedJobView : "history";
  const jobFilters = buildDashboardJobCountFilters(company.id);
  const selectedJobFilter = jobView === "completion" ? completionRequestFilter : jobView === "all" ? jobFilters.all : jobView === "unfinished" ? jobFilters.unfinished : jobView === "provider" ? jobFilters.providerJobs : jobView === "completed" ? jobFilters.completed : null;
  const filteredJobCount = selectedJobFilter ? await prisma.job.count({ where: selectedJobFilter }) : 0;
  const jobPagination = listingPage(jobPageParam, filteredJobCount);
  const filteredJobs = selectedJobFilter ? await prisma.job.findMany({
    where: selectedJobFilter,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: jobPagination.skip,
    take: jobPagination.take,
    select: { id: true, status: true, buyerCompanyId: true, providerCompanyId: true, listing: { select: { title: true } }, tender: { select: { title: true } }, spotRequirement: { select: { title: true } } },
  }) : [];
  const activityLoadedAt = await loadActivityDisplayTimeMs();

  return (
    <main className="min-h-screen bg-gradient-to-b from-froto-ice via-slate-50 to-white pb-16">
      <div className="border-b border-froto-blue/10 bg-white/95 shadow-sm shadow-froto-navy/5 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-froto-blue">Company activity</p>
              <h1 className="mt-1 text-2xl font-semibold tracking-tight text-froto-navy">{company.name}</h1>
              <p className="mt-1 text-sm text-slate-500">Listings, bids, tenders and Froto transaction history</p>
            </div>
          </div>
          <Button asChild variant="outline" className="gap-2 border-froto-blue/15 bg-white text-froto-navy">
            <Link href="/platform/dashboard"><ArrowLeft className="h-4 w-4 text-froto-blue" />Dashboard</Link>
          </Button>
        </div>
      </div>

      <div className="mx-auto max-w-6xl space-y-6 px-4 pt-7">
        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <Card className="rounded-[1.4rem] border-froto-blue/10 bg-white shadow-md shadow-froto-navy/5"><CardContent className="pt-6"><PackageCheck className="h-5 w-5 text-froto-blue" /><p className="mt-4 text-xs font-medium text-slate-500">All listings</p><p className="mt-1 text-2xl font-semibold text-froto-navy">{allListingCount}</p></CardContent></Card>
          <Card className="rounded-[1.4rem] border-froto-teal/10 bg-white shadow-md shadow-froto-navy/5"><CardContent className="pt-6"><BarChart3 className="h-5 w-5 text-froto-teal" /><p className="mt-4 text-xs font-medium text-slate-500">Open listings bid on</p><p className="mt-1 text-2xl font-semibold text-froto-navy">{openBidListingCount}</p></CardContent></Card>
          <Card className="rounded-[1.4rem] border-froto-green/10 bg-white shadow-md shadow-froto-navy/5"><CardContent className="pt-6"><ClipboardList className="h-5 w-5 text-froto-green" /><p className="mt-4 text-xs font-medium text-slate-500">My tenders</p><p className="mt-1 text-2xl font-semibold text-froto-navy">{allTenderCount}</p></CardContent></Card>
          <Card className="rounded-[1.4rem] border-froto-cyan/10 bg-white shadow-md shadow-froto-navy/5"><CardContent className="pt-6"><Trophy className="h-5 w-5 text-froto-cyan" /><p className="mt-4 text-xs font-medium text-slate-500">Recorded awards won</p><p className="mt-1 text-2xl font-semibold text-froto-navy">{wonBids + wonTenderResponses + wonGuestAuctions + wonSpotRequirements}</p><p className="mt-1 text-xs text-slate-500">Marketplace {wonBids} · Tenders {wonTenderResponses} · Guest {wonGuestAuctions} · Spot requirements {wonSpotRequirements}. Counts recorded winning selections, not completed jobs or payments.</p></CardContent></Card>
          <Card className="rounded-[1.4rem] border-froto-navy/10 bg-white shadow-md shadow-froto-navy/5"><CardContent className="pt-6"><CircleDollarSign className="h-5 w-5 text-froto-navy" /><p className="mt-4 text-xs font-medium text-slate-500">Completed job value</p><p className="mt-1 text-2xl font-semibold text-froto-navy">{formatAUD(completedValue)}</p></CardContent></Card>
        </section>

        <Card id="spot-requirements" className="scroll-mt-6 rounded-[1.75rem] border-cyan-100 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-froto-blue">Customer requirements</p><CardTitle className="mt-1 text-xl text-froto-navy">My Transport & Storage Needs</CardTitle></div></CardHeader>
          <CardContent className="space-y-3">
            <p role="status" className="text-sm text-slate-600">Showing {requirementPagination.start}–{requirementPagination.end} of {allRequirementCount} customer requirements. Page {requirementPagination.page} of {requirementPagination.pageCount}. Records can change between requests.</p>
            {spotRequirements.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">No spot requirements posted yet.</p> : spotRequirements.map((requirement) => <Link key={requirement.id} href={`/platform/spot-requirements/${requirement.id}`} className="block rounded-2xl border border-cyan-100 bg-cyan-50/25 p-4 transition hover:bg-cyan-50/60"><div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><div className="flex flex-wrap items-center gap-2"><Badge className={requirement.requirementType === "TRANSPORT" ? "bg-froto-blue text-white" : "bg-froto-teal text-white"}>{requirement.requirementType === "TRANSPORT" ? "TRANSPORT NEEDED" : "STORAGE NEEDED"}</Badge><p className="font-semibold text-froto-navy">{requirement.title}</p><Badge className="border border-slate-200 bg-white text-slate-600">{requirement.status === "OPEN" && requirement.offersCloseAt && requirement.offersCloseAt.getTime() <= activityLoadedAt ? "Offers closed" : prettyStatus(requirement.status)}</Badge><Badge className="border border-froto-blue/15 bg-white text-froto-blue">{requirement._count.offers} private offer{requirement._count.offers === 1 ? "" : "s"}</Badge></div><p className="mt-2 text-sm text-slate-500">{requirement.requirementType === "TRANSPORT" ? `${requirement.origin ?? "Origin"} → ${requirement.destination ?? "Destination"}` : requirement.location ?? "Storage location"}</p></div><span className="text-sm font-semibold text-froto-blue">View offers →</span></div></Link>)}
            {requirementPagination.pageCount > 1 ? <nav aria-label="My Requirements pagination" className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3 text-sm">
              {requirementPagination.page > 1 ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page - 1}#spot-requirements`}>Previous page</Link> : <span className="text-slate-400">Previous page</span>}
              <span>Page {requirementPagination.page} / {requirementPagination.pageCount}</span>
              {requirementPagination.page < requirementPagination.pageCount ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page + 1}#spot-requirements`}>Next page</Link> : <span className="text-slate-400">Next page</span>}
            </nav> : null}
          </CardContent>
        </Card>

        <Card id="spot-offers" className="scroll-mt-6 rounded-[1.75rem] border-froto-teal/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-froto-teal">Provider offers</p><CardTitle className="mt-1 text-xl text-froto-navy">My Private Spot Offers</CardTitle></div></CardHeader>
          <CardContent className="space-y-3">
            <p role="status" className="text-sm text-slate-600">Showing {spotOfferPagination.start}–{spotOfferPagination.end} of {allSpotOfferCount} private spot offers. Page {spotOfferPagination.page} of {spotOfferPagination.pageCount}. Records can change between requests.</p>
            {spotOffers.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">No private spot offers submitted yet.</p> : spotOffers.map((offer) => <Link key={offer.id} href={`/platform/spot-requirements/${offer.spotRequirementId}`} className="block rounded-2xl border border-slate-200 bg-slate-50/60 p-4 transition hover:bg-teal-50/35"><div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><div className="flex flex-wrap items-center gap-2"><p className="font-semibold text-froto-navy">{offer.spotRequirement.title}</p><Badge className={offer.status === "AWARDED" ? "bg-froto-green text-white" : offer.status === "NOT_SELECTED" ? "bg-slate-500 text-white" : "bg-froto-teal text-white"}>{prettyStatus(offer.status)}</Badge></div><p className="mt-1 text-sm text-slate-500">Customer · {offer.spotRequirement.company.name}</p></div><div className="text-left sm:text-right"><p className="text-xs text-slate-500">Your private offer</p><p className="font-semibold text-froto-blue">{formatAUD(Number(offer.amount))}</p></div></div></Link>)}
            {spotOfferPagination.pageCount > 1 ? <nav aria-label="My Private Spot Offers pagination" className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3 text-sm">
              {spotOfferPagination.page > 1 ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page - 1}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#spot-offers`}>Previous page</Link> : <span className="text-slate-400">Previous page</span>}
              <span>Page {spotOfferPagination.page} / {spotOfferPagination.pageCount}</span>
              {spotOfferPagination.page < spotOfferPagination.pageCount ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page + 1}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#spot-offers`}>Next page</Link> : <span className="text-slate-400">Next page</span>}
            </nav> : null}
          </CardContent>
        </Card>

        <Card id="listings" className="scroll-mt-6 rounded-[1.75rem] border-froto-blue/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-froto-blue">Supply side</p><CardTitle className="mt-1 text-xl text-froto-navy">My Listings</CardTitle></div><ListChecks className="h-5 w-5 text-froto-blue" /></div></CardHeader>
          <CardContent className="space-y-3">
            <nav aria-label="Filter my listings" className="flex flex-wrap gap-3 text-sm">
              <Link href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=all&responsePage=${responsePagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#listings`} aria-current={listingFilter.view === "all" ? "page" : undefined} className="underline text-froto-blue">All listings</Link>
              <Link href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=active&responsePage=${responsePagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#listings`} aria-current={listingFilter.view === "active" ? "page" : undefined} className="underline text-froto-blue">Active listings</Link>
            </nav>
            <p role="status" className="text-sm text-slate-600">Showing {listingPagination.start}–{listingPagination.end} of {filteredListingCount} {listingFilter.view === "active" ? "ACTIVE-status" : "total"} listings. Page {listingPagination.page} of {listingPagination.pageCount}. Records can change between requests.</p>
            {listings.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">No listings yet.</p> : listings.map((listing) => {
              const state = listingStatus(listing.status, listing.biddingClosesAt, listing.awardedBidId);
              return <div key={listing.id} className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4"><div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"><div><div className="flex flex-wrap items-center gap-2"><p className="font-semibold text-froto-navy">{listing.title}</p><Badge className="bg-froto-navy text-white">{state}</Badge><Badge className="border border-froto-blue/15 bg-blue-50 text-froto-blue hover:bg-blue-50">{listing._count.bids} bid{listing._count.bids === 1 ? "" : "s"}</Badge></div><p className="mt-1 text-sm text-slate-500">{listing.listingType === "Transport Lane" ? `${listing.origin ?? "Origin"} to ${listing.destination ?? "Destination"}` : listing.location ?? "Warehouse space"}</p>{listing.awardedBid ? <p className="mt-1 text-sm text-froto-green">Awarded to {listing.awardedBid.bidderCompany.name} for {formatAUD(Number(listing.awardedBid.amount))}</p> : null}</div><div className="flex gap-2"><Button asChild variant="outline" className="border-froto-blue/15 bg-white text-froto-navy"><Link href={`/platform/listing/${listing.id}`}>View</Link></Button>{listing.status === "ACTIVE" && !listing.awardedBidId ? <Button asChild className="gap-2 bg-froto-navy hover:bg-[#0a356f]"><Link href={`/platform/listings/${listing.id}/edit`}><Pencil className="h-4 w-4" />Manage</Link></Button> : null}</div></div></div>;
            })}
            {listingPagination.pageCount > 1 ? <nav aria-label="My Listings pagination" className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3 text-sm">
              {listingPagination.page > 1 ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page - 1}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#listings`}>Previous page</Link> : <span className="text-slate-400">Previous page</span>}
              <span>Page {listingPagination.page} / {listingPagination.pageCount}</span>
              {listingPagination.page < listingPagination.pageCount ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page + 1}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#listings`}>Next page</Link> : <span className="text-slate-400">Next page</span>}
            </nav> : null}
          </CardContent>
        </Card>

        <Card id="open-bid-listings" className="scroll-mt-6 rounded-[1.75rem] border-froto-teal/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader>
            <CardTitle className="text-xl text-froto-navy">Open listings bid on</CardTitle>
            <p className="text-sm text-slate-500">One row per open, unawarded listing your company has bid on. Full bid history remains below.</p>
          </CardHeader>
          <CardContent className="space-y-3">
            <p role="status" className="text-sm text-slate-600">Showing {openBidListingPagination.start}–{openBidListingPagination.end} of {openBidListingCount} open listings. Page {openBidListingPagination.page} of {openBidListingPagination.pageCount}. Bidding windows and records can change between requests.</p>
            {openBidListings.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">No open listings with your company’s bids.</p> : openBidListings.map((listing) => (
              <Link key={listing.id} href={`/platform/listing/${listing.id}`} className="block rounded-2xl border border-slate-200 bg-slate-50/60 p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-froto-blue hover:bg-teal-50/35">
                <p className="font-semibold text-froto-navy">{listing.title}</p>
                <p className="mt-1 text-sm text-slate-500">{listing.biddingClosesAt ? `Bidding closes ${formatDateTime(listing.biddingClosesAt)}` : "No bidding deadline set"}</p>
              </Link>
            ))}
            {openBidListingPagination.pageCount > 1 ? <nav aria-label="Open listings bid on pagination" className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3 text-sm">
              {openBidListingPagination.page > 1 ? <Link className="text-froto-blue underline" href={`/platform/activity?openBidListingPage=${openBidListingPagination.page - 1}&jobView=${jobView}&jobPage=${jobPagination.page}&bidPage=${bidPagination.page}&spotOfferPage=${spotOfferPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#open-bid-listings`}>Previous page</Link> : <span className="text-slate-400">Previous page</span>}
              <span>Page {openBidListingPagination.page} / {openBidListingPagination.pageCount}</span>
              {openBidListingPagination.page < openBidListingPagination.pageCount ? <Link className="text-froto-blue underline" href={`/platform/activity?openBidListingPage=${openBidListingPagination.page + 1}&jobView=${jobView}&jobPage=${jobPagination.page}&bidPage=${bidPagination.page}&spotOfferPage=${spotOfferPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#open-bid-listings`}>Next page</Link> : <span className="text-slate-400">Next page</span>}
            </nav> : null}
          </CardContent>
        </Card>

        <Card id="bids" className="scroll-mt-6 rounded-[1.75rem] border-froto-teal/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-froto-teal">Marketplace demand</p><CardTitle className="mt-1 text-xl text-froto-navy">My Bids</CardTitle></div><BarChart3 className="h-5 w-5 text-froto-teal" /></div></CardHeader>
          <CardContent className="space-y-3">
            <p role="status" className="text-sm text-slate-600">Showing {bidPagination.start}–{bidPagination.end} of {allBidCount} marketplace bids. Page {bidPagination.page} of {bidPagination.pageCount}. Records can change between requests.</p>
            {bids.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">No bids placed yet.</p> : bids.map((bid) => {
              const won = bid.listing.awardedBidId === bid.id;
              const lost = Boolean(bid.listing.awardedBidId) && !won;
              const outcome = won ? "Won" : lost ? "Unsuccessful" : bid.listing.status === "CANCELLED" ? "Cancelled" : "Live";
              return <Link key={bid.id} href={`/platform/listing/${bid.listingId}`} className="block rounded-2xl border border-slate-200 bg-slate-50/60 p-4 transition-colors hover:border-froto-teal/20 hover:bg-teal-50/35"><div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><div className="flex flex-wrap items-center gap-2"><p className="font-semibold text-froto-navy">{bid.listing.title}</p><Badge className={won ? "bg-froto-green text-white" : lost ? "bg-slate-500 text-white" : "bg-froto-teal text-white"}>{outcome}</Badge></div><p className="mt-1 text-sm text-slate-500">Provider · {bid.listing.company.name}</p><p className="mt-1 text-xs text-slate-500">Placed {formatDateTime(bid.createdAt)}</p></div><div className="text-left sm:text-right"><p className="text-xs text-slate-500">Your bid</p><p className="font-semibold text-froto-blue">{formatAUD(Number(bid.amount))}</p></div></div></Link>;
            })}
            {bidPagination.pageCount > 1 ? <nav aria-label="My Bids pagination" className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3 text-sm">
              {bidPagination.page > 1 ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page - 1}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#bids`}>Previous page</Link> : <span className="text-slate-400">Previous page</span>}
              <span>Page {bidPagination.page} / {bidPagination.pageCount}</span>
              {bidPagination.page < bidPagination.pageCount ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page + 1}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#bids`}>Next page</Link> : <span className="text-slate-400">Next page</span>}
            </nav> : null}
          </CardContent>
        </Card>

        <Card id="tenders" className="scroll-mt-6 rounded-[1.75rem] border-froto-green/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-froto-green">Structured sourcing</p><CardTitle className="mt-1 text-xl text-froto-navy">My Tenders</CardTitle></div><ClipboardList className="h-5 w-5 text-froto-green" /></div></CardHeader>
          <CardContent className="space-y-3">
            <p role="status" className="text-sm text-slate-600">Showing {tenderPagination.start}–{tenderPagination.end} of {allTenderCount} tenders. Page {tenderPagination.page} of {tenderPagination.pageCount}. Records can change between requests.</p>
            {tenders.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">No tenders created yet.</p> : tenders.map((tender) => {
              const state = tenderStatus(tender.status, tender.responseClosesAt, tender.awardedResponseId);
              return <div key={tender.id} className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4"><div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"><div><div className="flex flex-wrap items-center gap-2"><p className="font-semibold text-froto-navy">{tender.title}</p><Badge className="bg-froto-green text-white">{state}</Badge><Badge className="border border-froto-green/15 bg-emerald-50 text-froto-green hover:bg-emerald-50">{tender._count.responses} response{tender._count.responses === 1 ? "" : "s"}</Badge></div><p className="mt-1 text-sm text-slate-500">{tender.origin} to {tender.destination}</p><p className="mt-1 text-xs text-slate-500">Responses close {formatDateTime(tender.responseClosesAt)}</p>{tender.awardedResponse ? <p className="mt-1 text-sm text-froto-green">Awarded to {tender.awardedResponse.company.name} for {formatAUD(Number(tender.awardedResponse.amount))}</p> : null}</div><div className="flex gap-2"><Button asChild variant="outline" className="border-froto-green/15 bg-white text-froto-navy"><Link href={`/platform/tenders/${tender.id}`}>View</Link></Button>{tender.status === "OPEN" && !tender.awardedResponseId ? <Button asChild className="gap-2 bg-froto-navy hover:bg-[#0a356f]"><Link href={`/platform/tenders/${tender.id}/manage`}><Pencil className="h-4 w-4" />Manage</Link></Button> : null}</div></div></div>;
            })}
            {tenderPagination.pageCount > 1 ? <nav aria-label="My Tenders pagination" className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3 text-sm">
              {tenderPagination.page > 1 ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page - 1}&requirementPage=${requirementPagination.page}#tenders`}>Previous page</Link> : <span className="text-slate-400">Previous page</span>}
              <span>Page {tenderPagination.page} / {tenderPagination.pageCount}</span>
              {tenderPagination.page < tenderPagination.pageCount ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page + 1}&requirementPage=${requirementPagination.page}#tenders`}>Next page</Link> : <span className="text-slate-400">Next page</span>}
            </nav> : null}
          </CardContent>
        </Card>

        <Card id="awards" className="scroll-mt-6 rounded-[1.75rem] border-cyan-100 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-froto-cyan">Supplier responses</p><CardTitle className="mt-1 text-xl text-froto-navy">My Tender Responses</CardTitle></div><Send className="h-5 w-5 text-froto-cyan" /></div></CardHeader>
          <CardContent className="space-y-3">
            <p role="status" className="text-sm text-slate-600">Showing {responsePagination.start}–{responsePagination.end} of {allResponseCount} tender responses. Page {responsePagination.page} of {responsePagination.pageCount}. Records can change between requests.</p>
            {tenderResponses.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">No tender responses submitted yet.</p> : tenderResponses.map((response) => {
              const effective = response.status === "SUBMITTED" && response.tender.responseClosesAt.getTime() <= activityLoadedAt ? "Closed" : prettyStatus(response.status);
              return <Link key={response.id} href={`/platform/tenders/${response.tenderId}`} className="block rounded-2xl border border-slate-200 bg-slate-50/60 p-4 transition-colors hover:border-froto-cyan/20 hover:bg-cyan-50/30"><div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><div className="flex flex-wrap items-center gap-2"><p className="font-semibold text-froto-navy">{response.tender.title}</p><Badge className={response.status === "AWARDED" ? "bg-froto-green text-white" : response.status === "UNSUCCESSFUL" ? "bg-slate-500 text-white" : "bg-froto-cyan text-white"}>{effective}</Badge></div><p className="mt-1 text-sm text-slate-500">Buyer · {response.tender.company.name}</p><p className="mt-1 text-xs text-slate-500">Submitted {formatDateTime(response.createdAt)}</p></div><div className="text-left sm:text-right"><p className="text-xs text-slate-500">Your response</p><p className="font-semibold text-froto-blue">{formatAUD(Number(response.amount))}</p></div></div></Link>;
            })}
            {responsePagination.pageCount > 1 ? <nav aria-label="My Tender Responses pagination" className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3 text-sm">
              {responsePagination.page > 1 ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page - 1}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#awards`}>Previous page</Link> : <span className="text-slate-400">Previous page</span>}
              <span>Page {responsePagination.page} / {responsePagination.pageCount}</span>
              {responsePagination.page < responsePagination.pageCount ? <Link className="text-froto-blue underline" href={`/platform/activity?bidPage=${bidPagination.page}&jobView=${jobView}&jobPage=${jobPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page + 1}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#awards`}>Next page</Link> : <span className="text-slate-400">Next page</span>}
            </nav> : null}
          </CardContent>
        </Card>

        <Card id="transactions" className="scroll-mt-6 rounded-[1.75rem] border-froto-green/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-froto-green">Commercial record</p><CardTitle className="mt-1 text-xl text-froto-navy">Transaction History</CardTitle></div><BriefcaseBusiness className="h-5 w-5 text-froto-green" /></div></CardHeader>
          <CardContent className="space-y-3">
            <nav aria-label="Filter job records" className="flex flex-wrap gap-3 text-sm">
              {([{ view: "history", label: "Recent transaction history" }, { view: "all", label: "All company jobs" }, { view: "unfinished", label: "Unfinished jobs" }, { view: "provider", label: "Provider jobs" }, { view: "completed", label: "Completed jobs" }, ...(completionRequestFilter ? [{ view: "completion", label: "Completion requests" } as const] : [])] as const).map(({ view, label }) => <Link key={view} href={`/platform/activity?jobView=${view}&bidPage=${bidPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}#transactions`} aria-current={jobView === view ? "page" : undefined} className="text-froto-blue underline">{label}</Link>)}
            </nav>
            {requestedJobView === "completion" && !completionRequestFilter ? <p className="text-sm text-slate-600">The completion request view is not available for your current company role. Showing recent history instead.</p> : null}
            {jobView !== "history" ? <>
              <p role="status" className="text-sm text-slate-600">Showing {jobPagination.start}–{jobPagination.end} of {filteredJobCount} matching jobs. Page {jobPagination.page} of {jobPagination.pageCount}. Guest auctions are excluded. Records can change between requests.</p>
              {filteredJobs.length === 0 ? <p className="text-sm text-slate-600">No matching jobs.</p> : filteredJobs.map((job) => <Link key={job.id} href={`/platform/jobs/${job.id}`} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 p-4 text-froto-navy focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-froto-blue"><span className="min-w-0 break-words">{job.listing?.title ?? job.tender?.title ?? job.spotRequirement?.title ?? "Froto transaction"}</span><span className="flex flex-wrap gap-2"><Badge>{job.buyerCompanyId === company.id && job.providerCompanyId === company.id ? "Buyer and provider" : job.providerCompanyId === company.id ? "Provider" : "Buyer"}</Badge><Badge>{prettyStatus(job.status)}</Badge></span></Link>)}
              {jobPagination.pageCount > 1 ? <nav aria-label="Matching jobs pagination" className="flex flex-wrap items-center justify-between gap-3 text-sm">
                {jobPagination.page > 1 ? <Link className="text-froto-blue underline" href={`/platform/activity?jobView=${jobView}&bidPage=${bidPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}&jobPage=${jobPagination.page - 1}#transactions`}>Previous page</Link> : <span className="text-slate-400">Previous page</span>}
                <span>Page {jobPagination.page} / {jobPagination.pageCount}</span>
                {jobPagination.page < jobPagination.pageCount ? <Link className="text-froto-blue underline" href={`/platform/activity?jobView=${jobView}&bidPage=${bidPagination.page}&spotOfferPage=${spotOfferPagination.page}&openBidListingPage=${openBidListingPagination.page}&listingView=${listingFilter.view}&responsePage=${responsePagination.page}&listingPage=${listingPagination.page}&tenderPage=${tenderPagination.page}&requirementPage=${requirementPagination.page}&jobPage=${jobPagination.page + 1}#transactions`}>Next page</Link> : <span className="text-slate-400">Next page</span>}
              </nav> : null}
            </> : <>
            <p className="text-sm text-slate-600">Recent history (up to 100 jobs and 100 guest auctions). Use the job filters above for complete matching job records.</p>
            {jobs.length === 0 && guestAuctions.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">Awarded transactions will appear here automatically.</p> : null}

            {guestAuctions.map((auction) => {
              const fee = guestFeeByAuctionId.get(auction.id);
              const amount = Number(auction.awardedBid?.amount ?? 0);
              return <Link key={`guest-${auction.id}`} href={`/platform/guest-auctions/${auction.id}`} className="block rounded-2xl border border-emerald-200 bg-emerald-50/30 p-4 transition-colors hover:border-froto-green/35 hover:bg-emerald-50/60"><div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"><div><div className="flex flex-wrap items-center gap-2"><p className="font-semibold text-froto-navy">{auction.title}</p><Badge className={auction.status === "COMPLETED" ? "bg-froto-green text-white" : "bg-froto-navy text-white"}>{prettyStatus(auction.status)}</Badge><Badge className="border border-emerald-200 bg-white text-froto-green">Guest</Badge></div><p className="mt-1 text-sm text-slate-500">Customer · Guest customer</p><p className="mt-1 text-xs text-slate-500">Awarded {formatDateTime(auction.awardedAt ?? auction.updatedAt)}</p>{fee ? <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600"><span>Froto fee {formatAUDCents(Number(fee.feeExGst))} ex GST</span><span>GST {formatAUDCents(Number(fee.gstAmount))}</span><span>Total {formatAUDCents(Number(fee.feeIncGst))}</span><span className="font-semibold text-froto-green">{prettyStatus(fee.status)}</span></div> : <p className="mt-3 text-xs font-medium text-amber-700">No Froto fee snapshot recorded for this award.</p>}</div><div className="text-left sm:text-right"><p className="text-xs text-slate-500">Agreed value</p><p className="font-semibold text-froto-blue">{formatAUD(amount)}</p>{auction.status === "COMPLETED" ? <p className="mt-1 flex items-center gap-1 text-xs font-medium text-froto-green sm:justify-end"><CheckCircle2 className="h-3.5 w-3.5" />Completed</p> : null}</div></div></Link>;
            })}

            {jobs.map((job) => {
              const isBuyer = job.buyerCompanyId === company.id;
              const counterpartyRole = isBuyer ? "Provider" : "Buyer";
              const counterparty = isBuyer ? job.providerCompany.name : job.buyerCompany.name;
              const sourceTitle = job.listing?.title ?? job.tender?.title ?? job.spotRequirement?.title ?? "Froto transaction";
              const sourceType = job.tender ? "Tender" : job.spotRequirement ? "Spot requirement" : "Marketplace";
              const fee = jobFeeByJobId.get(job.id);
              return <Link key={job.id} href={`/platform/jobs/${job.id}`} className="block rounded-2xl border border-slate-200 bg-slate-50/60 p-4 transition-colors hover:border-froto-green/20 hover:bg-emerald-50/30"><div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><div className="flex flex-wrap items-center gap-2"><p className="font-semibold text-froto-navy">{sourceTitle}</p><Badge className={job.status === "COMPLETED" ? "bg-froto-green text-white" : "bg-froto-navy text-white"}>{prettyStatus(job.status)}</Badge><Badge className="border border-slate-200 bg-white text-slate-600">{sourceType}</Badge></div><p className="mt-1 text-sm text-slate-500">{counterpartyRole} · {counterparty}</p><p className="mt-1 text-xs text-slate-500">Awarded {formatDateTime(job.createdAt)} · {job.events.length} lifecycle event{job.events.length === 1 ? "" : "s"}</p>{fee ? <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600"><span>Froto fee {formatAUDCents(Number(fee.feeExGst))} ex GST</span><span>GST {formatAUDCents(Number(fee.gstAmount))}</span><span>Total {formatAUDCents(Number(fee.feeIncGst))}</span><span className="font-semibold text-froto-green">{prettyStatus(fee.status)}</span></div> : null}</div><div className="text-left sm:text-right"><p className="text-xs text-slate-500">Agreed value</p><p className="font-semibold text-froto-blue">{formatAUD(Number(job.amount))}</p>{job.status === "COMPLETED" ? <p className="mt-1 flex items-center gap-1 text-xs font-medium text-froto-green sm:justify-end"><CheckCircle2 className="h-3.5 w-3.5" />Completed</p> : null}</div></div></Link>;
            })}
            </>}
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
