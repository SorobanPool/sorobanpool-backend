import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, HttpCode, HttpStatus, Inject, NotFoundException, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { z } from 'zod';
import { type Prisma } from '../generated/prisma/client.js';
import { offerHash } from '../catalog/offer.js';
import { validateOffer, computeCategoryMedians, isPriceOutlier, CATEGORIES, MAX_IMAGES, MAX_IMAGE_BYTES } from '../catalog/offer-validation.js';
import { normalizeOfferTitle } from '../catalog/offer-validation.js';
import { combineQuotes, convertTiers, FxDivergenceError } from '../fx/fx.js';
import type { Tier } from '../pools/pricing.js';
import { type AuthedUser, CurrentUser, parse, Public, Roles } from './http.js';
import { CACHE_CONTROL } from './http-setup.js';
import { SERVICES, type Services } from './services.js';
import type { Request, Response } from 'express';
import { createHash } from 'crypto';
import type { PrismaClient } from '../generated/prisma/client.js';

const tierNgn = z.object({ minUnits: z.number().int().positive(), priceNgn: z.string().regex(/^\d+$/, 'whole naira, digits only') });
const offerBody = z.object({
  title: z.string().min(3).max(120), brand: z.string().max(80).optional(), branded: z.boolean().default(false),
  description: z.string().min(3).max(2000), unitLabel: z.string().min(1).max(60), category: z.string().min(1).max(20),
  perishable: z.boolean().default(false), images: z.array(z.string().min(1)).max(MAX_IMAGES),
  tiersNgn: z.array(tierNgn).min(1), moq: z.number().int().positive(), maxUnits: z.number().int().positive(),
  maxPerMember: z.number().int().positive(), leadTimeHours: z.number().int().positive(),
  deliveryAreas: z.array(z.object({ state: z.string(), lga: z.string().optional() })).min(1),
  startsAt: z.string().datetime({ offset: true }).transform((value) => new Date(value)).optional(),
  validUntil: z.coerce.date(),
});
type OfferBody = z.infer<typeof offerBody>;

export const tiersUsdcToJson = (t: Tier[]) => t.map((x) => ({ minUnits: x.minUnits, unitPrice: x.unitPrice.toString() }));
export const tiersUsdcFromJson = (j: unknown): Tier[] =>
  (j as { minUnits: number; unitPrice: string }[]).map((t) => ({ minUnits: t.minUnits, unitPrice: BigInt(t.unitPrice) }));

function check(b: OfferBody, now: Date, maxTiers: number, options?: { isDraft?: boolean }) {
  const tiers: Tier[] = b.tiersNgn.map((t) => ({ minUnits: t.minUnits, unitPrice: BigInt(t.priceNgn) }));
  const r = validateOffer({ ...b, tiers }, now, undefined, { ...options, maxTiers });
  if (r.errors.length) {
    const tierIssue = r.errors.find((issue) => issue.startsWith('tiers '));
    throw new BadRequestException({
      error: 'OFFER_INVALID',
      issues: r.errors,
      ...(tierIssue ? { fields: { tiersNgn: tierIssue } } : {}),
    });
  }
  return r.flags;
}

/**
 * Generate an ETag from offer data for conditional GET support.
 * Issue #68: ETag generation for caching.
 */
function generateETag(data: unknown): string {
  const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  return `"${hash.substring(0, 16)}"`;
}

/**
 * Check if the request's If-None-Match header matches the ETag.
 * Issue #68: Conditional GET support.
 */
function checkETag(req: Request, etag: string): boolean {
  const ifNoneMatch = req.headers['if-none-match'];
  if (!ifNoneMatch) return false;
  const tags = ifNoneMatch.split(',').map((t) => t.trim());
  return tags.includes(etag) || tags.includes('*');
}

/**
 * Create an immutable revision snapshot for an offer.
 * Issue #71: Record offer revision history.
 */
async function createOfferRevision(
  prisma: PrismaClient,
  offerId: string,
  actorId: string,
  action: 'CREATE' | 'UPDATE' | 'PUBLISH' | 'ARCHIVE' | 'UNARCHIVE',
  snapshot: Prisma.InputJsonValue
): Promise<void> {
  await prisma.offerRevision.create({
    data: {
      offerId,
      actorId,
      action,
      snapshot,
    },
  });
}

@Controller()
export class CatalogController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  private async supplierWallet(userId: string): Promise<string> {
    const u = await this.s.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!u.walletAddress) throw new BadRequestException({ error: 'NO_WALLET', message: 'Bind a wallet first' });
    return u.walletAddress;
  }

  private async mine(id: string, userId: string) {
    const o = await this.s.prisma.offer.findUnique({ where: { id } });
    if (!o) throw new NotFoundException('offer not found');
    if (o.supplierId !== userId) throw new ForbiddenException('not your offer');
    return o;
  }

  /** Public cacheable list of allowed categories with display names (EN and PCM) and perishability flag. */
  @Public() @Get('categories') @Header('Cache-Control', CACHE_CONTROL.catalog)
  listCategories() {
    return CATEGORIES;
  }

  @Roles('SUPPLIER') @Post('offers')
  async create(@CurrentUser() u: AuthedUser, @Body() body: unknown) {
    const b = parse(offerBody, body);
    // Issue #70: Drafts may have fewer than MIN_PHOTOS images
    const flags = check(b, this.s.now(), this.s.env.OFFER_MAX_TIERS, { isDraft: true });
    const { branded: _branded, ...rest } = b;
    const offer = await this.s.prisma.offer.create({
      data: { ...rest, startsAt: b.startsAt ?? this.s.now(), supplierId: u.id, tiersNgn: b.tiersNgn, tiersUsdc: [], fxQuoteId: '', offerHash: '', deliveryAreas: b.deliveryAreas, status: 'DRAFT', priceOutlierFlag: false },
    });
    
    // Issue #71: Record revision on create
    await createOfferRevision(this.s.prisma, offer.id, u.id, 'CREATE', offer as Prisma.InputJsonValue);
    
    return { id: offer.id, status: offer.status, flags };
  }

  @Roles('SUPPLIER') @Patch('offers/:id')
  async update(@CurrentUser() u: AuthedUser, @Param('id') id: string, @Body() body: unknown) {
    const o = await this.mine(id, u.id);
    if (o.status !== 'DRAFT') throw new BadRequestException({ error: 'NOT_DRAFT', message: 'Only drafts can be edited; publish a new offer instead' });
    const b = parse(offerBody, body);
    // Issue #70: Drafts may have fewer than MIN_PHOTOS images
    check({ ...b, startsAt: b.startsAt ?? o.startsAt }, this.s.now(), this.s.env.OFFER_MAX_TIERS, { isDraft: true });
    const { branded: _branded, ...rest } = b;
    const updatedOffer = await this.s.prisma.offer.update({ where: { id }, data: { ...rest, tiersNgn: b.tiersNgn, deliveryAreas: b.deliveryAreas } });
    
    // Issue #71: Record revision on update
    await createOfferRevision(this.s.prisma, id, u.id, 'UPDATE', updatedOffer as Prisma.InputJsonValue);
    
    return { id };
  }

  /** Converts naira tiers to USDC at the current FX quote and fixes the offer hash. Blocked on FX divergence. */
  private async price(o: { id: string; supplierId: string; title: string; brand: string | null; unitLabel: string; category: string; perishable: boolean; tiersNgn: unknown; moq: number; maxUnits: number; maxPerMember: number; leadTimeHours: number; startsAt: Date }, validUntil: Date) {
    const supplier = await this.s.prisma.supplierProfile.findUnique({ where: { userId: o.supplierId } });
    if (supplier?.kybStatus !== 'APPROVED') throw new ForbiddenException({ error: 'KYB_REQUIRED', message: 'Only verified suppliers can publish offers' });
    const supplierAddress = await this.supplierWallet(o.supplierId);
    let quote;
    try {
      quote = combineQuotes(await this.s.fx.quotes(), this.s.now());
    } catch (e) {
      if (e instanceof FxDivergenceError) throw new BadRequestException({ error: 'FX_DIVERGENCE', message: e.message });
      throw e;
    }
    const tiers = convertTiers((o.tiersNgn as { minUnits: number; priceNgn: string }[]).map((t) => ({ minUnits: t.minUnits, priceNgn: BigInt(t.priceNgn) })), quote.rate);
    const fx = await this.s.prisma.fxQuote.create({ data: { pair: 'NGN/USD', rate: quote.rate.toString(), sources: { quotes: quote.sources, divergence: quote.divergence } as unknown as Prisma.InputJsonValue } });
    const hash = offerHash({
      supplierAddress, title: o.title, brand: o.brand ?? undefined, unitLabel: o.unitLabel, category: o.category, perishable: o.perishable,
      tiers, moq: o.moq, maxUnits: o.maxUnits, maxPerMember: o.maxPerMember, leadTimeHours: o.leadTimeHours, validUntil,
      startsAt: o.startsAt,
    });
    return { tiersUsdc: tiersUsdcToJson(tiers), fxQuoteId: fx.id, offerHash: hash, rate: quote.rate };
  }

  @Roles('SUPPLIER') @Post('offers/:id/publish') @HttpCode(200)
  async publish(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    const o = await this.mine(id, u.id);
    if (o.status !== 'DRAFT') throw new BadRequestException({ error: 'NOT_DRAFT', message: 'Already published' });
    if (!o.duplicateOverride) {
      const activeOffers = await this.s.prisma.offer.findMany({
        where: { supplierId: u.id, status: 'LIVE', validUntil: { gt: this.s.now() } },
        select: { id: true, title: true },
      });
      if (activeOffers.some((active) => normalizeOfferTitle(active.title) === normalizeOfferTitle(o.title))) {
        throw new BadRequestException({
          error: 'DUPLICATE_ACTIVE_OFFER',
          message: 'An active offer with this title already exists',
          fields: { title: 'An active offer with this title already exists' },
        });
      }
    }
    const publishedTierCount = (o.tiersNgn as unknown[]).length;
    if (publishedTierCount > this.s.env.OFFER_MAX_TIERS) {
      throw new BadRequestException({
        error: 'OFFER_INVALID',
        issues: [`tiers must have 1 to ${this.s.env.OFFER_MAX_TIERS} entries`],
        fields: { tiersNgn: `tiers must not contain more than ${this.s.env.OFFER_MAX_TIERS} entries` },
      });
    }
    
    // Issue #69: Re-check validUntil against current time on publish
    if (o.validUntil <= this.s.now()) throw new BadRequestException({ error: 'EXPIRED', message: 'validUntil is in the past' });
    
    // Issue #70: Validate that we have at least MIN_PHOTOS images and they belong to the supplier
    if (o.images.length < 2) {
      throw new BadRequestException({ error: 'OFFER_INVALID', issues: ['at least 2 photos are required'] });
    }
    
    // Issue #70: Check that all image keys exist and are owned by the supplier
    let totalImageBytes = 0n;
    for (const imageKey of o.images) {
      const evidence = await this.s.prisma.evidence.findFirst({
        where: { 
          id: imageKey, 
          ownerId: o.supplierId, 
          kind: 'PRODUCT',
          NOT: { sha256: '' },
        },
      });
      if (!evidence) {
        throw new BadRequestException({ 
          error: 'INVALID_IMAGE', 
          message: `Image "${imageKey}" does not exist or is not owned by you` 
        });
      }
      if (evidence.declaredSize) totalImageBytes += BigInt(evidence.declaredSize);
    }

    // Issue #245: Reject offers whose total image bytes exceed the configurable limit
    if (totalImageBytes > BigInt(MAX_IMAGE_BYTES)) {
      throw new BadRequestException({ 
        error: 'IMAGE_SIZE_LIMIT', 
        message: `total image size exceeds the ${MAX_IMAGE_BYTES} byte limit` 
      });
    }
    
    // Issue #65: Compute category median and check for price outliers
    const liveOffers = await this.s.prisma.offer.findMany({
      where: { status: 'LIVE', category: o.category, startsAt: { lte: this.s.now() }, validUntil: { gt: this.s.now() } },
      select: { category: true, tiersNgn: true },
    });
    
    const categoryTiers = liveOffers.map((offer) => ({
      category: offer.category,
      tiers: (offer.tiersNgn as { minUnits: number; priceNgn: string }[]).map((t) => ({
        unitPrice: BigInt(t.priceNgn),
      })),
    }));
    
    const medians = computeCategoryMedians(categoryTiers);
    const categoryMedian = medians.get(o.category);
    const firstTierPrice = (o.tiersNgn as { minUnits: number; priceNgn: string }[])[0];
    const priceOutlierFlag = firstTierPrice 
      ? isPriceOutlier(BigInt(firstTierPrice.priceNgn), categoryMedian)
      : false;
    
    const p = await this.price(o, o.validUntil);
    const publishedOffer = await this.s.prisma.offer.update({ 
      where: { id }, 
      data: { 
        tiersUsdc: p.tiersUsdc, 
        fxQuoteId: p.fxQuoteId, 
        offerHash: p.offerHash, 
        status: 'LIVE',
        priceOutlierFlag,
      } 
    });
    
    // Issue #71: Record revision on publish
    await createOfferRevision(this.s.prisma, id, u.id, 'PUBLISH', publishedOffer as Prisma.InputJsonValue);
    
    return { id, status: 'LIVE', offerHash: p.offerHash, ngnPerUsd: p.rate, tiersUsdc: p.tiersUsdc, priceOutlierFlag };
  }

  /** Re-quotes FX (and extends validity, max 14 days) for a live or expired offer. */
  @Roles('SUPPLIER') @Post('offers/:id/refresh-fx') @HttpCode(200)
  async refresh(@CurrentUser() u: AuthedUser, @Param('id') id: string, @Body() body: unknown) {
    const o = await this.mine(id, u.id);
    if (o.status === 'TAKEN_DOWN' || o.status === 'DRAFT') throw new BadRequestException({ error: 'BAD_STATE', message: 'Publish the draft or contact support' });
    const { validUntil } = parse(z.object({ validUntil: z.coerce.date() }), body);
    // Issue #69: Enforce MAX_VALIDITY_DAYS on refresh
    const effectiveStart = Math.max(this.s.now().getTime(), o.startsAt.getTime());
    const days = (validUntil.getTime() - effectiveStart) / 86_400_000;
    if (days <= 0 || days > 14) throw new BadRequestException({ error: 'BAD_VALIDITY', message: 'validUntil must be within 14 days' });
    const p = await this.price(o, validUntil);
    await this.s.prisma.offer.update({ where: { id }, data: { tiersUsdc: p.tiersUsdc, fxQuoteId: p.fxQuoteId, offerHash: p.offerHash, validUntil, status: 'LIVE' } });
    return { id, status: 'LIVE', offerHash: p.offerHash, ngnPerUsd: p.rate };
  }

  /**
   * Issue #241: Archive a live offer instead of deleting it. Pools keep their offer snapshot, and the offer
   * disappears from public lists until it is unarchived. Allowed only while it is still within its validity.
   */
  @Roles('SUPPLIER') @Post('offers/:id/archive') @HttpCode(200)
  async archive(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    const o = await this.mine(id, u.id);
    if (o.status !== 'LIVE') throw new BadRequestException({ error: 'BAD_STATE', message: 'Only live offers can be archived' });
    if (o.validUntil <= this.s.now()) throw new BadRequestException({ error: 'EXPIRED', message: 'Offer has expired' });
    const archived = await this.s.prisma.offer.update({ where: { id }, data: { status: 'ARCHIVED', archivedAt: this.s.now() } });
    await createOfferRevision(this.s.prisma, id, u.id, 'ARCHIVE', archived as Prisma.InputJsonValue);
    return { id, status: 'ARCHIVED', archivedAt: archived.archivedAt };
  }

  /** Issue #241: Unarchive an archived offer, allowed only before its expiry. */
  @Roles('SUPPLIER') @Post('offers/:id/unarchive') @HttpCode(200)
  async unarchive(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    const o = await this.mine(id, u.id);
    if (o.status !== 'ARCHIVED') throw new BadRequestException({ error: 'BAD_STATE', message: 'Only archived offers can be unarchived' });
    if (o.validUntil <= this.s.now()) throw new BadRequestException({ error: 'EXPIRED', message: 'Offer has expired' });
    const restored = await this.s.prisma.offer.update({ where: { id }, data: { status: 'LIVE', archivedAt: null } });
    await createOfferRevision(this.s.prisma, id, u.id, 'UNARCHIVE', restored as Prisma.InputJsonValue);
    return { id, status: 'LIVE' };
  }

  /** Current NGN per USD from the configured sources, so the offer form can preview USDC prices. Blocked on divergence. */
  @Public() @Get('fx/quote')
  async fxQuote() {
    try {
      const q = combineQuotes(await this.s.fx.quotes(), this.s.now());
      return { ngnPerUsd: q.rate, sources: q.sources.length, at: q.at.toISOString(), ttlSeconds: 60 };
    } catch (e) {
      if (e instanceof FxDivergenceError) throw new BadRequestException({ error: 'FX_DIVERGENCE', message: e.message });
      throw e;
    }
  }

  @Public() @Get('offers') @Header('Cache-Control', CACHE_CONTROL.catalog)
  async list(@Query() q: Record<string, string | undefined>, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const now = this.s.now();
    const query = parse(z.object({
      category: z.string().optional(),
      q: z.string().optional(),
      state: z.string().optional(),
      lga: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      cursor: z.string().optional(),
    }), q ?? {});
    
    const where: Prisma.OfferWhereInput = { status: 'LIVE', startsAt: { lte: now }, validUntil: { gt: now } };
    if (query.category) where.category = query.category;
    if (query.q) where.title = { contains: query.q, mode: 'insensitive' };
    
    const rows = await this.s.prisma.offer.findMany({ 
      where, 
      orderBy: { createdAt: 'desc' }, 
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    
    const inArea = (areas: unknown) => {
      const a = areas as { state: string; lga?: string }[];
      return (!query.state || a.some((x) => x.state.toLowerCase() === query.state!.toLowerCase())) && (!query.lga || a.some((x) => !x.lga || x.lga.toLowerCase() === query.lga!.toLowerCase()));
    };
    
    const page = rows.slice(0, query.limit);
    const hasMore = rows.length > query.limit;
    
    if (hasMore) {
      const nextCursor = page[page.length - 1]!.id;
      res.setHeader('X-Next-Cursor', nextCursor);
    }
    
    const result = page.filter((r) => inArea(r.deliveryAreas)).map(publicOffer);
    
    // Issue #68: ETag support for conditional GET
    const etag = generateETag(result);
    res.setHeader('ETag', etag);
    
    if (checkETag(req, etag)) {
      res.status(HttpStatus.NOT_MODIFIED);
      return;
    }
    
    return result;
  }

  @Public() @Get('offers/:id') @Header('Cache-Control', CACHE_CONTROL.catalog)
  async one(@Param('id') id: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const o = await this.s.prisma.offer.findUnique({ where: { id } });
    if (!o || o.status === 'DRAFT' || o.status === 'ARCHIVED' || o.startsAt > this.s.now()) throw new NotFoundException('offer not found');
    const day = this.s.now().toISOString().slice(0, 10);
    await this.s.prisma.$executeRaw`
      INSERT INTO "OfferViewDaily" ("offerId", "day", "count")
      VALUES (${id}, ${day}::date, 1)
      ON CONFLICT ("offerId", "day") DO UPDATE
      SET "count" = "OfferViewDaily"."count" + 1
    `;
    const result = publicOffer(o);
    
    // Issue #68: ETag support for conditional GET
    const etag = generateETag(result);
    res.setHeader('ETag', etag);
    
    if (checkETag(req, etag)) {
      res.status(HttpStatus.NOT_MODIFIED);
      return;
    }
    
    return result;
  }

  @Roles('SUPPLIER') @Get('offers/:id/views')
  async views(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    await this.mine(id, u.id);
    const rows = await this.s.prisma.$queryRaw<Array<{ day: Date; count: number }>>`
      SELECT "day", "count"
      FROM "OfferViewDaily"
      WHERE "offerId" = ${id}
      ORDER BY "day" DESC
    `;
    return { offerId: id, daily: rows.map((row) => ({ day: row.day.toISOString().slice(0, 10), count: row.count })) };
  }

  /**
   * Get revision history for an offer.
   * Issue #71: Access control - only owner and admins can view revisions.
   */
  @Roles('SUPPLIER', 'ADMIN') @Get('offers/:id/revisions')
  async getRevisions(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    const o = await this.s.prisma.offer.findUnique({ where: { id } });
    if (!o) throw new NotFoundException('offer not found');
    
    // Check access: only owner or admin can view revisions
    const isAdmin = u.roles.includes('ADMIN');
    if (!isAdmin && o.supplierId !== u.id) {
      throw new ForbiddenException('not your offer');
    }
    
    const revisions = await this.s.prisma.offerRevision.findMany({
      where: { offerId: id },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        actorId: true,
        action: true,
        snapshot: true,
        createdAt: true,
      },
    });
    
    return { offerId: id, revisions };
  }
}

/** A product photo as offers expose it (#104): the full WebP and a 320px thumbnail for low-bandwidth clients. */
export const imageRef = (id: string) => ({ id, url: `/v1/images/${id}`, thumb: `/v1/images/${id}?w=320` });

export function publicOffer(o: Prisma.OfferGetPayload<object>) {
  return {
    id: o.id, supplierId: o.supplierId, title: o.title, brand: o.brand, description: o.description, unitLabel: o.unitLabel,
    category: o.category, perishable: o.perishable, images: o.images.map(imageRef), tiersNgn: o.tiersNgn, tiersUsdc: o.tiersUsdc, moq: o.moq,
    maxUnits: o.maxUnits, maxPerMember: o.maxPerMember, leadTimeHours: o.leadTimeHours, deliveryAreas: o.deliveryAreas,
    startsAt: o.startsAt, validUntil: o.validUntil, offerHash: o.offerHash, status: o.status,
  };
}
