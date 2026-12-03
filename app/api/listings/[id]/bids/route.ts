import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

type BidResult =
  | {
      ok: true;
      bid: {
        id: string;
        amount: number;
        createdAt: string;
      };
      currentBid: number;
      minimumNextBid: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

function isTransactionConflict(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "P2034"
  );
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { userId } = await auth();

  if (!userId) {
    return NextResponse.json(
      { error: "Sign in to place a bid." },
      { status: 401 }
    );
  }

  const { id: listingId } = await params;

  let body: { amount?: unknown };

  try {
    body = (await request.json()) as { amount?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid bid request." }, { status: 400 });
  }

  // Reject malformed JSON shapes before coercion; preserve number/string inputs.
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    (typeof body.amount !== "number" && typeof body.amount !== "string") ||
    // Validate original decimal text before Number() can round or coerce it.
    (typeof body.amount === "string" && !/^\d+(?:\.\d{1,2})?$/.test(body.amount.trim()))
  ) {
    return NextResponse.json(
      { error: "Enter a valid bid amount." },
      { status: 400 }
    );
  }

  const amount = Number(body.amount);

  if (!Number.isFinite(amount) || amount <= 0) {
    return NextResponse.json(
      { error: "Enter a valid bid amount." },
      { status: 400 }
    );
  }

  if (!/^\d+(?:\.\d{1,2})?$/.test(String(amount))) {
    return NextResponse.json(
      { error: "Bid amounts can have no more than two decimal places." },
      { status: 400 }
    );
  }

  // Bid.amount is Decimal(12,2): ten integer digits and two cent digits.
  if (amount > 9_999_999_999.99) {
    return NextResponse.json(
      { error: "Bid amount exceeds the supported maximum." },
      { status: 400 }
    );
  }
  const amountCents = Math.round(amount * 100);

  const user = await prisma.user.findUnique({
    where: {
      clerkId: userId,
    },
    include: {
      companies: {
        take: 1,
        include: {
          company: {
            select: { name: true, verified: true },
          },
        },
      },
    },
  });

  if (!user) {
    return NextResponse.json(
      { error: "Complete your Froto user setup before bidding." },
      { status: 409 }
    );
  }

  const membership = user.companies[0];

  if (!membership) {
    return NextResponse.json(
      { error: "Create or join a company before bidding." },
      { status: 409 }
    );
  }

  let result: BidResult | null = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      result = await prisma.$transaction(
        async (tx): Promise<BidResult> => {
          // Serialize bidding against awards that update this parent listing.
          // Recheck the state and highest bid only after acquiring its lock.
          const locked = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "Listing" WHERE "id" = ${listingId} FOR UPDATE
          `;
          if (locked.length !== 1) {
            return { ok: false, status: 404, error: "Listing not found." };
          }

          const listing = await tx.listing.findUnique({
            where: {
              id: listingId,
            },
          });

          if (!listing) {
            return {
              ok: false,
              status: 404,
              error: "Listing not found.",
            };
          }

          if (listing.status !== "ACTIVE" || listing.awardedBidId) {
            return {
              ok: false,
              status: 409,
              error: "This listing is no longer accepting bids.",
            };
          }

          if (
            listing.biddingClosesAt &&
            listing.biddingClosesAt.getTime() <= Date.now()
          ) {
            return {
              ok: false,
              status: 409,
              error: "Bidding has closed for this listing.",
            };
          }

          if (listing.companyId === membership.companyId) {
            return {
              ok: false,
              status: 400,
              error: "You cannot bid on your own company listing.",
            };
          }

          const highestBid = await tx.bid.findFirst({
            where: {
              listingId,
            },
            orderBy: {
              amount: "desc",
            },
            select: {
              amount: true,
              bidderCompanyId: true,
            },
          });

          const currentBid = highestBid
            ? Number(highestBid.amount)
            : Number(listing.startingBid);
          const increment = Number(listing.minimumBidIncrement);
          // Persisted amounts are Decimal(12,2). Compare in integer cents to
          // avoid rejecting exact-minimum bids due to binary floating point.
          const incrementCents = Math.round(increment * 100);
          const minimumNextBidCents = Math.round(currentBid * 100) + incrementCents;
          const minimumNextBid = minimumNextBidCents / 100;

          if (amountCents < minimumNextBidCents) {
            return {
              ok: false,
              status: 400,
              error: `Minimum next bid is ${minimumNextBid.toFixed(2)}.`,
            };
          }

          const bid = await tx.bid.create({
            data: {
              listingId,
              bidderCompanyId: membership.companyId,
              placedByUserId: user.id,
              amount,
            },
          });

          await tx.notification.create({
            data: {
              companyId: listing.companyId,
              type: "MARKETPLACE_BID_RECEIVED",
              title: "New bid received",
              message: `${membership.company.name}${membership.company.verified ? " (Verified)" : ""} bid ${Number(bid.amount).toLocaleString("en-AU", { style: "currency", currency: "AUD" })} on ${listing.title}.`,
              href: `/platform/listing/${listing.id}`,
              metadata: {
                listingId: listing.id,
                bidId: bid.id,
                bidderCompanyId: membership.companyId,
                amount: Number(bid.amount),
              },
            },
          });

          if (
            highestBid &&
            highestBid.bidderCompanyId !== membership.companyId
          ) {
            await tx.notification.create({
              data: {
                companyId: highestBid.bidderCompanyId,
                type: "OUTBID",
                title: "You have been outbid",
                message: `${listing.title} now has a higher bid.`,
                href: `/platform/listing/${listing.id}`,
                metadata: {
                  listingId: listing.id,
                  previousAmount: Number(highestBid.amount),
                  newAmount: Number(bid.amount),
                },
              },
            });
          }

          return {
            ok: true,
            bid: {
              id: bid.id,
              amount: Number(bid.amount),
              createdAt: bid.createdAt.toISOString(),
            },
            currentBid: Number(bid.amount),
            minimumNextBid: (Math.round(Number(bid.amount) * 100) + incrementCents) / 100,
          };
        },
        {
          isolationLevel: "Serializable",
        }
      );
      break;
    } catch (error) {
      if (isTransactionConflict(error)) {
        if (attempt < 2) continue;
        return NextResponse.json(
          { error: "This listing changed while bidding. Refresh and try again." },
          { status: 409 }
        );
      }

      throw error;
    }
  }

  if (!result) {
    return NextResponse.json(
      { error: "The bid could not be placed. Please try again." },
      { status: 409 }
    );
  }

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  return NextResponse.json(result, { status: 201 });
}
