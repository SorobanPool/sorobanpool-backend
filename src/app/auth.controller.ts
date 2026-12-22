import { Body, Controller, Get, HttpCode, Inject, Patch, Post, Put, Query } from '@nestjs/common';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { credentialIdBytes, p256PublicKeyFromCose, WalletKeyError } from '../wallets/smart-wallet.js';
import { mask, normalizeDisplayName } from '../common/pii.js';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AuthError } from '../auth/otp.service.js';
import { normalizeNgPhone } from '../auth/phone.js';
import { type AuthedUser, CurrentUser, parse, Public, FreshAuth } from './http.js';
import { devInbox, SERVICES, type Services } from './services.js';
import { StrictRateLimit } from './rate-limit.js';

export async function rolesOf(s: Services, userId: string): Promise<string[]> {
  return (await s.prisma.userRole.findMany({ where: { userId } })).map((r) => r.role);
}

/** A supplier's on-chain reputation, projected from `rep.rep_upd` (#262). Tier 0 until the contract emits a change. */
export interface SupplierReputation {
  tier: number;
  /** Ledger and close time of the event that set the tier; null when no event has been projected yet. */
  lastEventLedger: number | null;
  updatedAt: Date | null;
}

/** Reputation of each wallet in its Supplier role, keyed by wallet; wallets without a projected row get tier 0. */
export async function supplierReputations(s: Services, wallets: (string | null | undefined)[]): Promise<Map<string, SupplierReputation>> {
  const subjects = [...new Set(wallets.filter((w): w is string => !!w))];
  const rows = subjects.length ? await s.prisma.reputationTier.findMany({ where: { role: 'Supplier', subject: { in: subjects } } }) : [];
  const out = new Map<string, SupplierReputation>(subjects.map((w) => [w, { tier: 0, lastEventLedger: null, updatedAt: null }]));
  for (const r of rows) out.set(r.subject, { tier: r.tier, lastEventLedger: r.lastEventLedger, updatedAt: r.updatedAt });
  return out;
}

const phoneList = (csv: string) => new Set(csv.split(',').map((p) => normalizeNgPhone(p.trim())).filter((p): p is string => !!p));

/** Request bodies, exported so openapi.spec.ts checks the OpenAPI schemas (#152) and examples (#178) against exactly what the handlers parse. */
export const otpRequestBody = z.object({ phone: z.string() });
export const otpVerifyBody = z.object({ phone: z.string(), code: z.string().regex(/^\d{6}$/) });
export const refreshBody = z.object({ refreshToken: z.string().min(10) });

@Controller('auth')
export class AuthController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @StrictRateLimit() @Public() @Post('otp/request') @HttpCode(200)
  async request(@Body() body: unknown) {
    const { phone } = parse(otpRequestBody, body);
    const r = await this.s.otp.request(phone);
    // Dev only (the env loader refuses OTP_DEV_ECHO in production): echo the code so scripts can log in.
    const devCode = this.s.env.OTP_DEV_ECHO ? devInbox.get(r.phone) : undefined;
    return { phone: r.phone, ...(devCode ? { devCode } : {}) };
  }

  @StrictRateLimit() @Public() @Post('otp/verify') @HttpCode(200)
  async verify(@Body() body: unknown) {
    const { phone, code } = parse(otpVerifyBody, body);
    const normalised = await this.s.otp.verify(phone, code);
    let user = await this.s.prisma.user.findUnique({ where: { phone: normalised } });
    if (!user) {
      user = await this.s.prisma.user.create({ data: { phone: normalised, roles: { create: [{ role: 'TRADER' }] } } });
    }
    // Development bootstrap only; the env loader refuses these lists in production.
    for (const [role, list] of [['ADMIN', this.s.env.BOOTSTRAP_ADMIN_PHONES], ['ARBITER', this.s.env.BOOTSTRAP_ARBITER_PHONES]] as const) {
      if (phoneList(list).has(normalised)) {
        await this.s.prisma.userRole.upsert({ where: { userId_role: { userId: user.id, role } }, create: { userId: user.id, role }, update: {} });
      }
    }
    const roles = await rolesOf(this.s, user.id);
    return { user: { id: user.id, phone: user.phone, walletAddress: user.walletAddress }, roles, ...(await this.s.tokens.issue(user.id, roles)) };
  }

  @Public() @Post('refresh') @HttpCode(200)
  async refresh(@Body() body: unknown) {
    const { refreshToken } = parse(refreshBody, body);
    return this.s.tokens.refresh(refreshToken, (id) => rolesOf(this.s, id));
  }

  @Public() @Post('logout') @HttpCode(204)
  async logout(@Body() body: unknown) {
    const { refreshToken } = parse(refreshBody, body);
    await this.s.tokens.logout(refreshToken);
  }

  /** Revoke every device session and write one audit record atomically. Bearer auth is required. */
  @Post('logout-all') @HttpCode(204)
  async logoutAll(@CurrentUser() user: AuthedUser): Promise<void> {
    const at = this.s.now();
    await this.s.prisma.$transaction(async (db) => {
      const { count } = await db.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: at },
      });
      await db.auditLog.create({
        data: { actorId: user.id, action: 'auth.logout_all', target: user.id, data: { revokedSessions: count } },
      });
    });
  }
}

const challenges = new Map<string, { nonce: string; expires: number }>();

/** #236: one normalisation for display names; the failure code is returned as the field's message. */
export const displayNameSchema = z.string().max(1000).transform((raw, ctx) => {
  const r = normalizeDisplayName(raw);
  if (r.ok) return r.value;
  ctx.addIssue({ code: 'custom', message: r.error });
  return z.NEVER;
});

@Controller()
export class UsersController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get('me')
  async me(@CurrentUser() u: AuthedUser) {
    const user = await this.s.prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    return { id: user.id, phone: user.phone, displayName: user.displayName, language: user.language, walletAddress: user.walletAddress, status: user.status, roles: await rolesOf(this.s, u.id) };
  }

  @Patch('me')
  async update(@CurrentUser() u: AuthedUser, @Body() body: unknown) {
    const b = parse(z.object({ displayName: displayNameSchema.optional(), language: z.enum(['EN', 'PCM', 'HA', 'YO', 'IG']).optional() }), body);
    await this.s.prisma.user.update({ where: { id: u.id }, data: b });
    return this.me(u);
  }

  /** Where the trader trades. `cluster` (a slug of the market) lets organizers restrict a pool to one market. */
  @Put('me/profile')
  async setProfile(@CurrentUser() u: AuthedUser, @Body() body: unknown) {
    const b = parse(z.object({ market: z.string().min(2).max(80), state: z.string().min(2).max(40), lga: z.string().min(2).max(60) }), body);
    const cluster = b.market.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30);
    const row = await this.s.prisma.traderProfile.upsert({ where: { userId: u.id }, create: { userId: u.id, ...b, cluster }, update: { ...b, cluster } });
    return { market: row.market, state: row.state, lga: row.lga, cluster: row.cluster };
  }

  @Get('me/profile')
  async getProfile(@CurrentUser() u: AuthedUser) {
    return (await this.s.prisma.traderProfile.findUnique({ where: { userId: u.id } })) ?? null;
  }

  /** Step 1 of wallet binding: a random challenge the wallet must sign. */
  @Get('wallets/challenge')
  challenge(@CurrentUser() u: AuthedUser) {
    const nonce = randomBytes(32).toString('base64url');
    const expires = this.s.now().getTime() + 5 * 60_000;
    challenges.set(u.id, { nonce, expires });
    return { challenge: nonce, expiresAt: new Date(expires).toISOString() };
  }

  /**
   * Step 2: binds a classic Stellar account (device key) after proof of possession (ed25519 signature over the
   * challenge). This is the testnet fallback for browsers without passkeys; passkey wallets use `POST /wallets/passkey`
   * (a contract address cannot sign this challenge, so it is refused here).
   */
  @FreshAuth() @Post('wallets') @HttpCode(200)
  async bind(@CurrentUser() u: AuthedUser, @Body() body: unknown) {
    const { address, signature } = parse(z.object({ address: z.string(), signature: z.string() }), body);
    if (StrKey.isValidContract(address)) throw new AuthError('USE_PASSKEY_WALLET', 'Passkey wallets are created with POST /wallets/passkey');
    if (!StrKey.isValidEd25519PublicKey(address)) throw new AuthError('INVALID_ADDRESS', 'Invalid Stellar address');
    const ch = challenges.get(u.id);
    if (!ch || ch.expires < this.s.now().getTime()) throw new AuthError('CHALLENGE_EXPIRED', 'Request a new wallet challenge');
    if (!Keypair.fromPublicKey(address).verify(Buffer.from(ch.nonce), Buffer.from(signature, 'base64'))) {
      throw new AuthError('BAD_SIGNATURE', 'Signature does not match the challenge');
    }
    challenges.delete(u.id);
    const taken = await this.s.prisma.user.findUnique({ where: { walletAddress: address } });
    if (taken && taken.id !== u.id) throw new AuthError('WALLET_TAKEN', 'This wallet belongs to another account');
    await this.s.prisma.user.update({ where: { id: u.id }, data: { walletAddress: address } });
    return { walletAddress: address };
  }

  /**
   * Creates the user's passkey wallet (contracts ADR 0006): a smart_wallet contract controlled by a passkey the user
   * registered here, so the public key was verified by our WebAuthn registration (attestation, origin, RP ID) and
   * is theirs. The sponsor deploys it and pays; the user has no seed phrase, no XLM and nothing to back up.
   * Idempotent: a retry returns the same address.
   */
  @FreshAuth() @Post('wallets/passkey') @HttpCode(200)
  async createPasskeyWallet(@CurrentUser() u: AuthedUser, @Body() body: unknown) {
    const { passkeyId } = parse(z.object({ passkeyId: z.string().min(1) }), body);
    const user = await this.s.prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    const pk = await this.s.prisma.passkey.findUnique({ where: { id: passkeyId } });
    if (!pk || pk.userId !== u.id) throw new AuthError('PASSKEY_NOT_FOUND', 'Register this passkey first');
    let publicKey: Buffer;
    try {
      publicKey = p256PublicKeyFromCose(new Uint8Array(pk.publicKey));
    } catch (e) {
      if (e instanceof WalletKeyError) throw new AuthError(e.code, e.message);
      throw e;
    }
    if (user.walletAddress && !StrKey.isValidContract(user.walletAddress)) {
      throw new AuthError('WALLET_EXISTS', 'This account already uses a device wallet');
    }
    const { address, created } = await this.s.chain.deployWallet(credentialIdBytes(pk.credentialId), publicKey);
    if (user.walletAddress && user.walletAddress !== address) throw new AuthError('WALLET_EXISTS', 'This account already has a passkey wallet');
    const taken = await this.s.prisma.user.findUnique({ where: { walletAddress: address } });
    if (taken && taken.id !== u.id) throw new AuthError('WALLET_TAKEN', 'This wallet belongs to another account');
    await this.s.prisma.user.update({ where: { id: u.id }, data: { walletAddress: address } });
    return { walletAddress: address, created, credentialId: pk.credentialId };
  }

  @Post('suppliers/apply') @HttpCode(200)
  async apply(@CurrentUser() u: AuthedUser, @Body() body: unknown) {
    const b = parse(z.object({
      businessName: z.string().min(2), cacNumber: z.string().min(5), address: z.string().min(5),
      state: z.string(), lga: z.string(), categories: z.array(z.string()).min(1),
      deliveryAreas: z.array(z.object({ state: z.string(), lga: z.string().optional() })).min(1),
      bankName: z.string().optional(), bankAccountMasked: z.string().optional(),
      /** Optional at apply time; when given, the account name is checked against the business and directors. */
      bankCode: z.string().regex(/^\d{3,6}$/).optional(), bankAccountNumber: z.string().regex(/^\d{10}$/).optional(),
      directors: z.array(z.string().trim().min(2)).max(10).optional(),
    }), body);
    const { bankCode, bankAccountNumber, directors, ...profile } = b;
    // Automated KYB checks (brief 7.8). They never approve anyone: an admin still reviews the address and decides.
    const cac = await this.s.kyc.verifyCac(b.cacNumber, b.businessName);
    const bank = bankCode && bankAccountNumber ? await this.s.kyc.verifyBankAccountName(bankCode, bankAccountNumber, [b.businessName, ...(directors ?? [])]) : null;
    const record = await this.s.prisma.verificationRecord.create({
      data: {
        userId: u.id, kind: 'KYB', provider: this.s.kyc.name, providerRef: cac.providerRef, status: cac.ok && (bank?.ok ?? true) ? 'PASSED' : 'FAILED',
        result: this.s.pii.seal({ cacNumber: b.cacNumber, directors, bankCode, bankAccountNumber, checks: { cac, bank } }) as never,
      },
    });
    const data = { ...profile, ...(bankAccountNumber ? { bankAccountMasked: mask(bankAccountNumber) } : {}), kybRecordId: record.id, kybStatus: 'PENDING', submittedAt: this.s.now() };
    await this.s.prisma.supplierProfile.upsert({ where: { userId: u.id }, create: { userId: u.id, ...data }, update: data });
    await this.s.prisma.userRole.upsert({ where: { userId_role: { userId: u.id, role: 'SUPPLIER' } }, create: { userId: u.id, role: 'SUPPLIER' }, update: {} });
    return { kybStatus: 'PENDING', checks: { cac: cac.ok ? 'PASSED' : cac.reason, bank: bank ? (bank.ok ? 'PASSED' : bank.reason) : 'NOT_PROVIDED' } };
  }

  /** The caller's supplier profile, with the on-chain reputation tier of their bound wallet (#262). */
  @Get('suppliers/me')
  async mySupplier(@CurrentUser() u: AuthedUser) {
    const profile = await this.s.prisma.supplierProfile.findUnique({ where: { userId: u.id } });
    if (!profile) return null;
    const { walletAddress } = await this.s.prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { walletAddress: true } });
    return { ...profile, reputation: walletAddress ? (await supplierReputations(this.s, [walletAddress])).get(walletAddress)! : null };
  }

  /** Cursor-paginated notification history for the current user, excluding sensitive payloads. */
  @Get('me/notifications')
  async myNotifications(
    @CurrentUser() u: AuthedUser,
    @Query('cursor') cursor?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw) || 20, 1), 100);
    const rows = await this.s.prisma.notification.findMany({
      where: { userId: u.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        channel: true,
        template: true,
        status: true,
        sentAt: true,
        createdAt: true,
      },
    });
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    return {
      items,
      nextCursor: hasMore ? items[items.length - 1]?.id ?? null : null,
    };
  }
}
