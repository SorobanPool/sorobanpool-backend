import type { Tier } from '../pools/pricing.js';

export const MAX_TIERS = 5;
export const MAX_VALIDITY_DAYS = 14;
export const PERISHABLE_MAX_VALIDITY_DAYS = 3;
export const PERISHABLE_MAX_LEAD_TIME_HOURS = 24;
export const MIN_PHOTOS = 2;
export const MAX_IMAGES = 10;
/** Total bytes allowed for an offer's images; configurable ops limit to stop image hoarding. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Prices more than this multiple away from the category median are flagged for human review. */
export const PRICE_OUTLIER_FACTOR = 3;

export function normalizeOfferTitle(title: string): string {
  return title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export interface CategoryInfo {
  id: string;
  nameEn: string;
  namePcm: string;
  perishable: boolean;
}

export const CATEGORIES: readonly CategoryInfo[] = [
  { id: 'rice', nameEn: 'Rice', namePcm: 'Rice', perishable: false },
  { id: 'beans', nameEn: 'Beans', namePcm: 'Beans', perishable: false },
  { id: 'garri', nameEn: 'Garri', namePcm: 'Garri', perishable: false },
  { id: 'oil', nameEn: 'Cooking Oil', namePcm: 'Cooking Oil', perishable: false },
  { id: 'sugar', nameEn: 'Sugar', namePcm: 'Sugar', perishable: false },
  { id: 'noodles', nameEn: 'Noodles', namePcm: 'Noodles', perishable: false },
  { id: 'seasoning', nameEn: 'Seasoning', namePcm: 'Seasoning', perishable: false },
  { id: 'beverage', nameEn: 'Beverages', namePcm: 'Drink', perishable: true },
  { id: 'toiletry', nameEn: 'Toiletries', namePcm: 'Toiletry', perishable: false },
  { id: 'fabric', nameEn: 'Fabric & Textiles', namePcm: 'Cloth', perishable: false },
  { id: 'phoneacc', nameEn: 'Phone Accessories', namePcm: 'Phone Tin', perishable: false },
  { id: 'stationery', nameEn: 'Stationery', namePcm: 'Book & Pen', perishable: false },
  { id: 'cement', nameEn: 'Cement', namePcm: 'Cement', perishable: false },
  { id: 'roofing', nameEn: 'Roofing Materials', namePcm: 'Roof Tin', perishable: false },
  { id: 'packaging', nameEn: 'Packaging Materials', namePcm: 'Package Tin', perishable: false },
] as const;

export const ALLOWED_CATEGORIES = CATEGORIES.map((c) => c.id);

export interface CategoryValidationRule {
  maxValidityDays: number;
  maxLeadTimeHours: number;
  requireHandlingInstructions: boolean;
}

/** O(1) category-keyed validation rules; perishable categories enforce shorter windows and handling text. */
export const CATEGORY_VALIDATION_RULES: Readonly<Record<string, CategoryValidationRule>> =
  Object.fromEntries(
    CATEGORIES.map((c) => [
      c.id,
      c.perishable
        ? {
            maxValidityDays: PERISHABLE_MAX_VALIDITY_DAYS,
            maxLeadTimeHours: PERISHABLE_MAX_LEAD_TIME_HOURS,
            requireHandlingInstructions: true,
          }
        : {
            maxValidityDays: MAX_VALIDITY_DAYS,
            maxLeadTimeHours: Number.POSITIVE_INFINITY,
            requireHandlingInstructions: false,
          },
    ]),
  );

/** v1 excludes regulated goods; keep this list conservative and reviewed by ops. */
export const BANNED_KEYWORDS = [
  'alcohol', 'beer', 'wine', 'spirit', 'whisky', 'vodka', 'gin', 'cigarette', 'tobacco', 'snuff',
  'drug', 'tramadol', 'codeine', 'paracetamol', 'antibiotic', 'pesticide', 'herbicide', 'agrochemical',
  'formula milk', 'infant formula', 'baby formula', 'gun', 'firearm', 'ammunition', 'explosive',
];

export interface OfferDraft {
  title: string;
  description: string;
  brand?: string;
  branded: boolean;
  unitLabel: string;
  category: string;
  images: string[];
  tiers: Tier[];
  moq: number;
  maxUnits: number;
  maxPerMember: number;
  leadTimeHours: number;
  handlingInstructions?: string;
  startsAt?: Date;
  validUntil: Date;
}

export interface ValidationResult {
  errors: string[];
  /** Not blocking, but routed to moderation. */
  flags: string[];
}

export function validateTiers(tiers: readonly Tier[], moq: number, maxUnits: number, maxTiers = MAX_TIERS): string[] {
  const errors: string[] = [];
  if (tiers.length < 1 || tiers.length > maxTiers) errors.push(`tiers must have 1 to ${maxTiers} entries`);
  tiers.forEach((t, i) => {
    if (t.unitPrice <= 0n) errors.push(`tier ${i + 1}: price must be positive`);
    if (t.minUnits <= 0) errors.push(`tier ${i + 1}: minUnits must be positive`);
    const prev = tiers[i - 1];
    if (prev && t.minUnits <= prev.minUnits) errors.push(`tier ${i + 1}: minUnits must increase`);
    if (prev && t.unitPrice >= prev.unitPrice) errors.push(`tier ${i + 1}: price must strictly decrease`);
  });
  if (tiers[0] && tiers[0].minUnits !== moq) errors.push('moq must equal the first tier minUnits');
  if (maxUnits < moq) errors.push('maxUnits must be at least moq');
  return errors;
}

export function findBannedKeyword(text: string): string | undefined {
  // Normalize: lowercase, reduce 2+ repeated chars to 1, collapse whitespace
  const normalized = text.toLowerCase()
    .replace(/(.)\1+/g, '$1')       // reduce any repeated char to single
    .replace(/\s+/g, ' ');          // normalize whitespace
  
  for (const keyword of BANNED_KEYWORDS) {
    // Normalize the keyword the same way for matching
    const normalizedKeyword = keyword.toLowerCase().replace(/(.)\1+/g, '$1').replace(/\s+/g, ' ');
    // Build pattern that handles optional spaces within words
    const pattern = new RegExp(`\\b${normalizedKeyword.replace(/ /g, '\\s*')}s?\\b`, 'i');
    if (pattern.test(normalized)) {
      return keyword;
    }
  }
  return undefined;
}

export function validateOffer(
  draft: OfferDraft,
  now: Date,
  categoryMedianPrice?: bigint,
  options?: { isDraft?: boolean; maxTiers?: number },
): ValidationResult {
  const errors = validateTiers(draft.tiers, draft.moq, draft.maxUnits, options?.maxTiers ?? MAX_TIERS);
  const flags: string[] = [];

  const categoryRule = CATEGORY_VALIDATION_RULES[draft.category];
  if (!categoryRule) {
    errors.push(`category "${draft.category}" is not allowed in v1`);
  }
  
  // Issue #70: Require at least MIN_PHOTOS images on publish (drafts may have fewer)
  if (!options?.isDraft && draft.images.length < MIN_PHOTOS) {
    errors.push(`at least ${MIN_PHOTOS} photos are required`);
  }

  // Issue #245: Cap the number of images per offer (drafts and publishes alike)
  if (draft.images.length > MAX_IMAGES) {
    errors.push(`at most ${MAX_IMAGES} images are allowed per offer`);
  }
  
  if (!draft.unitLabel.trim()) errors.push('unit label is required (e.g. "50kg bag")');
  if (draft.branded && !draft.brand?.trim()) errors.push('brand is required for branded goods');
  if (draft.leadTimeHours <= 0) errors.push('lead time must be positive');
  if (
    categoryRule &&
    Number.isFinite(categoryRule.maxLeadTimeHours) &&
    draft.leadTimeHours > categoryRule.maxLeadTimeHours
  ) {
    errors.push(`lead time for "${draft.category}" cannot exceed ${categoryRule.maxLeadTimeHours} hours`);
  }
  if (categoryRule?.requireHandlingInstructions && !draft.handlingInstructions?.trim()) {
    errors.push(`handling instructions are required for perishable category "${draft.category}"`);
  }
  if (draft.maxPerMember <= 0 || draft.maxPerMember > draft.maxUnits) {
    errors.push('maxPerMember must be between 1 and maxUnits');
  }
  
  // Issue #69 & #246: Enforce category-specific or default MAX_VALIDITY_DAYS maximum
  const maxValidityDays = categoryRule?.maxValidityDays ?? MAX_VALIDITY_DAYS;
  const startsAt = draft.startsAt?.getTime();
  if (startsAt !== undefined && !Number.isFinite(startsAt)) errors.push('startsAt must be a valid date');
  const effectiveStart = Math.max(now.getTime(), startsAt !== undefined && Number.isFinite(startsAt) ? startsAt : now.getTime());
  const days = (draft.validUntil.getTime() - effectiveStart) / 86_400_000;
  if (days <= 0) errors.push(draft.startsAt && startsAt !== undefined && startsAt > now.getTime() ? 'validUntil must be after startsAt' : 'validUntil must be in the future');
  if (days > maxValidityDays) errors.push(`offers are valid for at most ${maxValidityDays} days`);

  const banned = findBannedKeyword(`${draft.title} ${draft.description} ${draft.brand ?? ''}`);
  if (banned) errors.push(`"${banned}" is not allowed: regulated goods are excluded from the marketplace`);

  // Issue #65: Flag price outliers for review
  if (categoryMedianPrice && draft.tiers[0]) {
    const p = draft.tiers[0].unitPrice;
    const med = categoryMedianPrice;
    if (p > med * BigInt(PRICE_OUTLIER_FACTOR) || p * BigInt(PRICE_OUTLIER_FACTOR) < med) {
      flags.push('price is far from the category median');
    }
  }
  return { errors, flags };
}

/**
 * Computes the median unit price for each category from live offers.
 * Returns a map of category to median price (in the tier's currency unit).
 * Issue #65: Pure helper for price sanity checks.
 */
export function computeCategoryMedians(
  offers: Array<{ category: string; tiers: Array<{ unitPrice: bigint }> }>,
): Map<string, bigint> {
  const byCategory = new Map<string, bigint[]>();
  
  for (const offer of offers) {
    if (!offer.tiers[0]) continue;
    const prices = byCategory.get(offer.category) ?? [];
    prices.push(offer.tiers[0].unitPrice);
    byCategory.set(offer.category, prices);
  }
  
  const medians = new Map<string, bigint>();
  for (const [category, prices] of byCategory) {
    if (prices.length === 0) continue;
    const sorted = [...prices].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 === 0
      ? (sorted[mid - 1]! + sorted[mid]!) / 2n
      : sorted[mid]!;
    medians.set(category, median);
  }
  
  return medians;
}

/**
 * Checks if an offer's price is an outlier compared to the category median.
 * Issue #65: Returns true if the price is more than PRICE_OUTLIER_FACTOR away from median.
 */
export function isPriceOutlier(
  offerPrice: bigint,
  categoryMedian: bigint | undefined,
): boolean {
  if (!categoryMedian) return false;
  return (
    offerPrice > categoryMedian * BigInt(PRICE_OUTLIER_FACTOR) ||
    offerPrice * BigInt(PRICE_OUTLIER_FACTOR) < categoryMedian
  );
}
