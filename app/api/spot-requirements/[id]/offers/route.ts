import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

async function getOfferContext(id: string, userId: string) {
  const user = await prisma.user.findUnique({ where: { clerkId: userId }, include: { companies: true } });
  if (!user) return { error: NextResponse.json({ error: "Complete your Froto account setup first." }, { status: 409 }) };
  const membership = user.companies[0];
  if (!membership) return { error: NextResponse.json({ error: "Only Froto companies can submit spot offers." }, { status: 403 }) };

  const requirement = await prisma.spotRequirement.findUnique({ where: { id }, select: { id: true, companyId: true, status: true, offersCloseAt: true, awardedOfferId: true } });
  if (!requirement) return { error: NextResponse.json({ error: "Spot requirement not found." }, { status: 404 }) };
  if (requirement.companyId === membership.companyId) return { error: NextResponse.json({ error: "Your company cannot submit an offer to its own requirement." }, { status: 403 }) };
  return { user, membership, requirement };
}

function parseOfferBody(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const body = input as Record<string, unknown>;
  // Keep ordinary decimal strings and numeric amounts; reject coercion and
  // amounts that cannot be stored in the existing Decimal(12,2) column.
  if (typeof body.amount !== "number" && typeof body.amount !== "string") return null;
  if (typeof body.amount === "string" && !/^\d+(?:\.\d{1,2})?$/.test(body.amount.trim())) return null;
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 9_999_999_999.99 ||
      !/^\d+(?:\.\d{1,2})?$/.test(String(amount))) return null;
  const serviceDescription = typeof body.serviceDescription === "string" ? body.serviceDescription.trim().slice(0, 1500) : "";
  const leadTime = typeof body.leadTime === "string" ? body.leadTime.trim().slice(0, 250) : "";
  const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 1000) : "";
  return { amount, serviceDescription, leadTime, notes };
}

function offerWindowError(requirement: { status: string; awardedOfferId: string | null; offersCloseAt: Date | null }) {
  if (requirement.status !== "OPEN" || requirement.awardedOfferId) return NextResponse.json({ error: "This spot requirement is no longer accepting offers." }, { status: 409 });
  if (requirement.offersCloseAt && requirement.offersCloseAt.getTime() <= Date.now()) return NextResponse.json({ error: "The offer period has closed." }, { status: 409 });
  return null;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Sign in with a company account to submit an offer." }, { status: 401 });

  const context = await getOfferContext(id, userId);
  if ("error" in context) return context.error;
  const { user, membership, requirement } = context;
  const windowError = offerWindowError(requirement);
  if (windowError) return windowError;

  let body: unknown;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Invalid offer payload." }, { status: 400 }); }

  const parsed = parseOfferBody(body);
  if (!parsed) return NextResponse.json({ error: "Provide a valid positive offer amount with no more than two decimal places and within the supported maximum." }, { status: 400 });
  const { amount, serviceDescription, leadTime, notes } = parsed;

  // An award writes this parent row. Lock it before the final OPEN/window check:
  // preflight alone permits a delayed INSERT after an award has committed.
  const result = await prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "SpotRequirement" WHERE "id" = ${requirement.id} FOR UPDATE
    `;
    if (lockedRows.length !== 1) {
      return { ok: false as const, status: 404, error: "Spot requirement not found." };
    }

    const current = await tx.spotRequirement.findUnique({
      where: { id: requirement.id },
      select: { id: true, companyId: true, status: true, awardedOfferId: true, offersCloseAt: true },
    });
    if (!current) return { ok: false as const, status: 404, error: "Spot requirement not found." };
    if (current.companyId === membership.companyId) {
      return { ok: false as const, status: 403, error: "Your company cannot submit an offer to its own requirement." };
    }
    if (current.status !== "OPEN" || current.awardedOfferId) {
      return { ok: false as const, status: 409, error: "This spot requirement is no longer accepting offers." };
    }
    if (current.offersCloseAt && current.offersCloseAt.getTime() <= Date.now()) {
      return { ok: false as const, status: 409, error: "The offer period has closed." };
    }

    const created = await tx.spotOffer.create({
      data: {
        spotRequirementId: current.id,
        companyId: membership.companyId,
        submittedByUserId: user.id,
        amount,
        serviceDescription: serviceDescription || null,
        leadTime: leadTime || null,
        notes: notes || null,
      },
    });
    await tx.notification.create({
      data: {
        companyId: current.companyId,
        type: "SPOT_OFFER_RECEIVED",
        title: "New private spot offer",
        message: "A provider submitted a private offer for your spot requirement.",
        href: `/platform/spot-requirements/${current.id}`,
        metadata: { spotRequirementId: current.id, offerId: created.id },
      },
    });
    return { ok: true as const, offer: created };
  }, { isolationLevel: "Serializable" }).catch((error: unknown) => {
    if (typeof error === "object" && error && "code" in error) {
      if (error.code === "P2002") return { ok: false as const, status: 409, error: "Your company has already submitted an offer to this requirement." };
      if (error.code === "P2034") return { ok: false as const, status: 409, error: "This spot requirement changed while submitting. Refresh and try again." };
    }
    throw error;
  });

  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  const offer = result.offer;
  return NextResponse.json({ id: offer.id, amount: Number(offer.amount), status: offer.status, createdAt: offer.createdAt.toISOString(), privacy: "SEALED" }, { status: 201 });
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Sign in with a company account to revise an offer." }, { status: 401 });

  const context = await getOfferContext(id, userId);
  if ("error" in context) return context.error;
  const { user, membership, requirement } = context;
  const windowError = offerWindowError(requirement);
  if (windowError) return windowError;

  const existing = await prisma.spotOffer.findUnique({ where: { spotRequirementId_companyId: { spotRequirementId: requirement.id, companyId: membership.companyId } } });
  if (!existing) return NextResponse.json({ error: "Your company has not submitted an offer to this requirement." }, { status: 404 });
  if (existing.status !== "SUBMITTED") return NextResponse.json({ error: "This offer can no longer be revised." }, { status: 409 });

  let body: unknown;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Invalid offer payload." }, { status: 400 }); }

  const parsed = parseOfferBody(body);
  if (!parsed) return NextResponse.json({ error: "Provide a valid positive offer amount with no more than two decimal places and within the supported maximum." }, { status: 400 });
  const { amount, serviceDescription, leadTime, notes } = parsed;

  // Use the same parent-row lock as POST, before reading or changing an offer.
  // Award writes this parent row; Serializable remains a second conflict guard.
  const offer = await prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "SpotRequirement" WHERE "id" = ${requirement.id} FOR UPDATE
    `;
    if (lockedRows.length !== 1) return null;

    const currentRequirement = await tx.spotRequirement.findUnique({
      where: { id: requirement.id },
      select: { companyId: true, status: true, awardedOfferId: true, offersCloseAt: true },
    });
    if (!currentRequirement || currentRequirement.companyId === membership.companyId ||
      currentRequirement.status !== "OPEN" || currentRequirement.awardedOfferId ||
      (currentRequirement.offersCloseAt && currentRequirement.offersCloseAt.getTime() <= Date.now())) return null;

    const currentOffer = await tx.spotOffer.findUnique({
      where: { spotRequirementId_companyId: { spotRequirementId: requirement.id, companyId: membership.companyId } },
    });
    if (!currentOffer || currentOffer.id !== existing.id || currentOffer.status !== "SUBMITTED") return null;

    const changed = await tx.spotOffer.updateMany({
      where: { id: currentOffer.id, spotRequirementId: requirement.id, companyId: membership.companyId, status: "SUBMITTED" },
      data: { amount, serviceDescription: serviceDescription || null, leadTime: leadTime || null, notes: notes || null, submittedByUserId: user.id },
    });
    if (changed.count !== 1) return null;
    return tx.spotOffer.findUnique({ where: { id: currentOffer.id } });
  }, { isolationLevel: "Serializable" }).catch((error: unknown) => {
    if (typeof error === "object" && error && "code" in error && error.code === "P2034") return null;
    throw error;
  });

  if (!offer) return NextResponse.json({ error: "This offer or requirement changed while you were revising it. Refresh and try again." }, { status: 409 });
  return NextResponse.json({ id: offer.id, amount: Number(offer.amount), serviceDescription: offer.serviceDescription, leadTime: offer.leadTime, notes: offer.notes, status: offer.status, updatedAt: offer.updatedAt.toISOString(), privacy: "SEALED" });
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Sign in to view spot offers." }, { status: 401 });

  const user = await prisma.user.findUnique({ where: { clerkId: userId }, include: { companies: true } });
  if (!user) return NextResponse.json({ error: "Complete your Froto account setup first." }, { status: 409 });
  const membership = user.companies[0];
  if (!membership) return NextResponse.json({ error: "Spot offers are available to Froto companies." }, { status: 403 });

  const requirement = await prisma.spotRequirement.findUnique({ where: { id }, select: { id: true, companyId: true, awardedOfferId: true } });
  if (!requirement) return NextResponse.json({ error: "Spot requirement not found." }, { status: 404 });

  if (requirement.companyId === membership.companyId) {
    const offers = await prisma.spotOffer.findMany({ where: { spotRequirementId: id }, orderBy: { amount: "asc" }, include: { company: { select: { id: true, name: true, verified: true, companyType: true, locations: true } } } });
    const comparison = await Promise.all(offers.map(async (offer) => {
      const [companyReviews, guestReviews, completedJobs, completedGuestJobs] = await Promise.all([
        prisma.review.findMany({ where: { reviewedCompanyId: offer.companyId }, select: { rating: true } }),
        prisma.guestAuctionReview.findMany({ where: { reviewedCompanyId: offer.companyId }, select: { rating: true } }),
        prisma.job.count({ where: { status: "COMPLETED", OR: [{ buyerCompanyId: offer.companyId }, { providerCompanyId: offer.companyId }] } }),
        prisma.guestAuction.count({ where: { status: "COMPLETED", awardedBid: { bidderCompanyId: offer.companyId } } }),
      ]);
      const ratings = [...companyReviews, ...guestReviews].map((review) => review.rating);
      const ratingAverage = ratings.length ? ratings.reduce((sum, value) => sum + value, 0) / ratings.length : null;
      return { id: offer.id, amount: Number(offer.amount), serviceDescription: offer.serviceDescription, leadTime: offer.leadTime, notes: offer.notes, status: offer.status, createdAt: offer.createdAt.toISOString(), company: { ...offer.company, ratingAverage, reviewCount: ratings.length, completedJobs: completedJobs + completedGuestJobs }, awarded: requirement.awardedOfferId === offer.id };
    }));
    return NextResponse.json({ viewerType: "OWNER", privacy: "OWNER_CAN_COMPARE_ALL", offers: comparison });
  }

  const ownOffer = await prisma.spotOffer.findUnique({ where: { spotRequirementId_companyId: { spotRequirementId: id, companyId: membership.companyId } } });
  return NextResponse.json({ viewerType: "PROVIDER", privacy: "SEALED", ownOffer: ownOffer ? { id: ownOffer.id, amount: Number(ownOffer.amount), serviceDescription: ownOffer.serviceDescription, leadTime: ownOffer.leadTime, notes: ownOffer.notes, status: ownOffer.status, createdAt: ownOffer.createdAt.toISOString(), updatedAt: ownOffer.updatedAt.toISOString(), awarded: requirement.awardedOfferId === ownOffer.id } : null });
}
