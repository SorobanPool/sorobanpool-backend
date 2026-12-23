ALTER TABLE "Offer"
ADD COLUMN "duplicateOverride" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "OfferViewDaily" (
    "offerId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "OfferViewDaily_pkey" PRIMARY KEY ("offerId", "day")
);

CREATE INDEX "OfferViewDaily_day_idx" ON "OfferViewDaily"("day");

ALTER TABLE "OfferViewDaily"
ADD CONSTRAINT "OfferViewDaily_offerId_fkey"
FOREIGN KEY ("offerId") REFERENCES "Offer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
