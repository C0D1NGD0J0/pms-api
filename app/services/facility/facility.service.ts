import dayjs from 'dayjs';
import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import { UserDAO } from '@dao/userDAO';
import { LeaseDAO } from '@dao/leaseDAO';
import { ExpenseDAO } from '@dao/expenseDAO';
import { PaymentDAO } from '@dao/paymentDAO';
import { ProfileDAO } from '@dao/profileDAO';
import { envVariables } from '@shared/config';
import { PropertyDAO } from '@dao/propertyDAO';
import { S3Service } from '@services/fileUpload/awsS3';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { FinancialCalculator } from '@utils/financial';
import { SSEService } from '@services/sse/sse.service';
import { preventTenantConflict } from '@utils/helpers';
import { FacilityLedgerDAO } from '@dao/facilityLedgerDAO';
import { EventEmitterService } from '@services/eventEmitter';
import { generateShortUID, createLogger } from '@utils/index';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { ROLE_GROUPS, ROLES } from '@shared/constants/roles.constants';
import { getStaffGrantSet } from '@services/permission/permissionGrants';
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
  FacilityEntryType,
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
    luid: string;
  }[];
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

export interface IUnitChargeInput {
  charges: { luid: string; amountInCents: number }[];
  description: string;
  expenseId?: string;
  itemKey: string;
}

// Below this AI confidence the reading isn't pre-filled; staff type it from the photo
const MIN_SCAN_CONFIDENCE = 0.6;
// Usage more than this many times the unit's recent average is flagged for a second look
const UNUSUAL_USAGE_FACTOR = 5;

export interface IRequestingUser {
  role: string;
  sub: string;
}

interface IConstructor {
  // AI meter photo reading and signed photo links; optional for tests
  meterReadingAIService?: MeterReadingAIService;
  notificationService: NotificationService;
  featureFlagService: FeatureFlagService;
  facilityLedgerDAO: FacilityLedgerDAO;
  emitterService: EventEmitterService;
  subscriptionDAO: SubscriptionDAO;
  propertyDAO: PropertyDAO;
  // Checks a linked expense belongs to the same client/property; optional for unit tests
  expenseDAO?: ExpenseDAO;
  profileDAO: ProfileDAO;
  paymentDAO: PaymentDAO;
  sseService: SSEService;
  s3Service?: S3Service;
  leaseDAO: LeaseDAO;
  // Resolves staff roles so alerts only reach people who can open the wallet; optional for tests
  userDAO?: UserDAO;
}

// Settling the wallet only makes sense once the tenant has moved out
const MOVED_OUT_STATUSES: LeaseStatus[] = [
  LeaseStatus.TERMINATED,
  LeaseStatus.COMPLETED,
  LeaseStatus.EXPIRED,
];

// Days between the move-out bill and the automatic charge — the tenant's chance to pay first
const FINAL_BILL_NOTICE_DAYS = 5;

const PERIOD_MONTHS: Record<FacilityBillingFrequency, number> = {
  [FacilityBillingFrequency.QUARTERLY]: 3,
  [FacilityBillingFrequency.ANNUAL]: 12,
};

/**
 * Prepaid facility wallet (diesel, security, water…) per lease.
 * Every money movement is one FacilityLedgerEntry; the balance is the sum of those rows.
 */
export class FacilityService {
  private readonly log: Logger;
  private readonly leaseDAO: LeaseDAO;
  private readonly paymentDAO: PaymentDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly sseService: SSEService;
  private readonly propertyDAO: PropertyDAO;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly emitterService: EventEmitterService;
  private readonly facilityLedgerDAO: FacilityLedgerDAO;
  private readonly featureFlagService: FeatureFlagService;
  private readonly notificationService: NotificationService;
  private readonly expenseDAO?: ExpenseDAO;
  private readonly userDAO?: UserDAO;
  private readonly meterReadingAIService?: MeterReadingAIService;
  private readonly s3Service?: S3Service;

  constructor({
    meterReadingAIService,
    s3Service,
    notificationService,
    expenseDAO,
    userDAO,
    featureFlagService,
    facilityLedgerDAO,
    emitterService,
    subscriptionDAO,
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
    this.meterReadingAIService = meterReadingAIService;
    this.s3Service = s3Service;
    this.featureFlagService = featureFlagService;
    this.facilityLedgerDAO = facilityLedgerDAO;
    this.emitterService = emitterService;
    this.subscriptionDAO = subscriptionDAO;
    this.propertyDAO = propertyDAO;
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

  /** The wallet works only when the platform flag is on and the client's plan includes it. */
  async isAvailableForClient(cuid: string): Promise<boolean> {
    if (!this.featureFlagService.isEnabled(FeatureFlag.FACILITY_WALLET)) return false;
    const subscription = await this.subscriptionDAO.findFirst({ cuid });
    if (!subscription) return false;
    return subscriptionPlanConfig.hasFeature(subscription.planName, 'facilityWallet');
  }

  /** Property-wide views show every unit's balance and tenant name — staff only. */
  private assertStaff(requestingUser: IRequestingUser): void {
    if (!(ROLE_GROUPS.EMPLOYEE_ROLES as readonly string[]).includes(requestingUser.role)) {
      throw new ForbiddenError({ message: t('common.errors.forbidden') });
    }
  }

  private async assertAvailable(cuid: string): Promise<void> {
    if (!(await this.isAvailableForClient(cuid))) {
      throw new ForbiddenError({ message: t('facility.errors.notAvailable') });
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
    await this.assertAvailable(cuid);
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
    if (payload.paymentType !== PaymentRecordType.FACILITY_TOPUP) return;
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
   * Adds a paid facility top-up to the tenant's wallet. Safe to call more than once for the
   * same payment — the ledger's unique index keeps it to one credit.
   */
  async creditTopUp(payment: IPaymentDocument): Promise<void> {
    const isVerifiedTopUp =
      payment.paymentType === PaymentRecordType.FACILITY_TOPUP &&
      payment.status === PaymentRecordStatus.PAID &&
      !payment.managerReviewRequired &&
      !!payment.lease;
    if (!isVerifiedTopUp) return;

    const lease = await this.leaseDAO.findFirst({ _id: payment.lease, cuid: payment.cuid });
    if (!lease) {
      this.log.warn({ pytuid: payment.pytuid }, 'Facility top-up paid for a missing lease');
      return;
    }

    const inserted = await this.facilityLedgerDAO.insertEntriesOnce([
      {
        ...this.entryBase(lease),
        tenant: payment.tenant,
        type: FacilityEntryType.TOPUP,
        amountInCents: payment.baseAmount,
        currency: payment.currency || lease.fees.currency,
        description: payment.description || t('facility.descriptions.topUp'),
        sourcePaymentId: payment._id,
      },
    ]);

    if (inserted.length > 0) {
      await this.publishWalletChange(lease);
    }
  }

  /** Amount the tenant tops up each billing period: the sum of every facility item. */
  getTopUpAmountPerPeriod(property: IPropertyDocument, lease: ILeaseDocument): number {
    return this.getEffectiveItems(property, lease).reduce(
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
    lease: ILeaseDocument,
    property: IPropertyDocument,
    periodStart: Date
  ): Promise<number> {
    const tenantProfileId = await this.getTenantProfileId(lease);
    const fixedItems = this.getEffectiveItems(property, lease).filter(
      (item) => item.kind === FacilityItemKind.FIXED && item.amountInCents > 0
    );
    if (fixedItems.length === 0) return 0;

    const previousBalance = await this.facilityLedgerDAO.getBalance(
      lease.cuid,
      lease._id.toString()
    );
    const inserted = await this.facilityLedgerDAO.insertEntriesOnce(
      fixedItems.map((item) => ({
        ...this.entryBase(lease),
        tenant: tenantProfileId,
        type: FacilityEntryType.CHARGE,
        category: item.category,
        itemKey: item.key,
        amountInCents: -item.amountInCents,
        currency: lease.fees.currency,
        description: `${item.name} — ${dayjs(periodStart).format('MMM YYYY')}`,
        periodStart,
      }))
    );

    if (inserted.length > 0) {
      await this.afterDebit(lease, property, previousBalance);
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
    const existing = await this.getChargeBatchOrThrow(cuid, batch.property, batchId, userId);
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
    await this.assertAvailable(cuid);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const items = await this.getChargeBatchOrThrow(cuid, property, batchId, userId);

    await this.facilityLedgerDAO.softDeleteBatch(cuid, property._id.toString(), batchId);

    const leaseIds = [...new Set(items.map((entry) => entry.leaseId.toString()))];
    for (const leaseId of leaseIds) {
      const lease = await this.leaseDAO.findFirst({ _id: leaseId, cuid });
      if (lease) await this.publishWalletChange(lease, property);
    }
  }

  private async buildChargeBatch(
    cuid: string,
    pid: string,
    input: IUnitChargeInput,
    userId: string,
    batchId: string
  ) {
    await this.assertAvailable(cuid);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const item = this.getItemOrThrow(property, input.itemKey);
    if (input.charges.length === 0) {
      throw new BadRequestError({ message: t('facility.errors.noCharges') });
    }
    if (input.expenseId) {
      await this.assertExpenseBelongsToProperty(cuid, property, input.expenseId);
    }

    const leases = await this.getEnrolledLeasesOrThrow(
      cuid,
      property,
      input.charges.map((charge) => charge.luid)
    );
    // Staff can't charge (or waive) their own wallet
    leases.forEach((lease) => preventTenantConflict(userId, lease.tenantId));

    const entries: Partial<IFacilityLedgerEntry>[] = [];
    for (const charge of input.charges) {
      const lease = leases.find((l) => l.luid === charge.luid)!;
      entries.push({
        ...this.entryBase(lease),
        tenant: await this.getTenantProfileId(lease),
        type: FacilityEntryType.CHARGE,
        category: item.category,
        itemKey: item.key,
        amountInCents: -charge.amountInCents,
        currency: lease.fees.currency,
        description: input.description,
        batchId,
        createdBy: new Types.ObjectId(userId),
        ...(input.expenseId ? { sourceExpenseId: new Types.ObjectId(input.expenseId) } : {}),
      });
    }

    return { cuid, property, leases, entries, batchId };
  }

  private async writeChargeBatch(batch: {
    entries: Partial<IFacilityLedgerEntry>[];
    property: IPropertyDocument;
    leases: ILeaseDocument[];
    batchId: string;
    cuid: string;
  }): Promise<{ batchId: string; count: number }> {
    const previousBalances = await this.facilityLedgerDAO.getBalancesForLeases(
      batch.cuid,
      batch.leases.map((lease) => lease._id.toString())
    );

    await this.facilityLedgerDAO.insertEntriesOnce(batch.entries);

    for (const lease of batch.leases) {
      await this.afterDebit(lease, batch.property, previousBalances.get(lease._id.toString()) ?? 0);
    }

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

    const leaseIds = [...new Set(items.map((entry) => entry.leaseId.toString()))];
    for (const leaseId of leaseIds) {
      const lease = await this.leaseDAO.findFirst({ _id: leaseId, cuid });
      preventTenantConflict(userId, lease?.tenantId);
    }
    return items;
  }

  private async assertExpenseBelongsToProperty(
    cuid: string,
    property: IPropertyDocument,
    expenseId: string
  ): Promise<void> {
    if (!this.expenseDAO) return;
    const expense = await this.expenseDAO.findFirst({
      _id: expenseId,
      cuid,
      propertyId: property._id,
      deletedAt: null,
    });
    if (!expense) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Expense' }) });
    }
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
    input: { luid: string; itemKey: string },
    image: { buffer: Buffer; mimeType: string },
    photo: { key: string; url?: string } | null,
    userId: string
  ): Promise<IMeterScanResult> {
    await this.assertAvailable(cuid);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const item = this.getItemOrThrow(property, input.itemKey);
    if (item.kind !== FacilityItemKind.METERED || !item.meter) {
      throw new BadRequestError({ message: t('facility.errors.itemNotMetered') });
    }
    const [lease] = await this.getEnrolledLeasesOrThrow(cuid, property, [input.luid]);
    preventTenantConflict(userId, lease.tenantId);

    const leaseId = lease._id.toString();
    const lastReadings = await this.facilityLedgerDAO.getLastMeterReadings(
      cuid,
      [leaseId],
      item.key
    );
    const previousReading = lastReadings.get(leaseId)?.meterReading?.currentReading ?? null;
    const base = { photo, previousReading, unitLabel: item.meter.unitLabel };

    if (!this.meterReadingAIService?.isEnabled()) {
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
        leaseId,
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

  /** Meter photo keys are `facility/<name>|||<luid>|||_<time>.<ext>` (S3Service.buildS3Key). */
  private isMeterPhotoForLease(photoKey: string, luid: string): boolean {
    return photoKey.startsWith('facility/') && photoKey.includes(`|||${luid}|||`);
  }

  /** Last reading per enrolled unit for one metered item — pre-fills the readings form. */
  async getMeterReadingSheet(
    cuid: string,
    pid: string,
    itemKey: string,
    requestingUser: IRequestingUser
  ) {
    this.assertStaff(requestingUser);
    await this.assertAvailable(cuid);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const item = this.getItemOrThrow(property, itemKey);
    if (item.kind !== FacilityItemKind.METERED || !item.meter) {
      throw new BadRequestError({ message: t('facility.errors.itemNotMetered') });
    }

    const leases = await this.getEnrolledLeases(cuid, property._id);
    const lastReadings = await this.facilityLedgerDAO.getLastMeterReadings(
      cuid,
      leases.map((lease) => lease._id.toString()),
      itemKey
    );
    const rows = [];
    for (const lease of leases) {
      const last = lastReadings.get(lease._id.toString());
      rows.push({
        luid: lease.luid,
        unitNumber: lease.property.unitNumber ?? null,
        lastReading: last?.meterReading?.currentReading ?? null,
        lastReadingDate: last?.createdAt ?? null,
        ratePerUnitInCents: this.getEffectiveRate(item, lease),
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
    await this.assertAvailable(cuid);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const item = this.getItemOrThrow(property, input.itemKey);
    if (item.kind !== FacilityItemKind.METERED || !item.meter) {
      throw new BadRequestError({ message: t('facility.errors.itemNotMetered') });
    }

    const leases = await this.getEnrolledLeasesOrThrow(
      cuid,
      property,
      input.readings.map((reading) => reading.luid)
    );
    leases.forEach((lease) => preventTenantConflict(userId, lease.tenantId));
    const previousBalances = await this.facilityLedgerDAO.getBalancesForLeases(
      cuid,
      leases.map((lease) => lease._id.toString())
    );

    const lastReadings = await this.facilityLedgerDAO.getLastMeterReadings(
      cuid,
      leases.map((lease) => lease._id.toString()),
      item.key
    );

    const batchId = generateShortUID();
    const entries: Partial<IFacilityLedgerEntry>[] = [];
    for (const reading of input.readings) {
      const lease = leases.find((l) => l.luid === reading.luid)!;
      // A photo can only be attached to the lease it was scanned for (keys embed the luid)
      if (reading.photoKey && !this.isMeterPhotoForLease(reading.photoKey, lease.luid)) {
        throw new BadRequestError({ message: t('facility.errors.invalidMeterPhoto') });
      }
      const last = lastReadings.get(lease._id.toString());
      const previousReading = reading.meterReset ? 0 : (last?.meterReading?.currentReading ?? 0);
      if (reading.currentReading < previousReading) {
        throw new BadRequestError({
          message: t('facility.errors.readingTooLow', {
            unit: lease.property.unitNumber ?? lease.luid,
          }),
        });
      }

      const usage = reading.currentReading - previousReading;
      const rate = this.getEffectiveRate(item, lease);
      const amountInCents = Math.round(usage * rate);

      entries.push({
        ...this.entryBase(lease),
        tenant: await this.getTenantProfileId(lease),
        type: FacilityEntryType.CHARGE,
        category: item.category,
        itemKey: item.key,
        amountInCents: -amountInCents,
        currency: lease.fees.currency,
        description: `${item.name} · ${usage} ${item.meter.unitLabel} × ${FinancialCalculator.formatCurrency(rate, lease.fees.currency)}`,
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

    for (const lease of leases) {
      await this.afterDebit(lease, property, previousBalances.get(lease._id.toString()) ?? 0);
    }

    return { batchId, count: entries.length };
  }

  /** Manager correction, positive or negative, always with a reason for the audit trail. */
  async adjustBalance(
    cuid: string,
    luid: string,
    input: { amountInCents: number; reason: string },
    userId: string
  ): Promise<{ balanceInCents: number }> {
    await this.assertAvailable(cuid);
    if (!input.reason?.trim()) {
      throw new BadRequestError({ message: t('facility.errors.reasonRequired') });
    }

    const lease = await this.getEnrolledLeaseOrThrow(cuid, luid);
    preventTenantConflict(userId, lease.tenantId);
    const property = await this.getPropertyById(cuid, lease.property.id);
    const previousBalance = await this.facilityLedgerDAO.getBalance(cuid, lease._id.toString());

    await this.facilityLedgerDAO.insertEntriesOnce([
      {
        ...this.entryBase(lease),
        tenant: await this.getTenantProfileId(lease),
        type: FacilityEntryType.ADJUSTMENT,
        amountInCents: input.amountInCents,
        currency: lease.fees.currency,
        description: t('facility.descriptions.adjustment'),
        reason: input.reason.trim(),
        createdBy: new Types.ObjectId(userId),
      },
    ]);

    if (input.amountInCents < 0 && property) {
      await this.afterDebit(lease, property, previousBalance);
    } else {
      await this.publishWalletChange(lease, property);
    }

    // Read back rather than add up, so a concurrent change is reflected in the answer
    return { balanceInCents: await this.facilityLedgerDAO.getBalance(cuid, lease._id.toString()) };
  }

  /**
   * Move-out settlement — runs once per lease, even if two managers click at the same time:
   *  - money left over → recorded as refunded, and the manager is told to pay the tenant back
   *  - money owed → unpaid top-up bills are replaced by one final bill for exactly what is owed.
   *    The tenant is told now; if still unpaid after FINAL_BILL_NOTICE_DAYS the overdue
   *    auto-charge job collects it from their saved card or bank account (bank debits only
   *    after the PAD pre-debit notice). Without a saved method the manager is alerted instead.
   */
  async settleOnMoveOut(
    cuid: string,
    luid: string,
    userId: string
  ): Promise<{
    action: 'refunded' | 'billed' | 'none' | 'already_settled';
    amountInCents: number;
  }> {
    await this.assertAvailable(cuid);
    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }
    if (!MOVED_OUT_STATUSES.includes(lease.status)) {
      throw new BadRequestError({ message: t('facility.errors.leaseStillActive') });
    }
    preventTenantConflict(userId, lease.tenantId);

    const openBillFilter = {
      cuid,
      lease: lease._id,
      paymentType: PaymentRecordType.FACILITY_TOPUP,
      status: { $in: [PaymentRecordStatus.PENDING, PaymentRecordStatus.OVERDUE] },
      deletedAt: null,
    };
    // A bill already being paid online must finish first, or the tenant could pay twice
    const billBeingPaid = await this.paymentDAO.findFirst({
      ...openBillFilter,
      gatewayPaymentId: { $exists: true, $ne: null },
    });
    if (billBeingPaid) {
      throw new BadRequestError({ message: t('facility.errors.topUpInProgress') });
    }

    // Atomic claim: only the first request flips settledAt from empty to a date
    const claimed = await this.leaseDAO.update(
      { _id: lease._id, cuid, 'fees.facility.settledAt': null },
      { $set: { 'fees.facility.settledAt': new Date() } }
    );
    if (!claimed) return { action: 'already_settled', amountInCents: 0 };

    try {
      const balance = await this.facilityLedgerDAO.getBalance(cuid, lease._id.toString());
      if (balance === 0) {
        // Nothing settled — release the claim so a later correction can still be settled
        await this.leaseDAO.update(
          { _id: lease._id, cuid },
          { $unset: { 'fees.facility.settledAt': '' } }
        );
        return { action: 'none', amountInCents: 0 };
      }

      const property = await this.getPropertyById(cuid, lease.property.id);
      const tenantProfileId = await this.getTenantProfileId(lease);

      if (balance > 0) {
        // The unique index allows one move-out refund per lease — a second insert is skipped
        const inserted = await this.facilityLedgerDAO.insertEntriesOnce([
          {
            ...this.entryBase(lease),
            tenant: tenantProfileId,
            type: FacilityEntryType.REFUND,
            amountInCents: -balance,
            currency: lease.fees.currency,
            description: t('facility.descriptions.moveOutRefund'),
            createdBy: new Types.ObjectId(userId),
          },
        ]);
        if (inserted.length === 0) return { action: 'already_settled', amountInCents: 0 };

        await this.publishWalletChange(lease, property);
        await this.notifyManagers(lease, property, {
          title: t('facility.notifications.payBackTitle'),
          message: t('facility.notifications.payBackMessage', {
            amount: FinancialCalculator.formatCurrency(balance, lease.fees.currency),
            unit: this.unitLabel(lease, property),
          }),
        }).catch((error) =>
          this.log.error({ error, luid }, 'Failed to notify managers of a move-out pay-back')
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
        tenant: tenantProfileId,
        lease: lease._id,
        baseAmount: owed,
        processingFee: 0,
        currency: lease.fees.currency,
        dueDate,
        description,
        lineItems: [{ description, amountInCents: owed }],
        recordedBy: new Types.ObjectId(userId),
        // pm_initiated marks this as the move-out bill the overdue auto-charge job may collect
        paymentSource: 'pm_initiated',
        isManualEntry: false,
      });

      this.emitterService.emit(EventTypes.PAYMENT_REQUEST_CREATED, {
        tenantUserId: lease.tenantId.toString(),
        amountInCents: owed,
        dueDate,
        pytuid: finalBill.pytuid,
        cuid,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        currency: lease.fees.currency,
      });
      await this.notificationService
        .createNotification(cuid, NotificationTypeEnum.PAYMENT, {
          type: NotificationTypeEnum.PAYMENT,
          recipientType: RecipientTypeEnum.INDIVIDUAL,
          recipient: lease.tenantId.toString(),
          priority: NotificationPriorityEnum.HIGH,
          required: true,
          title: t('facility.notifications.finalBillTitle'),
          message: t('facility.notifications.finalBillMessage', {
            amount: FinancialCalculator.formatCurrency(owed, lease.fees.currency),
            date: dayjs(dueDate).format('D MMM YYYY'),
          }),
          metadata: { luid: lease.luid, pytuid: finalBill.pytuid },
          cuid,
        })
        .catch((error) =>
          this.log.error({ error, luid }, 'Failed to notify tenant of the move-out bill')
        );

      return { action: 'billed', amountInCents: owed };
    } catch (error) {
      // Release the claim so the manager can try again
      await this.leaseDAO.update(
        { _id: lease._id, cuid },
        { $unset: { 'fees.facility.settledAt': '' } }
      );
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
      if (payment?.paymentType !== PaymentRecordType.FACILITY_TOPUP || !payment.lease) return;

      const lease = await this.leaseDAO.findFirst({ _id: payment.lease, cuid: payment.cuid });
      // After move-out settlement the wallet already records the pay-back, so a refund made
      // from the platform (Paystack/Stripe) to return the balance needs no correction
      if (!lease || lease.fees.facility?.settledAt) return;
      const property = await this.getPropertyById(lease.cuid, lease.property.id);

      await this.notifyManagers(lease, property, {
        title: t('facility.notifications.topUpRefundedTitle'),
        message: t('facility.notifications.topUpRefundedMessage', {
          amount: FinancialCalculator.formatCurrency(
            payload.refundAmount,
            payment.currency || lease.fees.currency
          ),
          unit: this.unitLabel(lease, property),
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
    await this.assertAvailable(cuid);
    const lease = await this.getLeaseForReaderOrThrow(cuid, luid, requestingUser);
    const property = await this.getPropertyById(cuid, lease.property.id);
    const leaseId = lease._id.toString();

    const balanceInCents = await this.facilityLedgerDAO.getBalance(cuid, leaseId);
    const threshold = property?.facility?.lowBalanceThresholdInCents ?? 0;
    const entries = await this.facilityLedgerDAO.listForLease(cuid, leaseId, {
      limit: pagination.limit ?? 20,
      skip: ((pagination.page ?? 1) - 1) * (pagination.limit ?? 20),
    });

    return {
      luid: lease.luid,
      enabled: !!lease.fees.facility?.enabled,
      settledAt: lease.fees.facility?.settledAt ?? null,
      currency: lease.fees.currency,
      balanceInCents,
      status: this.balanceStatus(balanceInCents, threshold),
      lowBalanceThresholdInCents: threshold,
      billingFrequency: property?.facility?.billingFrequency ?? null,
      topUpPerPeriodInCents: property ? this.getTopUpAmountPerPeriod(property, lease) : 0,
      items: property ? this.getEffectiveItems(property, lease) : [],
      entries: await this.signMeterPhotos(entries.items),
      pagination: entries.pagination,
    };
  }

  /** "Where your money went": totals per category for a date range. Safe to show tenants. */
  async getLeaseSummary(
    cuid: string,
    luid: string,
    requestingUser: IRequestingUser,
    range: { from?: Date; to?: Date }
  ) {
    await this.assertAvailable(cuid);
    const lease = await this.getLeaseForReaderOrThrow(cuid, luid, requestingUser);
    const totals = await this.facilityLedgerDAO.getCategoryTotals(
      cuid,
      { leaseId: lease._id.toString() },
      range
    );
    return { currency: lease.fees.currency, ...this.summariseTotals(totals) };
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
    await this.assertAvailable(cuid);

    const { items: properties } = await this.propertyDAO.list(
      { cuid, deletedAt: null, 'facility.items.0': { $exists: true } },
      { limit: 1000 }
    );
    const totals = await this.facilityLedgerDAO.getCategoryTotals(cuid, {}, range);

    const { items: leases } = await this.leaseDAO.list(
      {
        cuid,
        'property.id': { $in: properties.map((property) => property._id) },
        status: LeaseStatus.ACTIVE,
        'fees.facility.enabled': true,
        deletedAt: null,
      },
      { limit: 5000 }
    );
    const balances = await this.facilityLedgerDAO.getBalancesForLeases(
      cuid,
      leases.map((lease) => lease._id.toString())
    );
    const tenantNames = await this.getTenantNames(leases);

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

    for (const lease of leases) {
      const index = properties.findIndex((p) => p._id.toString() === lease.property.id.toString());
      if (index === -1) continue;
      const property = properties[index];
      const row = propertyRows[index];
      const balanceInCents = balances.get(lease._id.toString()) ?? 0;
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
          luid: lease.luid,
          pid: property.pid,
          propertyName: property.name,
          unitNumber: lease.property.unitNumber ?? null,
          tenantName: tenantNames.get(lease.tenantId.toString()) ?? null,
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
      unitsOnWallet: leases.length,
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
    await this.assertAvailable(cuid);
    const property = await this.getPropertyOrThrow(cuid, pid);
    const threshold = property.facility?.lowBalanceThresholdInCents ?? 0;

    const totals = await this.facilityLedgerDAO.getCategoryTotals(
      cuid,
      { propertyId: property._id.toString() },
      range
    );

    const leases = await this.getEnrolledLeases(cuid, property._id);
    const balances = await this.facilityLedgerDAO.getBalancesForLeases(
      cuid,
      leases.map((lease) => lease._id.toString())
    );
    const tenantNames = await this.getTenantNames(leases);

    const statusOrder: Record<FacilityBalanceStatus, number> = { owing: 0, low: 1, healthy: 2 };
    const units = leases
      .map((lease) => {
        const balanceInCents = balances.get(lease._id.toString()) ?? 0;
        return {
          luid: lease.luid,
          unitNumber: lease.property.unitNumber ?? null,
          tenantName: tenantNames.get(lease.tenantId.toString()) ?? null,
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

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** Adds a short-lived signed link to each meter photo so tenants and staff can view it. */
  private async signMeterPhotos<
    T extends { meterReading?: { photo?: { key: string; url?: string } } },
  >(entries: T[]): Promise<T[]> {
    const photos = entries
      .map((entry) => entry.meterReading?.photo)
      .filter((photo): photo is { key: string; url?: string } => !!photo?.key);
    if (photos.length > 0 && this.s3Service) {
      await this.s3Service.signFileUrls(photos);
    }
    return entries;
  }

  /** Property items with this lease's amount overrides applied. */
  getEffectiveItems(property: IPropertyDocument, lease: ILeaseDocument): IFacilityItem[] {
    const overrides = new Map(
      (lease.fees.facility?.overrides ?? []).map((override) => [
        override.itemKey,
        override.amountInCents,
      ])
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
   * Billing periods run from the lease start date (quarterly = every 3 months, annual = yearly),
   * so a tenant's first period starts on move-in day. Returns null before the lease starts.
   */
  getPeriodStart(
    lease: ILeaseDocument,
    frequency: FacilityBillingFrequency,
    onDate: Date = new Date()
  ): Date | null {
    const leaseStart = dayjs(lease.duration.startDate).startOf('day');
    const day = dayjs(onDate).startOf('day');
    if (day.isBefore(leaseStart)) return null;

    const periodMonths = PERIOD_MONTHS[frequency];
    const periodsElapsed = Math.floor(day.diff(leaseStart, 'month') / periodMonths);
    return leaseStart.add(periodsElapsed * periodMonths, 'month').toDate();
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

    for (const row of totals) {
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

    return { toppedUpInCents, spentInCents, spentByCategory };
  }

  private getEffectiveRate(item: IFacilityItem, _lease: ILeaseDocument): number {
    return item.meter?.ratePerUnitInCents ?? 0;
  }

  private entryBase(lease: ILeaseDocument) {
    return {
      cuid: lease.cuid,
      leaseId: lease._id,
      propertyId: new Types.ObjectId(lease.property.id.toString()),
      ...(lease.property.unitId
        ? { unitId: new Types.ObjectId(lease.property.unitId.toString()) }
        : {}),
    };
  }

  /** After money goes out: refresh screens, then alert when the balance first crosses a line. */
  private async afterDebit(
    lease: ILeaseDocument,
    property: IPropertyDocument,
    previousBalance: number
  ): Promise<void> {
    await this.publishWalletChange(lease, property);

    try {
      const threshold = property.facility?.lowBalanceThresholdInCents ?? 0;
      const newBalance = await this.facilityLedgerDAO.getBalance(lease.cuid, lease._id.toString());
      const becameOwing = previousBalance >= 0 && newBalance < 0;
      const becameLow = !becameOwing && previousBalance > threshold && newBalance <= threshold;
      if (becameOwing || becameLow) {
        await this.sendBalanceAlert(lease, property, newBalance, becameOwing ? 'owing' : 'low');
      }
    } catch (error) {
      this.log.error({ error, luid: lease.luid }, 'Facility low-balance check failed');
    }
  }

  /** Live refresh signal (no amounts) to the tenant, assigned staff and managers. */
  private async publishWalletChange(
    lease: ILeaseDocument,
    property?: IPropertyDocument | null
  ): Promise<void> {
    const event = { resource: 'facility' as const, action: 'updated', resourceUId: lease.luid };
    try {
      await this.sseService.broadcastToClient(lease.cuid, event, 'resource-event', undefined, [
        ...ROLE_GROUPS.MANAGEMENT_ROLES,
      ]);
      const directRecipients = [
        lease.tenantId.toString(),
        ...(await this.staffWhoCanViewWallet(lease.cuid, property?.assignedStaff ?? [])),
      ];
      for (const userId of new Set(directRecipients)) {
        await this.sseService.sendToUser(userId, lease.cuid, event, 'resource-event');
      }
    } catch (error) {
      this.log.warn({ error, luid: lease.luid }, 'Facility SSE notify failed (non-fatal)');
    }
  }

  private async sendBalanceAlert(
    lease: ILeaseDocument,
    property: IPropertyDocument,
    balanceInCents: number,
    kind: 'low' | 'owing'
  ): Promise<void> {
    const unit = lease.property.unitNumber
      ? `${property.name ?? ''} ${lease.property.unitNumber}`.trim()
      : (property.name ?? lease.luid);
    const balance = FinancialCalculator.formatCurrency(
      Math.abs(balanceInCents),
      lease.fees.currency
    );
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

    const recipients = new Set<string>([
      lease.tenantId.toString(),
      ...(await this.staffWhoCanViewWallet(lease.cuid, [
        ...(property.assignedStaff ?? []),
        ...(property.managedBy ? [property.managedBy] : []),
      ])),
    ]);

    for (const recipient of recipients) {
      const isTenant = recipient === lease.tenantId.toString();
      await this.notificationService.createNotification(lease.cuid, NotificationTypeEnum.PAYMENT, {
        type: NotificationTypeEnum.PAYMENT,
        recipientType: RecipientTypeEnum.INDIVIDUAL,
        recipient,
        priority:
          kind === 'owing' ? NotificationPriorityEnum.HIGH : NotificationPriorityEnum.MEDIUM,
        title,
        message,
        metadata: { luid: lease.luid, balanceInCents, facilityAlert: kind },
        actionUrl: isTenant
          ? `${envVariables.FRONTEND.URL}/tenants/${lease.cuid}/${recipient}/facility`
          : `${envVariables.FRONTEND.URL}/leases/${lease.cuid}/${lease.luid}?tab=facility`,
        cuid: lease.cuid,
      });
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
    if (uniqueIds.length === 0 || !this.userDAO) return uniqueIds;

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
        const grants =
          getStaffGrantSet(departmentByUser.get(user._id.toString()))['facility'] ?? [];
        return grants.some((grant) => grant.startsWith('read:'));
      })
      .map((user) => user._id.toString());
  }

  private unitLabel(lease: ILeaseDocument, property?: IPropertyDocument | null): string {
    const propertyName = property?.name ?? '';
    return lease.property.unitNumber
      ? `${propertyName} ${lease.property.unitNumber}`.trim()
      : propertyName || lease.luid;
  }

  /** The property's manager and assigned staff; falls back to every manager in the client. */
  private async notifyManagers(
    lease: ILeaseDocument,
    property: IPropertyDocument | null,
    content: { title: string; message: string }
  ): Promise<void> {
    const recipients = new Set<string>(
      await this.staffWhoCanViewWallet(lease.cuid, [
        ...(property?.assignedStaff ?? []),
        ...(property?.managedBy ? [property.managedBy] : []),
      ])
    );
    recipients.delete(lease.tenantId.toString());

    const shared = {
      type: NotificationTypeEnum.PAYMENT,
      priority: NotificationPriorityEnum.HIGH,
      title: content.title,
      message: content.message,
      metadata: { luid: lease.luid },
      actionUrl: `${envVariables.FRONTEND.URL}/leases/${lease.cuid}/${lease.luid}?tab=facility`,
      cuid: lease.cuid,
    };

    if (recipients.size === 0) {
      await this.notificationService.createNotification(lease.cuid, NotificationTypeEnum.PAYMENT, {
        ...shared,
        recipientType: RecipientTypeEnum.ANNOUNCEMENT,
        targetRoles: [...ROLE_GROUPS.MANAGEMENT_ROLES],
      });
      return;
    }
    for (const recipient of recipients) {
      await this.notificationService.createNotification(lease.cuid, NotificationTypeEnum.PAYMENT, {
        ...shared,
        recipientType: RecipientTypeEnum.INDIVIDUAL,
        recipient,
      });
    }
  }

  private async notifyTenantsOfSettingsChange(property: IPropertyDocument): Promise<void> {
    const leases = await this.getEnrolledLeases(property.cuid, property._id);
    for (const lease of leases) {
      await this.notificationService.createNotification(lease.cuid, NotificationTypeEnum.PAYMENT, {
        type: NotificationTypeEnum.PAYMENT,
        recipientType: RecipientTypeEnum.INDIVIDUAL,
        recipient: lease.tenantId.toString(),
        priority: NotificationPriorityEnum.MEDIUM,
        title: t('facility.notifications.settingsUpdatedTitle'),
        message: t('facility.notifications.settingsUpdatedMessage', {
          property: property.name ?? '',
        }),
        metadata: { luid: lease.luid },
        actionUrl: `${envVariables.FRONTEND.URL}/tenants/${lease.cuid}/${lease.tenantId}/facility`,
        cuid: lease.cuid,
      });
    }
  }

  private async getTenantProfileId(lease: ILeaseDocument): Promise<Types.ObjectId> {
    const profile = await this.profileDAO.findFirst({ user: lease.tenantId });
    if (!profile) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Tenant' }) });
    }
    return profile._id as Types.ObjectId;
  }

  private async getTenantNames(leases: ILeaseDocument[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (leases.length === 0) return names;
    const { items } = await this.profileDAO.list(
      { user: { $in: leases.map((lease) => lease.tenantId) } },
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

  private async getEnrolledLeases(
    cuid: string,
    propertyId: Types.ObjectId
  ): Promise<ILeaseDocument[]> {
    const { items } = await this.leaseDAO.list(
      {
        cuid,
        'property.id': propertyId,
        status: LeaseStatus.ACTIVE,
        'fees.facility.enabled': true,
        deletedAt: null,
      },
      { limit: 1000 }
    );
    return items;
  }

  private async getEnrolledLeasesOrThrow(
    cuid: string,
    property: IPropertyDocument,
    luids: string[]
  ): Promise<ILeaseDocument[]> {
    const uniqueLuids = [...new Set(luids)];
    const enrolled = await this.getEnrolledLeases(cuid, property._id);
    const matched = enrolled.filter((lease) => uniqueLuids.includes(lease.luid));
    if (matched.length !== uniqueLuids.length) {
      throw new BadRequestError({ message: t('facility.errors.leaseNotInProperty') });
    }
    return matched;
  }

  private async getEnrolledLeaseOrThrow(cuid: string, luid: string): Promise<ILeaseDocument> {
    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }
    if (!lease.fees.facility?.enabled) {
      throw new BadRequestError({ message: t('facility.errors.leaseNotEnrolled') });
    }
    return lease;
  }

  /** Tenants may only read their own lease, owners none; staff may read any lease in the client. */
  private async getLeaseForReaderOrThrow(
    cuid: string,
    luid: string,
    requestingUser: IRequestingUser
  ): Promise<ILeaseDocument> {
    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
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
