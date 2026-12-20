import dayjs from 'dayjs';
import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import { UserDAO } from '@dao/userDAO';
import { LeaseDAO } from '@dao/leaseDAO';
import { ClientDAO } from '@dao/clientDAO';
import { ExpenseDAO } from '@dao/expenseDAO';
import { PaymentDAO } from '@dao/paymentDAO';
import { ProfileDAO } from '@dao/profileDAO';
import { PropertyDAO } from '@dao/propertyDAO';
import { AuthCache } from '@caching/auth.cache';
import { PropertyUnitDAO } from '@dao/propertyUnitDAO';
import { S3Service } from '@services/fileUpload/awsS3';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { FinancialCalculator } from '@utils/financial';
import { SSEService } from '@services/sse/sse.service';
import { preventTenantConflict } from '@utils/helpers';
import { FacilityLedgerDAO } from '@dao/facilityLedgerDAO';
import { EventEmitterService } from '@services/eventEmitter';
import { generateShortUID, createLogger } from '@utils/index';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { getUserContact } from '@services/profile/profileHelpers';
import { staffCanRead } from '@services/permission/permissionGrants';
import { ROLE_GROUPS, ROLES } from '@shared/constants/roles.constants';
import { IPropertyUnitDocument } from '@interfaces/propertyUnit.interface';
import { MeterReadingAIService } from '@services/ai/meterReadingAI.service';
import { FeatureFlagService } from '@services/featureFlag/featureFlag.service';
import { NotificationService } from '@services/notification/notification.service';
import { BadRequestError, ForbiddenError, NotFoundError } from '@shared/customErrors';
import { subscriptionPlanConfig } from '@services/subscription/subscription_plans.config';
import {
  IPropertyFacilitySettings,
  FacilityBillingFrequency,
  FacilityBalanceStatus,
  IFacilityLedgerEntry,
  FacilityAccountType,
  FacilityEntryType,
  IFacilityAccount,
  MeterScanWarning,
  FacilityItemKind,
  IFacilityItem,
} from '@interfaces/facility.interface';
import {
  NotificationPriorityEnum,
  PaymentSucceededPayload,
  PaymentRefundedPayload,
  NotificationTypeEnum,
  PaymentRecordStatus,
  RecipientTypeEnum,
  PaymentRecordType,
  IPropertyDocument,
  IPaymentDocument,
  ILeaseDocument,
  LeaseStatus,
  EventTypes,
} from '@interfaces/index';

export interface IMeterReadingInput {
  readings: {
    // From the scan endpoint: the meter photo and what AI read (staff may have corrected it)
    aiSuggestedReading?: number | null;
    currentReading: number;
    meterReset?: boolean;
    photoKey?: string;
    // The wallet: a lease's luid or an owner wallet's id
    accountId: string;
  }[];
  itemKey: string;
}

export interface IUnitChargeInput {
  // accountId: a lease's luid or an owner wallet's id
  charges: { accountId: string; amountInCents: number }[];
  description: string;
  // Links the round to the expense it passes on (a diesel purchase, a repair)
  expuid?: string;
  itemKey: string;
}

export interface IMeterScanResult {
  suggestion: {
    reading: number | null;
    warnings: MeterScanWarning[];
    confidence: number;
    notes?: string;
  };
  photo: { key: string; url?: string } | null;
  previousReading: number | null;
  unitLabel: string;
}

// Below this AI confidence the reading isn't pre-filled; staff type it from the photo
const MIN_SCAN_CONFIDENCE = 0.6;
// Usage more than this many times the unit's recent average is flagged for a second look
const UNUSUAL_USAGE_FACTOR = 5;

/** Picks one wallet: a tenant's by lease (luid), or an owner's by their unit (puid). */
export type FacilityWalletTarget = { luid: string } | { puid: string };

export interface IRequestingUser {
  role: string;
  sub: string;
}

interface IConstructor {
  meterReadingAIService: MeterReadingAIService;
  notificationService: NotificationService;
  featureFlagService: FeatureFlagService;
  facilityLedgerDAO: FacilityLedgerDAO;
  emitterService: EventEmitterService;
  subscriptionDAO: SubscriptionDAO;
  propertyUnitDAO: PropertyUnitDAO;
  propertyDAO: PropertyDAO;
  expenseDAO: ExpenseDAO;
  profileDAO: ProfileDAO;
  paymentDAO: PaymentDAO;
  sseService: SSEService;
  s3Service: S3Service;
  clientDAO: ClientDAO;
  authCache: AuthCache;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

// Settling the wallet only makes sense once the tenant has moved out
const MOVED_OUT_STATUSES: LeaseStatus[] = [
  LeaseStatus.TERMINATED,
  LeaseStatus.COMPLETED,
  LeaseStatus.EXPIRED,
];

// Days between the move-out bill and the automatic charge — the tenant's chance to pay first
const FINAL_BILL_NOTICE_DAYS = 5;

// Leases keep only the unit's id; its number comes from the unit (shown on every wallet row)
export const LEASE_UNIT_POPULATE = { path: 'propertyUnitInfo', select: 'unitNumber' };

const PERIOD_MONTHS: Record<FacilityBillingFrequency, number> = {
  [FacilityBillingFrequency.QUARTERLY]: 3,
  [FacilityBillingFrequency.ANNUAL]: 12,
};

/**
 * Prepaid facility wallet (diesel, security, water…). A wallet belongs to a lease (tenant) or
 * to an owned unit (external owner who isn't a tenant).
 * Every money movement is one FacilityLedgerEntry; the balance is the sum of those rows.
 */
export class FacilityService {
  private readonly log: Logger;
  private readonly leaseDAO: LeaseDAO;
  private readonly paymentDAO: PaymentDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly sseService: SSEService;
  private readonly propertyDAO: PropertyDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly emitterService: EventEmitterService;
  private readonly facilityLedgerDAO: FacilityLedgerDAO;
  private readonly featureFlagService: FeatureFlagService;
  private readonly notificationService: NotificationService;
  private readonly expenseDAO: ExpenseDAO;
  private readonly userDAO: UserDAO;
  private readonly clientDAO: ClientDAO;
  private readonly authCache: AuthCache;
  private readonly meterReadingAIService: MeterReadingAIService;
  private readonly s3Service: S3Service;

  constructor({
    meterReadingAIService,
    s3Service,
    notificationService,
    expenseDAO,
    userDAO,
    clientDAO,
    authCache,
    featureFlagService,
    facilityLedgerDAO,
    emitterService,
    subscriptionDAO,
    propertyUnitDAO,
    propertyDAO,
    profileDAO,
    paymentDAO,
    sseService,
    leaseDAO,
  }: IConstructor) {
    this.log = createLogger('FacilityService');
    this.notificationService = notificationService;
    this.expenseDAO = expenseDAO;
    this.userDAO = userDAO;
    this.clientDAO = clientDAO;
    this.authCache = authCache;
    this.meterReadingAIService = meterReadingAIService;
    this.s3Service = s3Service;
    this.featureFlagService = featureFlagService;
    this.facilityLedgerDAO = facilityLedgerDAO;
    this.emitterService = emitterService;
    this.subscriptionDAO = subscriptionDAO;
    this.propertyDAO = propertyDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.profileDAO = profileDAO;
    this.paymentDAO = paymentDAO;
    this.sseService = sseService;
    this.leaseDAO = leaseDAO;
  }

  registerEventListeners(): void {
    this.emitterService.on(EventTypes.PAYMENT_SUCCEEDED, this.onPaymentSucceeded);
    this.emitterService.on(EventTypes.PAYMENT_REFUNDED, this.onPaymentRefunded);
  }

  // ── Access ────────────────────────────────────────────────────────────────

  /**
   * The wallet works only when the platform flag is on, the client's plan includes it, and the
   * PM hasn't switched it off in their account settings.
   */
  async isAvailableForClient(cuid: string): Promise<boolean> {
    if (!(await this.isIncludedInPlan(cuid))) return false;
    return this.isSwitchedOnByClient(cuid);
  }

  private async isIncludedInPlan(cuid: string): Promise<boolean> {
    if (!this.featureFlagService.isEnabled(FeatureFlag.FACILITY_WALLET)) return false;
    const subscription = await this.subscriptionDAO.findFirst({ cuid });
    if (!subscription) return false;
    return subscriptionPlanConfig.hasFeature(subscription.planName, 'facilityWallet');
  }

  private async isSwitchedOnByClient(cuid: string): Promise<boolean> {
    const client = await this.clientDAO.getClientByCuid(cuid);
    return client?.settings?.facilityWallet?.enabled ?? true;
  }

  /**
   * The PM's own on/off for the facility wallet. Switching off is refused while any wallet
   * still holds money or owes money — those must be settled or adjusted to zero first, so
   * nobody's balance gets stranded behind a hidden feature.
   */
  async updateClientSetting(cuid: string, enabled: boolean): Promise<{ enabled: boolean }> {
    if (!(await this.isIncludedInPlan(cuid))) {
      throw new ForbiddenError({ message: t('facility.errors.notAvailable') });
    }
    if (!enabled) {
      const openWallets = await this.facilityLedgerDAO.getNonZeroBalances(cuid);
      if (openWallets.length > 0) {
        throw new BadRequestError({
          message: t('facility.errors.walletsNotSettled', { count: openWallets.length }),
        });
      }
    }

    const updated = await this.clientDAO.update(
      { cuid },
      { $set: { 'settings.facilityWallet.enabled': enabled } }
    );
    if (!updated) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    await this.refreshClientSessions(cuid);
    return { enabled };
  }

  /** Menus are built from the cached current user, so everyone in the client gets a fresh one. */
  private async refreshClientSessions(cuid: string): Promise<void> {
    try {
      const { items: users } = await this.userDAO.getUsersByClientId(
        cuid,
        {},
        { limit: 5000, projection: { _id: 1 } }
      );
      await Promise.allSettled(
        users.map((user) => this.authCache.invalidateCurrentUser(user._id.toString(), cuid))
      );
      await this.sseService.broadcastToClient(
        cuid,
        { resource: 'clientSettings', action: 'facility-wallet-updated' },
        'resource-event'
      );
    } catch (error) {
      this.log.warn({ error, cuid }, 'Facility setting refresh failed (non-fatal)');
    }
  }

  /** Property-wide views show every unit's balance and tenant name — staff only. */
  private assertStaff(requestingUser: IRequestingUser): void {
    if (!(ROLE_GROUPS.EMPLOYEE_ROLES as readonly string[]).includes(requestingUser.role)) {
      throw new ForbiddenError({ message: t('common.errors.forbidden') });
    }
  }

  // ── Property settings ─────────────────────────────────────────────────────

  /**
   * Replaces the property's facility list. Existing items keep their key (so lease overrides
   * and history still point at them); new items get a fresh key. Applies from the next period.
   */
  async updatePropertySettings(
    cuid: string,
    pid: string,
    settings: {
      items: (Omit<IFacilityItem, 'key'> & { key?: string })[];
    } & Omit<IPropertyFacilitySettings, 'items'>
  ): Promise<IPropertyFacilitySettings> {
    const property = await this.getPropertyOrThrow(cuid, pid);

    // A key may only point at an item this property already has, and only once — otherwise
    // lease overrides and meter history would attach to the wrong facility
    const existingKeys = new Set((property.facility?.items ?? []).map((item) => item.key));
    const submittedKeys = settings.items.map((item) => item.key).filter(Boolean) as string[];
    if (submittedKeys.some((key) => !existingKeys.has(key))) {
      throw new BadRequestError({ message: t('facility.errors.itemNotFound') });
    }
    if (new Set(submittedKeys).size !== submittedKeys.length) {
      throw new BadRequestError({ message: t('facility.errors.duplicateItemKey') });
    }

    const items: IFacilityItem[] = settings.items.map((item) => ({
      key: item.key || generateShortUID(),
      name: item.name,
      category: item.category,
      kind: item.kind,
      amountInCents: item.amountInCents,
      ...(item.kind === FacilityItemKind.METERED && item.meter ? { meter: item.meter } : {}),
    }));

    const facility: IPropertyFacilitySettings = {
      billingFrequency: settings.billingFrequency,
      lowBalanceThresholdInCents: settings.lowBalanceThresholdInCents,
      items,
    };

    const updated = await this.propertyDAO.update(
      { _id: property._id, cuid },
      { $set: { facility } }
    );
    if (!updated?.facility) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    await this.notifyTenantsOfSettingsChange(property).catch((error) =>
      this.log.error({ error, cuid, pid }, 'Failed to notify tenants of facility changes')
    );

    return updated.facility;
  }

  // ── Money in ──────────────────────────────────────────────────────────────

  private onPaymentSucceeded = async (payload: PaymentSucceededPayload): Promise<void> => {
    // Every PAYMENT_SUCCEEDED emitter sets paymentType, so other payments never cost a lookup
    if (payload.paymentType !== PaymentRecordType.FACILITY_TOPUP || payload.walletCredited) return;
    try {
      const payment = await this.paymentDAO.findFirst({
        pytuid: payload.pytuid,
        cuid: payload.cuid,
        deletedAt: null,
      });
      if (payment) await this.creditTopUp(payment);
    } catch (error) {
      this.log.error({ error, pytuid: payload.pytuid }, 'Failed to credit facility top-up');
    }
  };

  /**
   * Adds a paid facility top-up to the wallet it was billed for. Safe to call more than once
   * for the same payment — the ledger's unique index keeps it to one credit.
   */
  async creditTopUp(payment: IPaymentDocument): Promise<void> {
    const isVerifiedTopUp =
      payment.paymentType === PaymentRecordType.FACILITY_TOPUP &&
      payment.status === PaymentRecordStatus.PAID &&
      !payment.managerReviewRequired;
    if (!isVerifiedTopUp) return;

    const account = await this.getAccountForPayment(payment);
    if (!account) {
      this.log.warn({ pytuid: payment.pytuid }, 'Facility top-up paid for a missing wallet');
      return;
    }

    const inserted = await this.facilityLedgerDAO.insertEntriesOnce([
      {
        ...this.entryBase(account),
        tenant: payment.tenant,
        type: FacilityEntryType.TOPUP,
        amountInCents: payment.baseAmount,
        currency: payment.currency || account.currency,
        description: payment.description || t('facility.descriptions.topUp'),
        sourcePaymentId: payment._id,
      },
    ]);

    if (inserted.length > 0) {
      await this.publishWalletChange(account);
    }
  }

  /**
   * The wallet a facility payment belongs to: its lease's, or — with no lease — the owned
   * unit's, but only while the payer is still that unit's owner.
   */
  private async getAccountForPayment(payment: IPaymentDocument): Promise<IFacilityAccount | null> {
    if (payment.lease) {
      const lease = await this.leaseDAO.findFirst(
        { _id: payment.lease, cuid: payment.cuid },
        { populate: LEASE_UNIT_POPULATE }
      );
      return lease ? this.leaseToAccount(lease) : null;
    }
    if (!payment.unitId) return null;

    const unit = await this.findOwnerUnit({ _id: payment.unitId, cuid: payment.cuid });
    if (!unit?.unitOwner?.user) return null;
    const ownerProfileId = await this.getProfileIdForUser(unit.unitOwner.user);
    if (!ownerProfileId.equals(payment.tenant)) return null;
    return this.ownerUnitToAccount(unit);
  }

  /** Amount the wallet tops up each billing period: the sum of every facility item. */
  getTopUpAmountPerPeriod(property: IPropertyDocument, account: IFacilityAccount): number {
    return this.getEffectiveItems(property, account).reduce(
      (sum, item) => sum + item.amountInCents,
      0
    );
  }

  // ── Money out ─────────────────────────────────────────────────────────────

  /**
   * Charges each fixed item once for the given billing period. Re-running for the same period
   * is harmless (unique index on lease + item + periodStart).
   */
  async chargeFixedItemsForPeriod(
    account: IFacilityAccount,
    property: IPropertyDocument,
    periodStart: Date
  ): Promise<number> {
    const fixedItems = this.getEffectiveItems(property, account).filter(
      (item) => item.kind === FacilityItemKind.FIXED && item.amountInCents > 0
    );
    if (fixedItems.length === 0) return 0;

    const billedProfileId = await this.getProfileIdForUser(account.billedUserId);

    const previousBalance = await this.facilityLedgerDAO.getBalance(
      account.cuid,
      account.accountId
    );
    const inserted = await this.facilityLedgerDAO.insertEntriesOnce(
      fixedItems.map((item) => ({
        ...this.entryBase(account),
        tenant: billedProfileId,
        type: FacilityEntryType.CHARGE,
        category: item.category,
        itemKey: item.key,
        amountInCents: -item.amountInCents,
        currency: account.currency,
        description: `${item.name} — ${dayjs(periodStart).format('MMM YYYY')}`,
        periodStart,
      }))
    );

    if (inserted.length > 0) {
      await this.afterDebit(account, property, previousBalance);
    }
    return inserted.length;
  }

  /**
   * Manager-entered charges: the manager decides each unit's share (no automatic split rule).
   * All rows share one batchId so the round can be edited or removed together.
   */
  async chargeUnits(
    cuid: string,
    pid: string,
    input: IUnitChargeInput,
    userId: string
  ): Promise<{ batchId: string; count: number }> {
    const batch = await this.buildChargeBatch(cuid, pid, input, userId, generateShortUID());
    return this.writeChargeBatch(batch);
  }

  /**
   * Editing a charge round: the new charges are fully checked first, and only then are the old
   * rows removed and the new ones written under the same batchId.
   */
  async replaceChargeBatch(
    cuid: string,
    pid: string,
    batchId: string,
    input: IUnitChargeInput,
    userId: string
  ): Promise<{ batchId: string; count: number }> {
    const batch = await this.buildChargeBatch(cuid, pid, input, userId, batchId);
    const { items: existing } = await this.getChargeBatchOrThrow(
      cuid,
      batch.property,
      batchId,
      userId
    );
    if (existing.some((entry) => entry.meterReading?.currentReading !== undefined)) {
      // Meter rounds are corrected by entering new readings, not by editing amounts
      throw new BadRequestError({ message: t('facility.errors.batchNotFound') });
    }

    await this.facilityLedgerDAO.softDeleteBatch(cuid, batch.property._id.toString(), batchId);
    return this.writeChargeBatch(batch);
  }

  async deleteChargeBatch(
    cuid: string,
    pid: string,
    batchId: string,
    userId: string
  ): Promise<void> {
    const property = await this.getPropertyOrThrow(cuid, pid);
    const { accounts } = await this.getChargeBatchOrThrow(cuid, property, batchId, userId);

    await this.facilityLedgerDAO.softDeleteBatch(cuid, property._id.toString(), batchId);

    const viewers = await this.staffWhoCanViewWallet(cuid, property.assignedStaff ?? []).catch(
      () => []
    );
    for (const account of accounts) {
      await this.publishWalletChange(account, property, viewers);
    }
  }

  private async buildChargeBatch(
    cuid: string,
    pid: string,
    input: IUnitChargeInput,
    userId: string,
    batchId: string
  ) {
    const property = await this.getPropertyOrThrow(cuid, pid);
    const item = this.getItemOrThrow(property, input.itemKey);
    if (input.charges.length === 0) {
      throw new BadRequestError({ message: t('facility.errors.noCharges') });
    }
    const expense = input.expuid
      ? await this.getExpenseForPropertyOrThrow(cuid, property, input.expuid)
      : null;

    const accounts = await this.getEnrolledAccountsOrThrow(
      cuid,
      property,
      input.charges.map((charge) => charge.accountId)
    );
    // Staff can't charge (or waive) their own wallet
    accounts.forEach((account) => preventTenantConflict(userId, account.billedUserId));

    const profileIds = await this.getProfileIdsForAccounts(accounts);
    const entries: Partial<IFacilityLedgerEntry>[] = [];
    for (const charge of input.charges) {
      const account = accounts.find((a) => a.accountId === charge.accountId)!;
      entries.push({
        ...this.entryBase(account),
        tenant: profileIds.get(account.billedUserId.toString()),
        type: FacilityEntryType.CHARGE,
        category: item.category,
        itemKey: item.key,
        amountInCents: -charge.amountInCents,
        currency: account.currency,
        description: input.description,
        batchId,
        createdBy: new Types.ObjectId(userId),
        ...(expense ? { sourceExpenseId: expense._id } : {}),
      });
    }

    return { cuid, property, accounts, entries, batchId };
  }

  private async writeChargeBatch(batch: {
    entries: Partial<IFacilityLedgerEntry>[];
    accounts: IFacilityAccount[];
    property: IPropertyDocument;
    batchId: string;
    cuid: string;
  }): Promise<{ batchId: string; count: number }> {
    const previousBalances = await this.facilityLedgerDAO.getBalancesForAccounts(
      batch.cuid,
      batch.accounts.map((account) => account.accountId)
    );

    await this.facilityLedgerDAO.insertEntriesOnce(batch.entries);

    await this.afterDebitBatch(batch.accounts, batch.property, previousBalances);

    return { batchId: batch.batchId, count: batch.entries.length };
  }

  private async getChargeBatchOrThrow(
    cuid: string,
    property: IPropertyDocument,
    batchId: string,
    userId: string
  ) {
    const { items } = await this.facilityLedgerDAO.list(
      { cuid, batchId, propertyId: property._id, deletedAt: null },
      { limit: 1000 },
      true
    );
    if (items.length === 0) {
      throw new NotFoundError({ message: t('facility.errors.batchNotFound') });
    }

    const accounts = await this.getAccountsForEntries(cuid, items);
    accounts.forEach((account) => preventTenantConflict(userId, account.billedUserId));
    return { items, accounts };
  }

  /** The linked expense, which must be a live expense recorded for this property. */
  private async getExpenseForPropertyOrThrow(
    cuid: string,
    property: IPropertyDocument,
    expuid: string
  ): Promise<{ _id: Types.ObjectId }> {
    const expense = await this.expenseDAO.findFirst({
      expuid,
      cuid,
      propertyId: property._id,
      deletedAt: null,
    });
    if (!expense) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Expense' }) });
    }
    return expense as { _id: Types.ObjectId };
  }

  /**
   * Reads a meter photo with AI and suggests the new reading for one unit. Nothing is charged:
   * staff confirm or correct the number, then send it with recordMeterReadings (photoKey +
   * aiSuggestedReading). The photo is returned even when AI can't read it, so staff can type
   * the reading from it.
   */
  async scanMeterReading(
    cuid: string,
    pid: string,
    input: { accountId: string; itemKey: string },
    image: { buffer: Buffer; mimeType: string },
    photo: { key: string; url?: string } | null,
    userId: string
  ): Promise<IMeterScanResult> {
    const property = await this.getPropertyOrThrow(cuid, pid);
    const item = this.getItemOrThrow(property, input.itemKey);
    if (item.kind !== FacilityItemKind.METERED || !item.meter) {
      throw new BadRequestError({ message: t('facility.errors.itemNotMetered') });
    }
    const [account] = await this.getEnrolledAccountsOrThrow(cuid, property, [input.accountId]);
    preventTenantConflict(userId, account.billedUserId);

    const lastReadings = await this.facilityLedgerDAO.getLastMeterReadings(
      cuid,
      [account.accountId],
      item.key
    );
    const previousReading =
      lastReadings.get(account.accountId)?.meterReading?.currentReading ?? null;
    const base = { photo, previousReading, unitLabel: item.meter.unitLabel };

    if (!this.meterReadingAIService.isEnabled()) {
      return { ...base, suggestion: { reading: null, confidence: 0, warnings: ['unreadable'] } };
    }

    const extraction = await this.meterReadingAIService.extractReading(
      image.buffer,
      image.mimeType,
      cuid,
      { unitLabel: item.meter.unitLabel, previousReading }
    );
    const read = extraction.data;
    if (!extraction.success || !read || read.reading === null) {
      const notes = read?.notes ?? extraction.message;
      return {
        ...base,
        suggestion: {
          reading: null,
          confidence: 0,
          warnings: ['unreadable'],
          ...(notes ? { notes } : {}),
        },
      };
    }

    const warnings: MeterScanWarning[] = [];
    if (read.confidence < MIN_SCAN_CONFIDENCE) warnings.push('low_confidence');
    if (previousReading !== null && read.reading < previousReading) {
      warnings.push('lower_than_last');
    }
    if (previousReading !== null && read.reading >= previousReading) {
      const averageUsage = await this.facilityLedgerDAO.getAverageMeterUsage(
        cuid,
        account.accountId,
        item.key
      );
      const usage = read.reading - previousReading;
      if (averageUsage > 0 && usage > averageUsage * UNUSUAL_USAGE_FACTOR) {
        warnings.push('unusually_high');
      }
    }

    return {
      ...base,
      suggestion: {
        // Too unsure to pre-fill — staff read it from the photo instead
        reading: read.confidence < MIN_SCAN_CONFIDENCE ? null : read.reading,
        confidence: read.confidence,
        warnings,
        ...(read.notes ? { notes: read.notes } : {}),
      },
    };
  }

  /** Meter photo keys are `facility/<name>|||<accountId>|||_<time>.<ext>` (S3Service.buildS3Key). */
  private isMeterPhotoForAccount(photoKey: string, accountId: string): boolean {
    return photoKey.startsWith('facility/') && photoKey.includes(`|||${accountId}|||`);
  }

  /** Last reading per enrolled unit for one metered item — pre-fills the readings form. */
  async getMeterReadingSheet(
    cuid: string,
    pid: string,
    itemKey: string,
    requestingUser: IRequestingUser
  ) {
    this.assertStaff(requestingUser);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const item = this.getItemOrThrow(property, itemKey);
    if (item.kind !== FacilityItemKind.METERED || !item.meter) {
      throw new BadRequestError({ message: t('facility.errors.itemNotMetered') });
    }

    const accounts = await this.getEnrolledAccounts(cuid, property._id);
    const lastReadings = await this.facilityLedgerDAO.getLastMeterReadings(
      cuid,
      accounts.map((account) => account.accountId),
      itemKey
    );
    const rows = [];
    for (const account of accounts) {
      const last = lastReadings.get(account.accountId);
      rows.push({
        ...this.accountRowKeys(account),
        unitNumber: account.unitNumber,
        lastReading: last?.meterReading?.currentReading ?? null,
        lastReadingDate: last?.createdAt ?? null,
        ratePerUnitInCents: item.meter?.ratePerUnitInCents ?? 0,
      });
    }

    return { item: { key: item.key, name: item.name, unitLabel: item.meter.unitLabel }, rows };
  }

  /**
   * One meter-reading round: usage = current − previous, charge = usage × rate per unit.
   * A reading lower than the last one is rejected unless the meter was reset/replaced.
   */
  async recordMeterReadings(
    cuid: string,
    pid: string,
    input: IMeterReadingInput,
    userId: string
  ): Promise<{ batchId: string; count: number }> {
    const property = await this.getPropertyOrThrow(cuid, pid);
    const item = this.getItemOrThrow(property, input.itemKey);
    if (item.kind !== FacilityItemKind.METERED || !item.meter) {
      throw new BadRequestError({ message: t('facility.errors.itemNotMetered') });
    }

    const accounts = await this.getEnrolledAccountsOrThrow(
      cuid,
      property,
      input.readings.map((reading) => reading.accountId)
    );
    accounts.forEach((account) => preventTenantConflict(userId, account.billedUserId));
    const accountIds = accounts.map((account) => account.accountId);
    const previousBalances = await this.facilityLedgerDAO.getBalancesForAccounts(cuid, accountIds);
    const lastReadings = await this.facilityLedgerDAO.getLastMeterReadings(
      cuid,
      accountIds,
      item.key
    );

    const profileIds = await this.getProfileIdsForAccounts(accounts);

    const batchId = generateShortUID();
    const entries: Partial<IFacilityLedgerEntry>[] = [];
    for (const reading of input.readings) {
      const account = accounts.find((a) => a.accountId === reading.accountId)!;
      // A photo can only be attached to the wallet it was scanned for (keys embed the accountId)
      if (reading.photoKey && !this.isMeterPhotoForAccount(reading.photoKey, account.accountId)) {
        throw new BadRequestError({ message: t('facility.errors.invalidMeterPhoto') });
      }
      const last = lastReadings.get(account.accountId);
      const previousReading = reading.meterReset ? 0 : (last?.meterReading?.currentReading ?? 0);
      if (reading.currentReading < previousReading) {
        throw new BadRequestError({
          message: t('facility.errors.readingTooLow', {
            unit: account.unitNumber ?? account.accountId,
          }),
        });
      }

      const usage = reading.currentReading - previousReading;
      const rate = item.meter?.ratePerUnitInCents ?? 0;
      const amountInCents = Math.round(usage * rate);

      entries.push({
        ...this.entryBase(account),
        tenant: profileIds.get(account.billedUserId.toString()),
        type: FacilityEntryType.CHARGE,
        category: item.category,
        itemKey: item.key,
        amountInCents: -amountInCents,
        currency: account.currency,
        description: `${item.name} · ${usage} ${item.meter.unitLabel} × ${FinancialCalculator.formatCurrency(rate, account.currency)}`,
        batchId,
        createdBy: new Types.ObjectId(userId),
        meterReading: {
          previousReading,
          currentReading: reading.currentReading,
          usage,
          ratePerUnitInCents: rate,
          unitLabel: item.meter.unitLabel,
          ...(reading.meterReset ? { meterReset: true } : {}),
          ...(reading.photoKey ? { photo: { key: reading.photoKey } } : {}),
          ...(reading.aiSuggestedReading !== undefined
            ? { aiSuggestedReading: reading.aiSuggestedReading }
            : {}),
        },
      });
    }

    await this.facilityLedgerDAO.insertEntriesOnce(entries);

    await this.afterDebitBatch(accounts, property, previousBalances);

    return { batchId, count: entries.length };
  }

  /** Manager correction, positive or negative, always with a reason for the audit trail. */
  async adjustBalance(
    cuid: string,
    wallet: FacilityWalletTarget,
    input: { amountInCents: number; reason: string },
    userId: string
  ): Promise<{ balanceInCents: number }> {
    if (!input.reason?.trim()) {
      throw new BadRequestError({ message: t('facility.errors.reasonRequired') });
    }

    const account = await this.getEnrolledAccountOrThrow(cuid, wallet);
    preventTenantConflict(userId, account.billedUserId);
    const property = await this.getPropertyById(cuid, account.propertyId);
    const isDebit = input.amountInCents < 0 && !!property;
    // Only a debit can trip a low-balance alert, so only a debit needs the balance before
    const previousBalance = isDebit
      ? await this.facilityLedgerDAO.getBalance(cuid, account.accountId)
      : 0;

    await this.facilityLedgerDAO.insertEntriesOnce([
      {
        ...this.entryBase(account),
        tenant: await this.getProfileIdForUser(account.billedUserId),
        type: FacilityEntryType.ADJUSTMENT,
        amountInCents: input.amountInCents,
        currency: account.currency,
        description: t('facility.descriptions.adjustment'),
        reason: input.reason.trim(),
        createdBy: new Types.ObjectId(userId),
      },
    ]);

    // Read back rather than add up, so a concurrent change is reflected in the answer
    const balanceAfterDebit = isDebit
      ? await this.afterDebit(account, property!, previousBalance)
      : undefined;
    if (!isDebit) await this.publishWalletChange(account, property);
    return {
      balanceInCents:
        balanceAfterDebit ?? (await this.facilityLedgerDAO.getBalance(cuid, account.accountId)),
    };
  }

  /** Move-out settlement for a lease wallet, once the tenant has moved out. See settleAccount. */
  async settleOnMoveOut(
    cuid: string,
    luid: string,
    userId: string
  ): Promise<{
    action: 'refunded' | 'billed' | 'none' | 'already_settled';
    amountInCents: number;
  }> {
    const lease = await this.leaseDAO.findFirst(
      { luid, cuid, deletedAt: null },
      { populate: LEASE_UNIT_POPULATE }
    );
    if (!lease) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }
    if (!MOVED_OUT_STATUSES.includes(lease.status)) {
      throw new BadRequestError({ message: t('facility.errors.leaseStillActive') });
    }
    preventTenantConflict(userId, lease.tenantId);

    return this.settleAccount(this.leaseToAccount(lease), userId, {
      refundDescription: t('facility.descriptions.moveOutRefund'),
      claim: async () =>
        !!(await this.leaseDAO.update(
          { _id: lease._id, cuid, 'fees.facility.settledAt': null },
          { $set: { 'fees.facility.settledAt': new Date() } }
        )),
      release: async () => {
        await this.leaseDAO.update(
          { _id: lease._id, cuid },
          { $unset: { 'fees.facility.settledAt': '' } }
        );
      },
    });
  }

  /**
   * Settles an owner's wallet once their facility billing is switched off (unit sold, or the
   * owner leaves the building's management). See settleAccount.
   */
  async settleOwnerAccount(
    cuid: string,
    puid: string,
    userId: string
  ): Promise<{
    action: 'refunded' | 'billed' | 'none' | 'already_settled';
    amountInCents: number;
  }> {
    const unit = await this.findOwnerUnit({ puid, cuid });
    if (!unit?.unitOwner?.user || !unit.unitOwner.facility?.accountId) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }
    if (unit.unitOwner.facility.enabled) {
      throw new BadRequestError({ message: t('facility.errors.ownerBillingStillOn') });
    }
    preventTenantConflict(userId, unit.unitOwner.user);

    return this.settleAccount(this.ownerUnitToAccount(unit), userId, {
      refundDescription: t('facility.descriptions.ownerRefund'),
      claim: async () =>
        !!(await this.propertyUnitDAO.update(
          { _id: unit._id, cuid, 'unitOwner.facility.settledAt': null },
          { $set: { 'unitOwner.facility.settledAt': new Date() } }
        )),
      release: async () => {
        await this.propertyUnitDAO.update(
          { _id: unit._id, cuid },
          { $set: { 'unitOwner.facility.settledAt': null } }
        );
      },
    });
  }

  /**
   * Final settlement of a wallet — runs once, even if two managers click at the same time
   * (claim() flips settledAt from empty to a date; only the first caller wins):
   *  - money left over → recorded as refunded, and the manager is told to pay the person back
   *  - money owed → unpaid top-up bills are replaced by one final bill for exactly what is owed.
   *    The person is told now; if still unpaid after FINAL_BILL_NOTICE_DAYS the overdue
   *    auto-charge job collects it from their saved card or bank account (bank debits only
   *    after the PAD pre-debit notice). Without a saved method the manager is alerted instead.
   */
  private async settleAccount(
    account: IFacilityAccount,
    userId: string,
    settlement: {
      claim: () => Promise<boolean>;
      release: () => Promise<void>;
      refundDescription: string;
    }
  ): Promise<{
    action: 'refunded' | 'billed' | 'none' | 'already_settled';
    amountInCents: number;
  }> {
    const { cuid } = account;
    const billedProfileId = await this.getProfileIdForUser(account.billedUserId);
    const openBillFilter = {
      ...this.billFilterForAccount(account, billedProfileId),
      paymentType: PaymentRecordType.FACILITY_TOPUP,
      status: { $in: [PaymentRecordStatus.PENDING, PaymentRecordStatus.OVERDUE] },
      deletedAt: null,
    };
    // A bill already being paid online must finish first, or the person could pay twice
    const billBeingPaid = await this.paymentDAO.findFirst({
      ...openBillFilter,
      gatewayPaymentId: { $exists: true, $ne: null },
    });
    if (billBeingPaid) {
      throw new BadRequestError({ message: t('facility.errors.topUpInProgress') });
    }

    if (!(await settlement.claim())) return { action: 'already_settled', amountInCents: 0 };

    try {
      const balance = await this.facilityLedgerDAO.getBalance(cuid, account.accountId);
      if (balance === 0) {
        // Nothing settled — release the claim so a later correction can still be settled
        await settlement.release();
        return { action: 'none', amountInCents: 0 };
      }

      const property = await this.getPropertyById(cuid, account.propertyId);

      if (balance > 0) {
        // The unique index allows one refund per wallet — a second insert is skipped
        const inserted = await this.facilityLedgerDAO.insertEntriesOnce([
          {
            ...this.entryBase(account),
            tenant: billedProfileId,
            type: FacilityEntryType.REFUND,
            amountInCents: -balance,
            currency: account.currency,
            description: settlement.refundDescription,
            createdBy: new Types.ObjectId(userId),
          },
        ]);
        if (inserted.length === 0) return { action: 'already_settled', amountInCents: 0 };

        await this.publishWalletChange(account, property);
        await this.notifyManagers(account, property, {
          title: t('facility.notifications.payBackTitle'),
          message: t('facility.notifications.payBackMessage', {
            amount: FinancialCalculator.formatCurrency(balance, account.currency),
            unit: this.unitLabel(account, property),
          }),
        }).catch((error) =>
          this.log.error(
            { error, accountId: account.accountId },
            'Failed to notify managers of a wallet pay-back'
          )
        );
        return { action: 'refunded', amountInCents: balance };
      }

      const owed = -balance;
      await this.paymentDAO.updateMany(openBillFilter, {
        $set: { status: PaymentRecordStatus.CANCELLED, cancelledAt: new Date() },
      });

      const description = t('facility.descriptions.finalBill');
      const dueDate = dayjs().startOf('day').add(FINAL_BILL_NOTICE_DAYS, 'day').toDate();
      const finalBill = await this.paymentDAO.insert({
        cuid,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        status: PaymentRecordStatus.PENDING,
        tenant: billedProfileId,
        ...this.billTargetForAccount(account),
        baseAmount: owed,
        processingFee: 0,
        currency: account.currency,
        dueDate,
        description,
        lineItems: [{ description, amountInCents: owed }],
        recordedBy: new Types.ObjectId(userId),
        // pm_initiated marks this as the final bill the overdue auto-charge job may collect
        paymentSource: 'pm_initiated',
        isManualEntry: false,
      });

      this.emitterService.emit(EventTypes.PAYMENT_REQUEST_CREATED, {
        tenantUserId: account.billedUserId.toString(),
        amountInCents: owed,
        dueDate,
        pytuid: finalBill.pytuid,
        cuid,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        currency: account.currency,
      });
      await this.notificationService
        .createNotification(cuid, NotificationTypeEnum.PAYMENT, {
          type: NotificationTypeEnum.PAYMENT,
          recipientType: RecipientTypeEnum.INDIVIDUAL,
          recipient: account.billedUserId.toString(),
          priority: NotificationPriorityEnum.HIGH,
          required: true,
          title: t('facility.notifications.finalBillTitle'),
          message: t('facility.notifications.finalBillMessage', {
            amount: FinancialCalculator.formatCurrency(owed, account.currency),
            date: dayjs(dueDate).format('D MMM YYYY'),
          }),
          metadata: { ...this.accountMetadata(account), pytuid: finalBill.pytuid },
          cuid,
        })
        .catch((error) =>
          this.log.error(
            { error, accountId: account.accountId },
            'Failed to notify of the final facility bill'
          )
        );

      return { action: 'billed', amountInCents: owed };
    } catch (error) {
      // Release the claim so the manager can try again
      await settlement.release();
      throw error;
    }
  }

  /**
   * A refunded top-up has left the tenant's account, but the wallet still shows it as credit.
   * The manager decides how to correct it (an adjustment, or recovering the money off-platform).
   */
  private onPaymentRefunded = async (payload: PaymentRefundedPayload): Promise<void> => {
    // A duplicate charge (e.g. Paystack caught the tenant paying twice) was never credited twice
    if (payload.reason === 'duplicate_payment') return;
    try {
      const payment = await this.paymentDAO.findFirst({
        pytuid: payload.pytuid,
        cuid: payload.cuid,
        deletedAt: null,
      });
      if (payment?.paymentType !== PaymentRecordType.FACILITY_TOPUP) return;

      const account = await this.getAccountForPayment(payment);
      // After settlement the wallet already records the pay-back, so a refund made
      // from the platform (Paystack/Stripe) to return the balance needs no correction
      if (!account || account.settledAt) return;
      const property = await this.getPropertyById(account.cuid, account.propertyId);

      await this.notifyManagers(account, property, {
        title: t('facility.notifications.topUpRefundedTitle'),
        message: t('facility.notifications.topUpRefundedMessage', {
          amount: FinancialCalculator.formatCurrency(
            payload.refundAmount,
            payment.currency || account.currency
          ),
          unit: this.unitLabel(account, property),
        }),
      });
    } catch (error) {
      this.log.error({ error, pytuid: payload.pytuid }, 'Failed to handle facility top-up refund');
    }
  };

  // ── Reads ─────────────────────────────────────────────────────────────────

  async getLeaseAccount(
    cuid: string,
    luid: string,
    requestingUser: IRequestingUser,
    pagination: { page?: number; limit?: number } = {}
  ) {
    const lease = await this.getLeaseForReaderOrThrow(cuid, luid, requestingUser);
    const account = this.leaseToAccount(lease);
    return {
      luid: lease.luid,
      enabled: !!lease.fees.facility?.enabled,
      ...(await this.buildAccountView(account, pagination)),
    };
  }

  /** "Where your money went": totals per category for a date range. Safe to show tenants. */
  async getLeaseSummary(
    cuid: string,
    luid: string,
    requestingUser: IRequestingUser,
    range: { from?: Date; to?: Date }
  ) {
    const lease = await this.getLeaseForReaderOrThrow(cuid, luid, requestingUser);
    return this.buildAccountSummary(this.leaseToAccount(lease), range);
  }

  /** An owner's wallet for one of their units; the owner themselves or staff may read it. */
  async getOwnerAccount(
    cuid: string,
    puid: string,
    requestingUser: IRequestingUser,
    pagination: { page?: number; limit?: number } = {}
  ) {
    const unit = await this.getOwnerUnitForReaderOrThrow(cuid, puid, requestingUser);
    return {
      puid: unit.puid,
      enabled: !!unit.unitOwner?.facility?.enabled,
      acceptedPaymentMethod: unit.unitOwner?.facility?.acceptedPaymentMethod ?? null,
      ...(await this.buildAccountView(this.ownerUnitToAccount(unit), pagination)),
    };
  }

  async getOwnerSummary(
    cuid: string,
    puid: string,
    requestingUser: IRequestingUser,
    range: { from?: Date; to?: Date }
  ) {
    const unit = await this.getOwnerUnitForReaderOrThrow(cuid, puid, requestingUser);
    return this.buildAccountSummary(this.ownerUnitToAccount(unit), range);
  }

  /**
   * The logged-in owner's units in this client, with property details and their wallet
   * balance — what the owner portal shows. Details the PM never filled in come back as null.
   */
  async getMyOwnedUnits(cuid: string, requestingUser: IRequestingUser) {
    if (requestingUser.role !== ROLES.OWNER) {
      throw new ForbiddenError({ message: t('common.errors.forbidden') });
    }
    const { items: units } = await this.propertyUnitDAO.list(
      { cuid, 'unitOwner.user': new Types.ObjectId(requestingUser.sub), deletedAt: null },
      { limit: 100, projection: '+unitOwner' }
    );
    const accountIds = units
      .map((unit) => unit.unitOwner?.facility?.accountId)
      .filter((id): id is string => !!id);
    const balances = await this.facilityLedgerDAO.getBalancesForAccounts(cuid, accountIds);
    const walletAvailable = await this.isAvailableForClient(cuid);

    // One query for every property, and one contact lookup per manager, not per unit
    const propertyIds = [...new Set(units.map((unit) => unit.propertyId.toString()))];
    const { items: properties } = await this.propertyDAO.list(
      { _id: { $in: propertyIds.map((id) => new Types.ObjectId(id)) }, cuid },
      { limit: propertyIds.length || 1 }
    );
    const propertiesById = new Map(properties.map((p) => [p._id.toString(), p]));
    const managerContacts = new Map<string, Awaited<ReturnType<typeof this.getManagerContact>>>();
    const managerContactFor = async (managerId: Types.ObjectId | string) => {
      const key = managerId.toString();
      if (!managerContacts.has(key)) {
        managerContacts.set(key, await this.getManagerContact(managerId));
      }
      return managerContacts.get(key) ?? null;
    };

    const rows = [];
    for (const unit of units) {
      const property = propertiesById.get(unit.propertyId.toString()) ?? null;
      const facility = unit.unitOwner?.facility;
      const accountId = facility?.accountId ?? null;
      rows.push({
        puid: unit.puid,
        unitNumber: unit.unitNumber,
        unitType: unit.unitType,
        floor: unit.floor ?? null,
        totalArea: unit.specifications?.totalArea ?? null,
        bedrooms: unit.specifications?.bedrooms ?? null,
        bathrooms: unit.specifications?.bathrooms ?? null,
        property: {
          pid: property?.pid ?? null,
          name: property?.name ?? null,
          address: property?.address?.fullAddress ?? null,
          manager: property?.managedBy ? await managerContactFor(property.managedBy) : null,
        },
        facility: {
          enabled: walletAvailable && !!facility?.enabled,
          currency: unit.fees?.currency ?? null,
          balanceInCents: accountId ? (balances.get(accountId) ?? 0) : 0,
          billingFrequency: property?.facility?.billingFrequency ?? null,
          items:
            property && accountId
              ? this.getEffectiveItems(property, this.ownerUnitToAccount(unit))
              : [],
        },
      });
    }
    return rows;
  }

  /** Name, email and phone of the property's manager, for the owner portal. */
  private async getManagerContact(managerId: Types.ObjectId | string) {
    const contact = await getUserContact(this.profileDAO, managerId);
    if (!contact) return null;
    const { fullName, email, phoneNumber } = contact;
    return { fullName, email, phoneNumber };
  }

  /** Balance, status, items and recent entries of one wallet — shared by tenant and owner views. */
  private async buildAccountView(
    account: IFacilityAccount,
    pagination: { page?: number; limit?: number }
  ) {
    const property = await this.getPropertyById(account.cuid, account.propertyId);
    const balanceInCents = await this.facilityLedgerDAO.getBalance(account.cuid, account.accountId);
    const threshold = property?.facility?.lowBalanceThresholdInCents ?? 0;
    const entries = await this.facilityLedgerDAO.listForAccount(account.cuid, account.accountId, {
      limit: pagination.limit ?? 20,
      skip: ((pagination.page ?? 1) - 1) * (pagination.limit ?? 20),
    });

    return {
      accountId: account.accountId,
      accountType: account.accountType,
      settledAt: account.settledAt ?? null,
      currency: account.currency,
      balanceInCents,
      // Refunded at move-out: nothing is low or owing on a closed wallet
      status:
        account.settledAt && balanceInCents === 0
          ? ('settled' as const)
          : this.balanceStatus(balanceInCents, threshold),
      lowBalanceThresholdInCents: threshold,
      billingFrequency: property?.facility?.billingFrequency ?? null,
      topUpPerPeriodInCents: property ? this.getTopUpAmountPerPeriod(property, account) : 0,
      items: property ? this.getEffectiveItems(property, account) : [],
      entries: await this.signMeterPhotos(entries.items),
      pagination: entries.pagination,
    };
  }

  private async buildAccountSummary(account: IFacilityAccount, range: { from?: Date; to?: Date }) {
    const totals = await this.facilityLedgerDAO.getCategoryTotals(
      account.cuid,
      { accountId: account.accountId },
      range
    );
    return { currency: account.currency, ...this.summariseTotals(totals) };
  }

  /**
   * Staff overview across the account: totals, one row per property with a facility list,
   * and every owing or low unit (owing first) so the day's follow-ups are in one place.
   */
  async getClientSummary(
    cuid: string,
    requestingUser: IRequestingUser,
    range: { from?: Date; to?: Date }
  ) {
    this.assertStaff(requestingUser);

    const { items: properties } = await this.propertyDAO.list(
      { cuid, deletedAt: null, 'facility.items.0': { $exists: true } },
      { limit: 1000 }
    );
    const totals = await this.facilityLedgerDAO.getCategoryTotals(cuid, {}, range);

    const accounts = await this.getEnrolledAccounts(
      cuid,
      properties.map((property) => property._id)
    );
    const balances = await this.facilityLedgerDAO.getBalancesForAccounts(
      cuid,
      accounts.map((account) => account.accountId)
    );
    const billedNames = await this.getBilledNames(accounts);

    const propertyRows = properties.map((property) => ({
      pid: property.pid,
      name: property.name,
      unitsOnWallet: 0,
      unitsOwing: 0,
      unitsLow: 0,
      balanceInCents: 0,
      hasMeteredItem: (property.facility?.items ?? []).some(
        (item) => item.kind === FacilityItemKind.METERED
      ),
    }));
    const attention = [];

    for (const account of accounts) {
      const index = properties.findIndex((p) => p._id.equals(account.propertyId));
      if (index === -1) continue;
      const property = properties[index];
      const row = propertyRows[index];
      const balanceInCents = balances.get(account.accountId) ?? 0;
      const status = this.balanceStatus(
        balanceInCents,
        property.facility?.lowBalanceThresholdInCents ?? 0
      );

      row.unitsOnWallet += 1;
      row.balanceInCents += balanceInCents;
      if (status === 'owing') row.unitsOwing += 1;
      if (status === 'low') row.unitsLow += 1;
      if (status !== 'healthy') {
        attention.push({
          ...this.accountRowKeys(account),
          pid: property.pid,
          propertyName: property.name,
          unitNumber: account.unitNumber,
          billedName: billedNames.get(account.billedUserId.toString()) ?? null,
          balanceInCents,
          status,
        });
      }
    }

    attention.sort(
      (a, b) =>
        (a.status === 'owing' ? 0 : 1) - (b.status === 'owing' ? 0 : 1) ||
        a.balanceInCents - b.balanceInCents
    );

    return {
      currency: properties[0]?.fees?.currency ?? 'USD',
      ...this.summariseTotals(totals),
      unitsOnWallet: accounts.length,
      unitsOwing: attention.filter((unit) => unit.status === 'owing').length,
      properties: propertyRows,
      attention,
    };
  }

  /** Staff view: collected vs spent, plus every enrolled unit's balance (owing first). */
  async getPropertySummary(
    cuid: string,
    pid: string,
    requestingUser: IRequestingUser,
    range: { from?: Date; to?: Date }
  ) {
    this.assertStaff(requestingUser);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const threshold = property.facility?.lowBalanceThresholdInCents ?? 0;

    const totals = await this.facilityLedgerDAO.getCategoryTotals(
      cuid,
      { propertyId: property._id.toString() },
      range
    );

    const accounts = await this.getEnrolledAccounts(cuid, property._id);
    const balances = await this.facilityLedgerDAO.getBalancesForAccounts(
      cuid,
      accounts.map((account) => account.accountId)
    );
    const billedNames = await this.getBilledNames(accounts);

    const statusOrder: Record<FacilityBalanceStatus, number> = {
      owing: 0,
      low: 1,
      healthy: 2,
      settled: 3,
    };
    const units = accounts
      .map((account) => {
        const balanceInCents = balances.get(account.accountId) ?? 0;
        return {
          ...this.accountRowKeys(account),
          unitNumber: account.unitNumber,
          billedName: billedNames.get(account.billedUserId.toString()) ?? null,
          balanceInCents,
          status: this.balanceStatus(balanceInCents, threshold),
        };
      })
      .sort(
        (a, b) =>
          statusOrder[a.status] - statusOrder[b.status] || a.balanceInCents - b.balanceInCents
      );

    return {
      currency: property.fees?.currency ?? 'USD',
      settings: property.facility ?? null,
      ...this.summariseTotals(totals),
      unitsOwing: units.filter((unit) => unit.status === 'owing').length,
      units,
    };
  }

  /** Recent charge rounds staff entered on a property, newest first, to edit or remove them. */
  async listChargeBatches(cuid: string, pid: string, requestingUser: IRequestingUser) {
    this.assertStaff(requestingUser);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const rounds = await this.facilityLedgerDAO.listChargeBatches(cuid, property._id.toString());

    // Rounds show the linked expense by its public id, like the expense screens
    const expenseIds = [...new Set(rounds.map((round) => round.sourceExpenseId).filter(Boolean))];
    const expuidById = new Map<string, string>();
    if (expenseIds.length > 0 && this.expenseDAO) {
      const { items } = await this.expenseDAO.list(
        { _id: { $in: expenseIds }, cuid },
        { limit: expenseIds.length }
      );
      for (const expense of items) expuidById.set(expense._id.toString(), expense.expuid);
    }

    return rounds.map(({ sourceExpenseId, ...round }) => ({
      ...round,
      expuid: sourceExpenseId ? (expuidById.get(sourceExpenseId) ?? null) : null,
    }));
  }

  /**
   * A staff nudge asking one tenant or owner to top up, with their current balance. It's an
   * in-app and push notification only; nothing is billed or charged.
   */
  async sendTopUpReminder(
    cuid: string,
    pid: string,
    accountId: string,
    userId: string
  ): Promise<{ sent: boolean }> {
    const property = await this.getPropertyOrThrow(cuid, pid);
    const [account] = await this.getEnrolledAccountsOrThrow(cuid, property, [accountId]);
    // Staff can't nudge their own wallet
    preventTenantConflict(userId, account.billedUserId);

    const balanceInCents = await this.facilityLedgerDAO.getBalance(cuid, account.accountId);
    await this.notificationService.createNotification(cuid, NotificationTypeEnum.PAYMENT, {
      type: NotificationTypeEnum.PAYMENT,
      recipientType: RecipientTypeEnum.INDIVIDUAL,
      recipient: account.billedUserId.toString(),
      priority: NotificationPriorityEnum.MEDIUM,
      title: t('facility.notifications.reminderTitle'),
      message: t('facility.notifications.reminderMessage', {
        unit: this.unitLabel(account, property),
        balance: FinancialCalculator.formatCurrency(balanceInCents, account.currency),
      }),
      metadata: { ...this.accountMetadata(account), balanceInCents, facilityReminder: true },
      actionUrl: await this.walletHolderUrl(account),
      cuid,
    });
    return { sent: true };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** Adds a short-lived signed link to each meter photo so tenants and staff can view it. */
  private async signMeterPhotos<
    T extends { meterReading?: { photo?: { key: string; url?: string } } },
  >(entries: T[]): Promise<T[]> {
    const photos = entries
      .map((entry) => entry.meterReading?.photo)
      .filter((photo): photo is { key: string; url?: string } => !!photo?.key);
    if (photos.length > 0) {
      await this.s3Service.signFileUrls(photos);
    }
    return entries;
  }

  /** Property items with this wallet's amount overrides applied (e.g. a 3-bed pays more). */
  getEffectiveItems(property: IPropertyDocument, account: IFacilityAccount): IFacilityItem[] {
    const overrides = new Map(
      account.overrides.map((override) => [override.itemKey, override.amountInCents])
    );
    return (property.facility?.items ?? []).map((item) => ({
      key: item.key,
      name: item.name,
      category: item.category,
      kind: item.kind,
      amountInCents: overrides.get(item.key) ?? item.amountInCents,
      ...(item.meter
        ? {
            meter: {
              unitLabel: item.meter.unitLabel,
              ratePerUnitInCents: item.meter.ratePerUnitInCents,
            },
          }
        : {}),
    }));
  }

  /**
   * Billing periods run from the wallet's anchor date — the lease start, or the day an owner
   * was enrolled (quarterly = every 3 months, annual = yearly). Returns null before that date.
   */
  getPeriodStart(
    account: IFacilityAccount,
    frequency: FacilityBillingFrequency,
    onDate: Date = new Date()
  ): Date | null {
    const anchor = dayjs(account.periodAnchorDate).startOf('day');
    const day = dayjs(onDate).startOf('day');
    if (day.isBefore(anchor)) return null;

    const periodMonths = PERIOD_MONTHS[frequency];
    const periodsElapsed = Math.floor(day.diff(anchor, 'month') / periodMonths);
    return anchor.add(periodsElapsed * periodMonths, 'month').toDate();
  }

  balanceStatus(balanceInCents: number, thresholdInCents: number): FacilityBalanceStatus {
    if (balanceInCents < 0) return 'owing';
    if (balanceInCents <= thresholdInCents) return 'low';
    return 'healthy';
  }

  private summariseTotals(
    totals: { type: string; category: string | null; amountInCents: number }[]
  ) {
    const spentByCategory: Record<string, number> = {};
    let toppedUpInCents = 0;
    let spentInCents = 0;
    // Every entry moves the balance (refunds and adjustments too), so held is their sum
    let heldInCents = 0;

    for (const row of totals) {
      heldInCents += row.amountInCents;
      if (row.type === FacilityEntryType.TOPUP) {
        toppedUpInCents += row.amountInCents;
      } else if (row.type === FacilityEntryType.CHARGE) {
        // Charges are stored negative; summaries show money spent as a positive figure
        const spent = -row.amountInCents;
        spentInCents += spent;
        const category = row.category ?? 'other';
        spentByCategory[category] = (spentByCategory[category] ?? 0) + spent;
      }
    }

    return { toppedUpInCents, spentInCents, heldInCents, spentByCategory };
  }

  private entryBase(account: IFacilityAccount) {
    return {
      cuid: account.cuid,
      accountType: account.accountType,
      accountId: account.accountId,
      propertyId: account.propertyId,
      ...(account.leaseId ? { leaseId: account.leaseId } : {}),
      ...(account.unitId ? { unitId: account.unitId } : {}),
    };
  }

  /** After money goes out: refresh screens, then alert when the balance first crosses a line. */
  /** One wallet's version of afterDebitBatch; returns its new balance. */
  private async afterDebit(
    account: IFacilityAccount,
    property: IPropertyDocument,
    previousBalance: number
  ): Promise<number | undefined> {
    const balances = await this.afterDebitBatch(
      [account],
      property,
      new Map([[account.accountId, previousBalance]])
    );
    return balances?.get(account.accountId);
  }

  /**
   * After charging wallets on one property: refresh their views and alert anyone whose wallet
   * just went low or owing. One staff lookup and one balance read cover the whole batch.
   */
  private async afterDebitBatch(
    accounts: IFacilityAccount[],
    property: IPropertyDocument,
    previousBalances: Map<string, number>
  ): Promise<Map<string, number> | undefined> {
    if (accounts.length === 0) return new Map();
    const { cuid } = accounts[0];

    const viewers = await this.staffWhoCanViewWallet(cuid, property.assignedStaff ?? []).catch(
      () => []
    );
    for (const account of accounts) {
      await this.publishWalletChange(account, property, viewers);
    }

    try {
      const threshold = property.facility?.lowBalanceThresholdInCents ?? 0;
      const newBalances = await this.facilityLedgerDAO.getBalancesForAccounts(
        cuid,
        accounts.map((account) => account.accountId)
      );
      let alertStaff: string[] | undefined;
      for (const account of accounts) {
        const previousBalance = previousBalances.get(account.accountId) ?? 0;
        const newBalance = newBalances.get(account.accountId) ?? 0;
        const becameOwing = previousBalance >= 0 && newBalance < 0;
        const becameLow = !becameOwing && previousBalance > threshold && newBalance <= threshold;
        if (!becameOwing && !becameLow) continue;

        alertStaff ??= await this.staffWhoCanViewWallet(cuid, [
          ...(property.assignedStaff ?? []),
          ...(property.managedBy ? [property.managedBy] : []),
        ]);
        await this.sendBalanceAlert(
          account,
          property,
          newBalance,
          becameOwing ? 'owing' : 'low',
          alertStaff
        );
      }
      return newBalances;
    } catch (error) {
      this.log.error({ error, cuid, property: property.pid }, 'Facility low-balance check failed');
      return undefined;
    }
  }

  /** Live refresh signal (no amounts) to the wallet holder, assigned staff and managers. */
  private async publishWalletChange(
    account: IFacilityAccount,
    property?: IPropertyDocument | null,
    viewers?: string[]
  ): Promise<void> {
    const event = {
      resource: 'facility' as const,
      action: 'updated',
      resourceUId: account.accountId,
    };
    try {
      await this.sseService.broadcastToClient(account.cuid, event, 'resource-event', undefined, [
        ...ROLE_GROUPS.MANAGEMENT_ROLES,
      ]);
      const directRecipients = [
        account.billedUserId.toString(),
        ...(viewers ??
          (await this.staffWhoCanViewWallet(account.cuid, property?.assignedStaff ?? []))),
      ];
      for (const userId of new Set(directRecipients)) {
        await this.sseService.sendToUser(userId, account.cuid, event, 'resource-event');
      }
    } catch (error) {
      this.log.warn(
        { error, accountId: account.accountId },
        'Facility SSE notify failed (non-fatal)'
      );
    }
  }

  private async sendBalanceAlert(
    account: IFacilityAccount,
    property: IPropertyDocument,
    balanceInCents: number,
    kind: 'low' | 'owing',
    staff: string[]
  ): Promise<void> {
    const unit = this.unitLabel(account, property);
    const balance = FinancialCalculator.formatCurrency(Math.abs(balanceInCents), account.currency);
    const title = t(
      kind === 'owing'
        ? 'facility.notifications.owingTitle'
        : 'facility.notifications.lowBalanceTitle'
    );
    const message = t(
      kind === 'owing'
        ? 'facility.notifications.owingMessage'
        : 'facility.notifications.lowBalanceMessage',
      { unit, balance }
    );

    const billedUserId = account.billedUserId.toString();
    const recipients = new Set<string>([billedUserId, ...staff]);
    const holderUrl = await this.walletHolderUrl(account);
    const staffUrl = this.staffWalletUrl(account, property);

    for (const recipient of recipients) {
      await this.notificationService.createNotification(
        account.cuid,
        NotificationTypeEnum.PAYMENT,
        {
          type: NotificationTypeEnum.PAYMENT,
          recipientType: RecipientTypeEnum.INDIVIDUAL,
          recipient,
          priority:
            kind === 'owing' ? NotificationPriorityEnum.HIGH : NotificationPriorityEnum.MEDIUM,
          title,
          message,
          metadata: { ...this.accountMetadata(account), balanceInCents, facilityAlert: kind },
          actionUrl: recipient === billedUserId ? holderUrl : staffUrl,
          cuid: account.cuid,
        }
      );
    }
  }

  /**
   * Of the given users, those who can open the facility wallet in this client: managers and
   * above, plus staff whose department grants facility read. Others (e.g. maintenance or
   * security staff assigned to the property) get no wallet alerts they couldn't act on.
   */
  private async staffWhoCanViewWallet(
    cuid: string,
    userIds: (Types.ObjectId | string)[]
  ): Promise<string[]> {
    const uniqueIds = [...new Set(userIds.map((id) => id.toString()))];
    if (uniqueIds.length === 0) return uniqueIds;

    const { items: users } = await this.userDAO.list(
      { _id: { $in: uniqueIds }, cuids: { $elemMatch: { cuid, isConnected: true } } },
      { limit: 1000, projection: { cuids: 1 } },
      true
    );
    const { items: profiles } = await this.profileDAO.list(
      { user: { $in: uniqueIds } },
      { limit: 1000, projection: { user: 1, 'employeeInfo.department': 1 } },
      true
    );
    const departmentByUser = new Map(
      (profiles as any[]).map((profile) => [
        profile.user.toString(),
        profile.employeeInfo?.department as string | undefined,
      ])
    );

    return (users as any[])
      .filter((user) => {
        const roles: string[] = user.cuids.find((c: any) => c.cuid === cuid)?.roles ?? [];
        if (
          roles.some((role) => (ROLE_GROUPS.MANAGEMENT_ROLES as readonly string[]).includes(role))
        ) {
          return true;
        }
        if (!roles.includes(ROLES.STAFF)) return false;
        return staffCanRead('facility', departmentByUser.get(user._id.toString()));
      })
      .map((user) => user._id.toString());
  }

  private unitLabel(account: IFacilityAccount, property?: IPropertyDocument | null): string {
    const propertyName = property?.name ?? '';
    return account.unitNumber
      ? `${propertyName} ${account.unitNumber}`.trim()
      : propertyName || account.accountId;
  }

  /** The property's manager and assigned staff; falls back to every manager in the client. */
  private async notifyManagers(
    account: IFacilityAccount,
    property: IPropertyDocument | null,
    content: { title: string; message: string }
  ): Promise<void> {
    const recipients = new Set<string>(
      await this.staffWhoCanViewWallet(account.cuid, [
        ...(property?.assignedStaff ?? []),
        ...(property?.managedBy ? [property.managedBy] : []),
      ])
    );
    recipients.delete(account.billedUserId.toString());

    const shared = {
      type: NotificationTypeEnum.PAYMENT,
      priority: NotificationPriorityEnum.HIGH,
      title: content.title,
      message: content.message,
      metadata: this.accountMetadata(account),
      actionUrl: this.staffWalletUrl(account, property),
      cuid: account.cuid,
    };

    if (recipients.size === 0) {
      await this.notificationService.createNotification(
        account.cuid,
        NotificationTypeEnum.PAYMENT,
        {
          ...shared,
          recipientType: RecipientTypeEnum.ANNOUNCEMENT,
          targetRoles: [...ROLE_GROUPS.MANAGEMENT_ROLES],
        }
      );
      return;
    }
    for (const recipient of recipients) {
      await this.notificationService.createNotification(
        account.cuid,
        NotificationTypeEnum.PAYMENT,
        {
          ...shared,
          recipientType: RecipientTypeEnum.INDIVIDUAL,
          recipient,
        }
      );
    }
  }

  private async notifyTenantsOfSettingsChange(property: IPropertyDocument): Promise<void> {
    const accounts = await this.getEnrolledAccounts(property.cuid, property._id);
    for (const account of accounts) {
      await this.notificationService.createNotification(
        account.cuid,
        NotificationTypeEnum.PAYMENT,
        {
          type: NotificationTypeEnum.PAYMENT,
          recipientType: RecipientTypeEnum.INDIVIDUAL,
          recipient: account.billedUserId.toString(),
          priority: NotificationPriorityEnum.MEDIUM,
          title: t('facility.notifications.settingsUpdatedTitle'),
          message: t('facility.notifications.settingsUpdatedMessage', {
            property: property.name ?? '',
          }),
          metadata: this.accountMetadata(account),
          actionUrl: await this.walletHolderUrl(account),
          cuid: account.cuid,
        }
      );
    }
  }

  /**
   * Portal page where the tenant or owner sees their wallet. Portal routes are keyed by the
   * user's public uid, and links stay relative so the app (and its push taps) open them in place.
   */
  private async walletHolderUrl(account: IFacilityAccount): Promise<string | undefined> {
    const holder = await this.userDAO.getUserById(account.billedUserId.toString(), {
      projection: { uid: 1 },
    });
    return holder?.uid ? `/tenants/${account.cuid}/${holder.uid}/facility` : undefined;
  }

  /** Staff page for a wallet: the lease's facility tab, or the owned unit's page. */
  private staffWalletUrl(account: IFacilityAccount, property?: IPropertyDocument | null): string {
    if (account.accountType === FacilityAccountType.LEASE) {
      return `/leases/${account.cuid}/${account.accountId}?tab=facility`;
    }
    const propertyUrl = `/properties/${account.cuid}/${property?.pid ?? ''}`;
    return account.puid
      ? `${propertyUrl}/units/${account.puid}?tab=facility`
      : `${propertyUrl}?tab=facility`;
  }

  /** Notification metadata naming the wallet (luid for lease wallets, as before). */
  private accountMetadata(account: IFacilityAccount): Record<string, string> {
    return account.accountType === FacilityAccountType.LEASE
      ? { luid: account.accountId, accountId: account.accountId }
      : { accountId: account.accountId, accountType: account.accountType };
  }

  /** Identifies a wallet in summary rows; lease rows keep their luid so links still work. */
  private accountRowKeys(account: IFacilityAccount) {
    const isLease = account.accountType === FacilityAccountType.LEASE;
    return {
      accountId: account.accountId,
      accountType: account.accountType,
      luid: isLease ? account.accountId : null,
      // Owner rows link to the unit page and the owner wallet routes, which are keyed by puid
      puid: isLease ? null : (account.puid ?? null),
    };
  }

  /** Payment filter for this wallet's bills: by lease, or by unit + owner when there's none. */
  private billFilterForAccount(account: IFacilityAccount, billedProfileId: Types.ObjectId) {
    if (account.leaseId) return { cuid: account.cuid, lease: account.leaseId };
    return { cuid: account.cuid, lease: null, unitId: account.unitId, tenant: billedProfileId };
  }

  /**
   * The same filter when the caller has only the account. Bills store the billed person's
   * profile, so an owner wallet looks it up; a lease wallet needs no lookup.
   */
  async billFilterFor(account: IFacilityAccount) {
    if (account.leaseId) return { cuid: account.cuid, lease: account.leaseId };
    return this.billFilterForAccount(account, await this.getProfileIdForUser(account.billedUserId));
  }

  /** Fields that tie a new bill to this wallet. */
  billTargetForAccount(account: IFacilityAccount) {
    return account.leaseId
      ? { lease: account.leaseId }
      : { propertyId: account.propertyId, unitId: account.unitId };
  }

  /** Profile ids of the people billed, keyed by user id, in one lookup. */
  private async getProfileIdsForAccounts(
    accounts: IFacilityAccount[]
  ): Promise<Map<string, Types.ObjectId>> {
    const userIds = [...new Set(accounts.map((account) => account.billedUserId.toString()))];
    const { items } = await this.profileDAO.list(
      { user: { $in: userIds.map((id) => new Types.ObjectId(id)) } },
      { projection: '_id user', limit: userIds.length }
    );
    const byUser = new Map(
      items.map((profile) => [profile.user.toString(), profile._id as Types.ObjectId])
    );
    if (userIds.some((id) => !byUser.has(id))) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Tenant' }) });
    }
    return byUser;
  }

  private async getProfileIdForUser(userId: Types.ObjectId | string): Promise<Types.ObjectId> {
    const profile = await this.profileDAO.findFirst({ user: userId });
    if (!profile) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Tenant' }) });
    }
    return profile._id as Types.ObjectId;
  }

  /** Display names of the people billed (tenants or owners), keyed by user id. */
  private async getBilledNames(accounts: IFacilityAccount[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (accounts.length === 0) return names;
    const { items } = await this.profileDAO.list(
      { user: { $in: accounts.map((account) => account.billedUserId) } },
      { limit: 1000 },
      true
    );
    for (const profile of items as any[]) {
      const first = profile.personalInfo?.firstName ?? '';
      const last = profile.personalInfo?.lastName ?? '';
      names.set(profile.user.toString(), `${first} ${last}`.trim());
    }
    return names;
  }

  private async getPropertyOrThrow(cuid: string, pid: string): Promise<IPropertyDocument> {
    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }
    return property;
  }

  private async getPropertyById(
    cuid: string,
    propertyId: Types.ObjectId | string
  ): Promise<IPropertyDocument | null> {
    return this.propertyDAO.findFirst({ _id: propertyId, cuid });
  }

  private getItemOrThrow(property: IPropertyDocument, itemKey: string): IFacilityItem {
    const item = property.facility?.items?.find((i) => i.key === itemKey);
    if (!item) {
      throw new NotFoundError({ message: t('facility.errors.itemNotFound') });
    }
    return item;
  }

  // ── Wallet accounts ───────────────────────────────────────────────────────

  /** A lease wallet as a facility account. */
  leaseToAccount(lease: ILeaseDocument): IFacilityAccount {
    return {
      accountType: FacilityAccountType.LEASE,
      accountId: lease.luid,
      cuid: lease.cuid,
      propertyId: new Types.ObjectId(lease.property.id.toString()),
      ...(lease.property.unitId
        ? { unitId: new Types.ObjectId(lease.property.unitId.toString()) }
        : {}),
      leaseId: lease._id,
      unitNumber: lease.propertyUnitInfo?.unitNumber ?? null,
      billedUserId: new Types.ObjectId(lease.tenantId.toString()),
      overrides: lease.fees.facility?.overrides ?? [],
      currency: lease.fees.currency,
      acceptedPaymentMethod: lease.fees.acceptedPaymentMethod,
      periodAnchorDate: lease.duration.startDate,
      settledAt: lease.fees.facility?.settledAt ?? null,
    };
  }

  /** An owned unit's wallet as a facility account (needs unitOwner selected — see findOwnerUnit). */
  ownerUnitToAccount(unit: IPropertyUnitDocument): IFacilityAccount {
    const owner = unit.unitOwner;
    const facility = owner?.facility;
    // Callers check these first; a named error beats a wallet with no id downstream
    if (!owner?.user || !facility?.accountId) {
      throw new BadRequestError({ message: t('facility.errors.walletNotEnrolled') });
    }
    return {
      accountType: FacilityAccountType.OWNER,
      accountId: facility.accountId,
      puid: unit.puid,
      cuid: unit.cuid,
      propertyId: new Types.ObjectId(unit.propertyId.toString()),
      unitId: unit._id as Types.ObjectId,
      unitNumber: unit.unitNumber ?? null,
      billedUserId: owner.user,
      overrides: facility.overrides ?? [],
      currency: unit.fees.currency,
      acceptedPaymentMethod: facility.acceptedPaymentMethod,
      periodAnchorDate: facility.enrolledAt ?? unit.createdAt,
      settledAt: facility.settledAt ?? null,
    };
  }

  /** unitOwner is hidden by default on units, so owner lookups always ask for it. */
  private async findOwnerUnit(
    filter: Record<string, unknown>
  ): Promise<IPropertyUnitDocument | null> {
    return this.propertyUnitDAO.findFirst({ ...filter, deletedAt: null }, { select: '+unitOwner' });
  }

  /** Every wallet on the wallet at these properties: active leases and enrolled owners. */
  private async getEnrolledAccounts(
    cuid: string,
    propertyIds: Types.ObjectId | Types.ObjectId[],
    onlyAccountIds?: string[]
  ): Promise<IFacilityAccount[]> {
    const ids = Array.isArray(propertyIds) ? propertyIds : [propertyIds];
    // A lease wallet's id is its luid; an owner wallet has its own accountId
    const { items: leases } = await this.leaseDAO.list(
      {
        cuid,
        'property.id': { $in: ids },
        status: LeaseStatus.ACTIVE,
        'fees.facility.enabled': true,
        deletedAt: null,
        ...(onlyAccountIds ? { luid: { $in: onlyAccountIds } } : {}),
      },
      { limit: 5000, populate: LEASE_UNIT_POPULATE }
    );
    const { items: ownerUnits } = await this.propertyUnitDAO.list(
      {
        cuid,
        propertyId: { $in: ids },
        'unitOwner.facility.enabled': true,
        'unitOwner.facility.accountId': onlyAccountIds ? { $in: onlyAccountIds } : { $ne: null },
        'unitOwner.user': { $ne: null },
        deletedAt: null,
      },
      { limit: 5000, projection: '+unitOwner' }
    );
    return [
      ...leases.map((lease) => this.leaseToAccount(lease)),
      ...ownerUnits.map((unit) => this.ownerUnitToAccount(unit)),
    ];
  }

  private async getEnrolledAccountsOrThrow(
    cuid: string,
    property: IPropertyDocument,
    accountIds: string[]
  ): Promise<IFacilityAccount[]> {
    const uniqueIds = [...new Set(accountIds)];
    const matched = await this.getEnrolledAccounts(cuid, property._id, uniqueIds);
    if (matched.length !== uniqueIds.length) {
      throw new BadRequestError({ message: t('facility.errors.walletNotInProperty') });
    }
    return matched;
  }

  /** One enrolled wallet: a lease by luid, or an owner's wallet by its unit's puid. */
  private async getEnrolledAccountOrThrow(
    cuid: string,
    wallet: FacilityWalletTarget
  ): Promise<IFacilityAccount> {
    if ('luid' in wallet) {
      const lease = await this.leaseDAO.findFirst(
        { luid: wallet.luid, cuid, deletedAt: null },
        { populate: LEASE_UNIT_POPULATE }
      );
      if (!lease) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
      }
      if (!lease.fees.facility?.enabled) {
        throw new BadRequestError({ message: t('facility.errors.leaseNotEnrolled') });
      }
      return this.leaseToAccount(lease);
    }

    const unit = await this.findOwnerUnit({ puid: wallet.puid, cuid });
    if (!unit?.unitOwner?.user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }
    if (!unit.unitOwner.facility?.enabled || !unit.unitOwner.facility.accountId) {
      throw new BadRequestError({ message: t('facility.errors.walletNotEnrolled') });
    }
    return this.ownerUnitToAccount(unit);
  }

  /** The wallets a set of ledger rows belongs to (for refresh signals and conflict checks). */
  /** The wallets these ledger rows belong to: two lookups for the whole set. */
  private async getAccountsForEntries(
    cuid: string,
    entries: IFacilityLedgerEntry[]
  ): Promise<IFacilityAccount[]> {
    const leaseIds = new Set<string>();
    const ownerWallets = new Map<string, Types.ObjectId>();
    for (const entry of entries) {
      if (entry.accountType === FacilityAccountType.LEASE && entry.leaseId) {
        leaseIds.add(entry.leaseId.toString());
      } else if (entry.unitId) {
        ownerWallets.set(entry.accountId, entry.unitId as Types.ObjectId);
      }
    }

    const [{ items: leases }, { items: units }] = await Promise.all([
      leaseIds.size
        ? this.leaseDAO.list(
            { _id: { $in: [...leaseIds].map((id) => new Types.ObjectId(id)) }, cuid },
            { limit: leaseIds.size, populate: LEASE_UNIT_POPULATE }
          )
        : { items: [] as ILeaseDocument[] },
      ownerWallets.size
        ? this.propertyUnitDAO.list(
            {
              _id: { $in: [...ownerWallets.values()] },
              cuid,
              'unitOwner.facility.accountId': { $in: [...ownerWallets.keys()] },
              deletedAt: null,
            },
            { limit: ownerWallets.size, projection: '+unitOwner' }
          )
        : { items: [] as IPropertyUnitDocument[] },
    ]);
    return [
      ...leases.map((lease) => this.leaseToAccount(lease)),
      ...units.filter((unit) => unit.unitOwner?.user).map((unit) => this.ownerUnitToAccount(unit)),
    ];
  }

  /**
   * Every enrolled owner wallet across clients, a page at a time — for the daily billing job.
   * Lease wallets are listed by the job itself, as before.
   */
  async listEnrolledOwnerAccounts(
    page: number,
    pageSize: number
  ): Promise<{ accounts: IFacilityAccount[]; hasMore: boolean }> {
    const { items: units } = await this.propertyUnitDAO.list(
      {
        'unitOwner.facility.enabled': true,
        'unitOwner.facility.accountId': { $ne: null },
        'unitOwner.user': { $ne: null },
        deletedAt: null,
      },
      { limit: pageSize, skip: (page - 1) * pageSize, projection: '+unitOwner' }
    );
    return {
      accounts: units.map((unit) => this.ownerUnitToAccount(unit)),
      hasMore: units.length === pageSize,
    };
  }

  /**
   * A unit's outside owner and their billing settings, for the staff unit page. Works before
   * billing is switched on (and when the unit has no owner yet), unlike the wallet reads.
   */
  async getUnitOwner(cuid: string, puid: string, requestingUser: IRequestingUser) {
    this.assertStaff(requestingUser);
    const unit = await this.findOwnerUnit({ puid, cuid });
    if (!unit) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }
    const owner = unit.unitOwner;
    const facility = owner?.facility;
    const hasOwner = !!(owner?.name || owner?.email || owner?.user);

    return {
      puid: unit.puid,
      owner: hasOwner
        ? {
            name: owner?.name ?? null,
            email: owner?.email ?? null,
            phone: owner?.phone ?? null,
            // Accepted their invitation and can log in; otherwise contact details only
            linked: !!owner?.user,
          }
        : null,
      facility: {
        enabled: !!facility?.enabled,
        overrides: facility?.overrides ?? [],
        acceptedPaymentMethod: facility?.acceptedPaymentMethod ?? null,
        paymentInstructions: facility?.paymentInstructions ?? null,
        accountId: facility?.accountId ?? null,
        enrolledAt: facility?.enrolledAt ?? null,
        settledAt: facility?.settledAt ?? null,
      },
    };
  }

  /**
   * Switches facility billing on or off for an owned unit, and sets per-owner overrides.
   * Enrolling (or re-enrolling after a settlement) opens a fresh wallet, so a new owner never
   * inherits the previous owner's balance. A unit whose tenant already pays through a
   * facility-enabled lease can't also bill its owner.
   */
  async updateOwnerBilling(
    cuid: string,
    puid: string,
    input: {
      overrides?: { itemKey: string; amountInCents: number }[];
      acceptedPaymentMethod?: string;
      paymentInstructions?: string;
      enabled: boolean;
    },
    userId: string
  ) {
    const unit = await this.findOwnerUnit({ puid, cuid });
    if (!unit?.unitOwner?.user) {
      throw new NotFoundError({ message: t('facility.errors.unitHasNoOwner') });
    }
    preventTenantConflict(userId, unit.unitOwner.user);

    const property = await this.getPropertyById(cuid, unit.propertyId);
    const itemKeys = new Set((property?.facility?.items ?? []).map((item) => item.key));
    if ((input.overrides ?? []).some((override) => !itemKeys.has(override.itemKey))) {
      throw new BadRequestError({ message: t('facility.errors.itemNotFound') });
    }

    const current = unit.unitOwner.facility;
    const needsNewWallet = input.enabled && (!current?.accountId || !!current.settledAt);
    if (input.enabled && !current?.enabled) {
      const leaseWallet = await this.leaseDAO.findFirst({
        cuid,
        'property.unitId': unit._id,
        status: LeaseStatus.ACTIVE,
        'fees.facility.enabled': true,
        deletedAt: null,
      });
      if (leaseWallet) {
        throw new BadRequestError({ message: t('facility.errors.unitBilledThroughLease') });
      }
    }

    const set: Record<string, unknown> = { 'unitOwner.facility.enabled': input.enabled };
    if (input.overrides) set['unitOwner.facility.overrides'] = input.overrides;
    if (input.acceptedPaymentMethod) {
      set['unitOwner.facility.acceptedPaymentMethod'] = input.acceptedPaymentMethod;
    }
    if (input.paymentInstructions !== undefined) {
      set['unitOwner.facility.paymentInstructions'] = input.paymentInstructions;
    }
    if (needsNewWallet) {
      set['unitOwner.facility.accountId'] = generateShortUID();
      set['unitOwner.facility.enrolledAt'] = new Date();
      set['unitOwner.facility.settledAt'] = null;
    }

    // The update returns the unit as saved; unitOwner is hidden unless asked for
    const updatedUnit = await this.propertyUnitDAO.update(
      { _id: unit._id, cuid },
      { $set: set },
      { projection: '+unitOwner' }
    );
    const facility = updatedUnit?.unitOwner?.facility;

    // Switching billing off doesn't close the wallet: open bills and any balance wait for
    // settleOwnerAccount, so the response says when that step is still needed
    let needsSettlement = false;
    if (!input.enabled && facility?.accountId && !facility.settledAt && updatedUnit) {
      const account = this.ownerUnitToAccount(updatedUnit);
      const [balanceInCents, openBill] = await Promise.all([
        this.facilityLedgerDAO.getBalance(cuid, account.accountId),
        this.paymentDAO.findFirst({
          ...this.billFilterForAccount(
            account,
            await this.getProfileIdForUser(account.billedUserId)
          ),
          paymentType: PaymentRecordType.FACILITY_TOPUP,
          status: { $in: [PaymentRecordStatus.PENDING, PaymentRecordStatus.OVERDUE] },
          deletedAt: null,
        }),
      ]);
      needsSettlement = balanceInCents !== 0 || !!openBill;
    }

    return {
      needsSettlement,
      puid,
      enabled: !!facility?.enabled,
      accountId: facility?.accountId ?? null,
      overrides: facility?.overrides ?? [],
      acceptedPaymentMethod: facility?.acceptedPaymentMethod ?? null,
      paymentInstructions: facility?.paymentInstructions ?? null,
      enrolledAt: facility?.enrolledAt ?? null,
    };
  }

  /** Owners may only read their own unit's wallet; staff may read any in the client. */
  private async getOwnerUnitForReaderOrThrow(
    cuid: string,
    puid: string,
    requestingUser: IRequestingUser
  ): Promise<IPropertyUnitDocument> {
    const unit = await this.findOwnerUnit({ puid, cuid });
    if (!unit?.unitOwner?.user || !unit.unitOwner.facility?.accountId) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }
    const isStaff = (ROLE_GROUPS.EMPLOYEE_ROLES as readonly string[]).includes(requestingUser.role);
    const isThisOwner =
      requestingUser.role === ROLES.OWNER && unit.unitOwner.user.toString() === requestingUser.sub;
    if (!isStaff && !isThisOwner) {
      throw new ForbiddenError({ message: t('common.errors.forbidden') });
    }
    return unit;
  }

  /** Tenants may only read their own lease, owners none; staff may read any lease in the client. */
  private async getLeaseForReaderOrThrow(
    cuid: string,
    luid: string,
    requestingUser: IRequestingUser
  ): Promise<ILeaseDocument> {
    const lease = await this.leaseDAO.findFirst(
      { luid, cuid, deletedAt: null },
      { populate: LEASE_UNIT_POPULATE }
    );
    if (!lease) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }
    // Owners hold no tenancy, so no lease is ever theirs to read
    if (requestingUser.role === ROLES.OWNER) {
      throw new ForbiddenError({ message: t('common.errors.forbidden') });
    }
    if (requestingUser.role === ROLES.TENANT && lease.tenantId.toString() !== requestingUser.sub) {
      throw new ForbiddenError({ message: t('common.errors.forbidden') });
    }
    return lease;
  }
}
