import { DashboardSection } from "@/components/dashboard-section";
import DashboardJobVolume from "@/components/dashboard-job-volume";
import Link from "next/link";
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { buildCompletionRequestFilter, buildDashboardJobCountFilters, buildOpenBidListingCountFilter } from "@/lib/dashboard-job-count-filters";

import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Bell,
  BriefcaseBusiness,
  CheckCircle2,
  ChevronDown,
  ClipboardList,
  PackageCheck,
  Plus,
  RadioTower,
  ShieldCheck,
  UserPlus,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

function formatAUD(value: number) {
  return new Intl.NumberFormat("en-AU", {
    style: "currency",
    currency: "AUD",
    maximumFractionDigits: 0,
  }).format(value);
}

function formatDateTime(value: Date) {
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(value);
}

function statusLabel(status: string) {
  if (status === "IN_PROGRESS") return "In progress";
  return status.charAt(0) + status.slice(1).toLowerCase();
}

export default async function DashboardPage() {
  const { userId } = await auth();
  if (!userId) redirect("/auth-test");

  const user = await prisma.user.findUnique({
    where: { clerkId: userId },
    include: { companies: { include: { company: true } } },
  });
  if (!user) redirect("/user-sync");

  const membership = user.companies[0];
  if (!membership) redirect("/company/new");
  const company = membership.company;
  const jobCountFilters = buildDashboardJobCountFilters(company.id);
  const completionRequestFilter = buildCompletionRequestFilter(company.id, membership.role);
  const openBidListingFilter = buildOpenBidListingCountFilter(company.id, new Date());

  const [
    activeListingCount,
    allListingCount,
    openBidListingCount,
    unfinishedJobCount,
    providerJobCount,
    completedJobCount,
    completionRequestCount,
    jobs,
    recentJobEvents,
    allTenderCount,
    responseCount,
    unreadNotificationCount,
    allRequirementCount,
  ] = await Promise.all([
    prisma.listing.count({ where: { companyId: company.id, status: "ACTIVE" } }),
    prisma.listing.count({ where: { companyId: company.id } }),
    prisma.listing.count({ where: openBidListingFilter }),
    prisma.job.count({ where: jobCountFilters.unfinished }),
    prisma.job.count({ where: jobCountFilters.providerJobs }),
    prisma.job.count({ where: jobCountFilters.completed }),
    completionRequestFilter ? prisma.job.count({ where: completionRequestFilter }) : Promise.resolve(null),
    prisma.job.findMany({
      where: { OR: [{ buyerCompanyId: company.id }, { providerCompanyId: company.id }] },
      orderBy: { updatedAt: "desc" },
      include: {
        listing: { select: { title: true } },
        tender: { select: { title: true } },
        spotRequirement: { select: { title: true } },
        buyerCompany: { select: { name: true } },
        providerCompany: { select: { name: true } },
      },
      take: 8,
    }),
    prisma.jobEvent.findMany({
      where: { job: { OR: [{ buyerCompanyId: company.id }, { providerCompanyId: company.id }] } },
      orderBy: { createdAt: "desc" },
      include: {
        job: {
          include: {
            listing: { select: { title: true } },
            tender: { select: { title: true } },
            spotRequirement: { select: { title: true } },
          },
        },
        actorCompany: { select: { name: true } },
      },
      take: 6,
    }),
    prisma.tender.count({ where: { companyId: company.id } }),
    prisma.tenderResponse.count({ where: { companyId: company.id } }),
    prisma.notification.count({
      where: {
        companyId: company.id,
        readAt: null,
        OR: [{ recipientUserId: null }, { recipientUserId: user.id }],
      },
    }),
    prisma.spotRequirement.count({ where: { companyId: company.id } }),
  ]);

  const metrics = [
    { label: "Active listings", value: activeListingCount, detail: "ACTIVE-status capacity (bid windows may have closed)", icon: PackageCheck, tone: "blue", href: "/platform/activity?listingView=active#listings" },
    { label: "Open listings bid on", value: openBidListingCount, detail: "Distinct unawarded listings with bidding still open", icon: BarChart3, tone: "teal", href: "/platform/activity#open-bid-listings" },
    { label: "Unfinished jobs", value: unfinishedJobCount, detail: "Excludes completed and cancelled jobs", icon: BriefcaseBusiness, tone: "green", href: "/platform/activity?jobView=unfinished#transactions" },
    { label: "Provider jobs", value: providerJobCount, detail: "Non-cancelled jobs on the supplier side", icon: RadioTower, tone: "cyan", href: "/platform/activity?jobView=provider#transactions" },
    { label: "Completed", value: completedJobCount, detail: "Finished Froto jobs", icon: CheckCircle2, tone: "navy", href: "/platform/activity?jobView=completed#transactions" },
  ];

  const toneClasses: Record<string, string> = {
    blue: "bg-blue-50 text-froto-blue ring-blue-100",
    teal: "bg-teal-50 text-froto-teal ring-teal-100",
    green: "bg-emerald-50 text-froto-green ring-emerald-100",
    cyan: "bg-cyan-50 text-froto-cyan ring-cyan-100",
    navy: "bg-slate-100 text-froto-navy ring-slate-200",
  };

  return (
    <main className="min-h-screen bg-gradient-to-b from-froto-ice via-slate-50 to-white pb-16">
      <div className="border-b border-froto-blue/10 bg-white/95 shadow-sm shadow-froto-navy/5 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-froto-blue">Froto dashboard</p>
              <h1 className="mt-1 text-2xl font-semibold tracking-tight text-froto-navy">{company.name}</h1>
              <div className="mt-2 flex items-center gap-2"><Badge className="border border-froto-teal/15 bg-teal-50 text-froto-teal hover:bg-teal-50">{membership.role}</Badge><span className="text-sm text-slate-500">Live company activity</span></div>
            </div>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
            <Button asChild variant="outline" className="relative gap-2 border-froto-blue/15 bg-white text-froto-navy"><Link href="/platform/notifications"><Bell className="h-4 w-4 text-froto-blue" />Notifications{unreadNotificationCount > 0 ? <Badge className="ml-1 min-w-6 justify-center bg-froto-green px-1.5 text-white">{unreadNotificationCount > 99 ? "99+" : unreadNotificationCount}</Badge> : null}</Link></Button>
            {user.platformRole === "PLATFORM_ADMIN" ? <Button asChild className="gap-2 bg-froto-navy hover:bg-[#0a356f]"><Link href="/platform/admin/commercial"><ShieldCheck className="h-4 w-4" />Froto Admin</Link></Button> : null}
            <Button asChild variant="outline" className="gap-2 border-froto-blue/15 bg-white text-froto-navy"><Link href="/platform/activity"><BarChart3 className="h-4 w-4 text-froto-teal" />My Business</Link></Button>
            <Button asChild variant="outline" className="gap-2 border-froto-blue/15 bg-white text-froto-navy"><Link href="#create-opportunity"><Plus className="h-4 w-4 text-froto-blue" />Create Opportunity</Link></Button>
            <Button asChild className="gap-2 bg-froto-navy hover:bg-[#0a356f]"><Link href="/platform/onboarding"><UserPlus className="h-4 w-4" />Company Profile</Link></Button>
            <Button asChild variant="outline" className="gap-2 border-froto-teal/15 bg-white text-froto-navy"><Link href="/platform"><ArrowLeft className="h-4 w-4 text-froto-teal" />Marketplace</Link></Button>
          </div>
        </div>
      </div>

      <div className="mx-auto max-w-6xl space-y-6 px-4 pt-7">
        <Card id="create-opportunity" className="scroll-mt-6 rounded-[1.75rem] border-froto-blue/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-froto-blue">Create opportunity</p><CardTitle className="mt-1 text-xl text-froto-navy">What do you want to do?</CardTitle><p className="mt-2 text-sm text-slate-500">Choose the commercial direction first. Froto will take you into the correct workflow.</p></div></CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {[
              { badge: "TRANSPORT NEEDED", title: "I NEED TRANSPORT NOW", detail: "Post freight that needs moving now or soon.", href: "/platform/spot-requirements/new?type=transport" },
              { badge: "STORAGE NEEDED", title: "I NEED STORAGE NOW", detail: "Post a short-term warehouse or storage requirement.", href: "/platform/spot-requirements/new?type=storage" },
              { badge: "CAPACITY AVAILABLE", title: "I HAVE SPARE CAPACITY", detail: "List an available transport lane or warehouse space.", href: "/platform/listings/new" },
              { badge: "TENDER", title: "I NEED AN ONGOING LOGISTICS SERVICE", detail: "Create a tender for recurring or contract logistics.", href: "/platform/tenders/new" },
            ].map((direction) => <Link key={direction.title} href={direction.href} className="group rounded-2xl border border-slate-200 bg-slate-50/60 p-4 transition hover:border-froto-blue/30 hover:bg-blue-50/40"><Badge className="bg-froto-navy text-white">{direction.badge}</Badge><p className="mt-3 text-sm font-bold text-froto-navy">{direction.title}</p><p className="mt-2 text-xs leading-5 text-slate-500">{direction.detail}</p><span className="mt-3 flex items-center gap-1 text-xs font-semibold text-froto-blue">Continue <ArrowRight className="h-3.5 w-3.5 transition group-hover:translate-x-0.5" /></span></Link>)}
          </CardContent>
        </Card>

        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          {metrics.map((metric) => { const Icon = metric.icon; return <Link key={metric.label} href={metric.href} aria-label={`View ${metric.label.toLowerCase()}`} className="group rounded-[1.4rem] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-froto-blue focus-visible:ring-offset-2"><Card className="h-full rounded-[1.4rem] border-froto-blue/10 bg-white shadow-md shadow-froto-navy/5 transition group-hover:-translate-y-0.5 group-hover:border-froto-blue/25 group-hover:shadow-lg"><CardContent className="pt-6"><div className="flex items-start justify-between gap-3"><div><p className="text-xs font-medium text-slate-500">{metric.label}</p><p className="mt-2 text-2xl font-semibold text-froto-navy">{metric.value}</p></div><span className={`flex h-10 w-10 items-center justify-center rounded-2xl ring-1 ${toneClasses[metric.tone]}`}><Icon className="h-4 w-4" /></span></div><p className="mt-3 text-xs text-slate-500">{metric.detail}</p><p className="mt-2 text-xs font-medium text-froto-blue opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100">View details →</p></CardContent></Card></Link>; })}
        </section>

        {completionRequestCount !== null ? <Card className="rounded-[1.75rem] border-froto-teal/20 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader>
            <CardTitle className="text-lg text-froto-navy">Completion requests</CardTitle>
            <p className="text-sm text-slate-500">Buyer-submitted completion details awaiting your supplier-side confirmation. Guest auctions are not included.</p>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-3">
            <div><p className="text-xs font-medium text-slate-500">Awaiting your confirmation</p><p className="mt-1 text-2xl font-semibold text-froto-navy">{completionRequestCount}</p></div>
            <Button asChild variant="outline"><Link href="/platform/activity?jobView=completion#transactions">View completion requests <ArrowRight className="h-4 w-4" /></Link></Button>
          </CardContent>
        </Card> : null}

        <DashboardJobVolume unfinished={unfinishedJobCount} completed={completedJobCount} />

        <Card className="rounded-[1.75rem] border-cyan-100 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader>
            <CardTitle className="text-lg text-froto-navy">My transport &amp; storage needs</CardTitle>
            <p className="text-sm text-slate-500">Review customer requirements and private offers in My Business.</p>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs font-medium text-slate-500">All customer requirements</p>
              <p className="mt-1 text-2xl font-semibold text-froto-navy">{allRequirementCount}</p>
            </div>
            <Button asChild variant="outline" className="border-froto-blue/15 text-froto-navy">
              <Link href="/platform/activity#spot-requirements">View all requirements <ArrowRight className="h-4 w-4" /></Link>
            </Button>
          </CardContent>
        </Card>

        <Card className="rounded-[1.75rem] border-froto-blue/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader>
            <CardTitle className="text-lg text-froto-navy">My listings</CardTitle>
            <p className="text-sm text-slate-500">Capacity management and full history are in My Business.</p>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs font-medium text-slate-500">All listings</p>
              <p className="mt-1 text-2xl font-semibold text-froto-navy">{allListingCount}</p>
            </div>
            <Button asChild variant="outline" className="border-froto-blue/15 text-froto-navy">
              <Link href="/platform/activity?listingView=all#listings">View all listings <ArrowRight className="h-4 w-4" /></Link>
            </Button>
          </CardContent>
        </Card>

        <section className="grid gap-6 lg:grid-cols-[1.15fr_0.85fr]">
          <DashboardSection title="My jobs" subtitle="Post-award work" count={jobs.length} icon={<BriefcaseBusiness className="h-5 w-5" />} className="border-froto-blue/10"><CardContent className="space-y-3">
              {jobs.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">No post-award jobs yet. New awards will appear here automatically.</p> : jobs.map((job) => {
                const counterpartyRole = job.buyerCompanyId === company.id ? "Provider" : "Buyer";
                const counterparty = job.buyerCompanyId === company.id ? job.providerCompany.name : job.buyerCompany.name;
                const title = job.listing?.title ?? job.tender?.title ?? job.spotRequirement?.title ?? "Froto job";
                const source = job.tender ? "Tender" : job.spotRequirement ? "Spot requirement" : "Marketplace";
                return <details key={job.id} className="group/job rounded-2xl border border-slate-200 bg-slate-50/60">
                  <summary className="flex cursor-pointer list-none items-center gap-3 rounded-2xl p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-froto-blue [&::-webkit-details-marker]:hidden"><span className="min-w-0 flex-1 font-semibold text-froto-navy">{title}</span><Badge className="shrink-0 bg-froto-navy text-white">{statusLabel(job.status)}</Badge><ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-500 transition-transform group-open/job:rotate-180" /></summary>
                  <div className="space-y-3 border-t border-slate-200 px-4 pb-4 pt-3"><Badge className="border border-slate-200 bg-white text-slate-600">{source}</Badge><p className="text-sm text-slate-500">{counterpartyRole} · {counterparty}</p><div className="flex items-center justify-between text-sm"><span className="text-slate-500">Agreed value</span><span className="font-semibold text-froto-blue">{formatAUD(Number(job.amount))}</span></div><Button asChild variant="outline" className="w-full"><Link href={`/platform/jobs/${job.id}`}>Open job <ArrowRight className="h-4 w-4" /></Link></Button></div>
                </details>;
              })}
            </CardContent></DashboardSection>

          <DashboardSection title="Recent job activity" subtitle="Audit trail" count={recentJobEvents.length} icon={<Bell className="h-5 w-5" />} className="border-froto-teal/10"><CardContent className="space-y-3">
              {recentJobEvents.length === 0 ? <p className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 text-sm text-slate-500">Job events will appear here after your next award.</p> : recentJobEvents.map((event) => {
                const title = event.job.listing?.title ?? event.job.tender?.title ?? event.job.spotRequirement?.title ?? "Froto job";
                return <div key={event.id} className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4"><div className="flex items-start justify-between gap-3"><div><p className="font-medium text-froto-navy">{title}</p><p className="mt-1 text-sm text-slate-600">{statusLabel(event.eventType)} · {event.actorCompany?.name ?? "Froto"}</p></div><span className="text-xs text-slate-500">{formatDateTime(event.createdAt)}</span></div></div>;
              })}
            </CardContent></DashboardSection>
        </section>

        <Card className="rounded-[1.75rem] border-froto-green/10 bg-white shadow-md shadow-froto-navy/5">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg text-froto-navy"><ClipboardList className="h-5 w-5 text-froto-green" aria-hidden="true" />Tender activity</CardTitle>
            <p className="text-sm text-slate-500">Full tender management and response history are in My Business.</p>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-slate-50/60 p-4">
              <div>
                <p className="text-xs font-medium text-slate-500">All tenders created</p>
                <p className="mt-1 text-2xl font-semibold text-froto-navy">{allTenderCount}</p>
              </div>
              <Button asChild variant="outline"><Link href="/platform/activity#tenders">View all tenders <ArrowRight className="h-4 w-4" /></Link></Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-slate-50/60 p-4">
              <div>
                <p className="text-xs font-medium text-slate-500">All tender responses</p>
                <p className="mt-1 text-2xl font-semibold text-froto-navy">{responseCount}</p>
              </div>
              <Button asChild variant="outline"><Link href="/platform/activity#awards">View all responses <ArrowRight className="h-4 w-4" /></Link></Button>
            </div>
            <Button asChild variant="outline" className="justify-self-start border-froto-green/15 text-froto-navy"><Link href="/platform#tenders">Open Tender marketplace</Link></Button>
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
