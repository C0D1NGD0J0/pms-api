import dayjs from 'dayjs';
import Logger from 'bunyan';
import { FinancialCalculator } from '@utils/financial';
import { calcPercentage, createLogger, msToDays } from '@utils/index';
import { ListResultWithPagination } from '@interfaces/utils.interface';
import { type PipelineStage, type QueryFilter, Model, Types } from 'mongoose';
import { PaymentRecordStatus, PaymentRecordType, IPaymentDocument } from '@interfaces/index';

import { BaseDAO } from './baseDAO';
import { IFindOptions } from './interfaces/baseDAO.interface';
import { IPaymentDAO } from './interfaces/paymentsDAO.interface';

/** A payment's base amount net of its (cumulative) refunds, for revenue aggregations. */
const NET_OF_REFUNDS_EXPR = {
  $subtract: ['$baseAmount', { $min: [{ $ifNull: ['$refund.amount', 0] }, '$baseAmount'] }],
};

export class PaymentDAO extends BaseDAO<IPaymentDocument> implements IPaymentDAO {
  private readonly log: Logger;

  constructor({ paymentModel }: { paymentModel: Model<IPaymentDocument> }) {
    super(paymentModel);
    this.log = createLogger('PaymentDAO');
  }

  async findByCuid(
    cuid: string,
    filters?: {
      status?: PaymentRecordStatus;
      paymentType?: PaymentRecordType;
      tenantId?: string;
      leaseId?: string;
      dueDate?: any;
      pendingReview?: boolean; // When true, return only staff-initiated entries awaiting PM confirmation
    },
    opts?: IFindOptions
  ): ListResultWithPagination<IPaymentDocument[]> {
    try {
      if (!cuid) {
        throw new Error('Client ID is required');
      }

      // Exclude vendor expense records — those have vendorId set and are internal
      // accounting entries (cost side of a billable maintenance request), not
      // tenant-facing payments. Including them skews metrics and the payments list.
      const query: QueryFilter<IPaymentDocument> = {
        cuid,
        deletedAt: null,
        vendorId: { $exists: false },
      };

      if (filters?.status) query.status = filters.status;
      if (filters?.paymentType) query.paymentType = filters.paymentType;
      if (filters?.tenantId) query.tenant = filters.tenantId;
      if (filters?.leaseId) query.lease = filters.leaseId;
      if (filters?.dueDate) query.dueDate = filters.dueDate;
      if (filters?.pendingReview === true) query.managerReviewRequired = true;

      const populateOpts = {
        ...opts,
        sort: opts?.sort || { dueDate: -1 },
        populate: opts?.populate || [
          { path: 'tenant', select: 'personalInfo.firstName personalInfo.lastName user' },
          { path: 'lease', select: 'luid leaseNumber status property duration' },
        ],
      };

      return await this.list(query, populateOpts);
    } catch (error: any) {
      this.log.error('Error finding payments by cuid:', error);
      throw this.throwErrorHandler(error);
    }
  }

  async findByPid(
    pid: string,
    cuid: string,
    opts?: IFindOptions
  ): Promise<IPaymentDocument | null> {
    try {
      if (!pid || !cuid) {
        throw new Error('Payment ID and Client ID are required');
      }

      return await this.findFirst({ pid, cuid, deletedAt: null }, opts);
    } catch (error: any) {
      this.log.error('Error finding payment by pid:', error);
      throw this.throwErrorHandler(error);
    }
  }

  async findByTenant(
    tenantId: string,
    cuid: string,
    status?: PaymentRecordStatus,
    opts?: IFindOptions
  ): ListResultWithPagination<IPaymentDocument[]> {
    try {
      if (!tenantId || !cuid) {
        throw new Error('Tenant ID and Client ID are required');
      }

      const query: QueryFilter<IPaymentDocument> = {
        tenant: tenantId,
        cuid,
        deletedAt: null,
      };

      if (status) query.status = status;

      const populateOpts = {
        ...opts,
        sort: opts?.sort || { dueDate: -1 },
        populate: opts?.populate || [
          { path: 'lease', select: 'luid leaseNumber status property duration' },
        ],
      };

      return await this.list(query, populateOpts);
    } catch (error: any) {
      this.log.error('Error finding payments by tenant:', error);
      throw this.throwErrorHandler(error);
    }
  }

  async findByLease(
    leaseId: string,
    cuid: string,
    opts?: IFindOptions
  ): ListResultWithPagination<IPaymentDocument[]> {
    try {
      if (!leaseId || !cuid) {
        throw new Error('Lease ID and Client ID are required');
      }

      const populateOpts = {
        ...opts,
        sort: opts?.sort || { dueDate: -1 },
        populate: opts?.populate || [
          { path: 'tenant', select: 'personalInfo.firstName personalInfo.lastName user' },
        ],
      };

      return await this.list({ lease: leaseId, cuid, deletedAt: null }, populateOpts);
    } catch (error: any) {
      this.log.error('Error finding payments by lease:', error);
      throw this.throwErrorHandler(error);
    }
  }

  /**
   * @internal Cron method — returns past-due payments, optionally scoped to specific clients.
   * `dueBefore` is the cutoff (exclusive) — pass the start of the client's local "today" so a
   * payment isn't treated as past due on its own due date. Defaults to now.
   */
  async findOverduePayments(
    extraFilter?: Record<string, any>,
    pagination?: { limit?: number; skip?: number },
    dueBefore?: Date
  ): ListResultWithPagination<IPaymentDocument[]> {
    try {
      return await this.list(
        {
          status: { $in: [PaymentRecordStatus.PENDING, PaymentRecordStatus.OVERDUE] },
          dueDate: { $lt: dueBefore ?? dayjs().toDate() },
          'dispute.status': { $nin: ['open', 'needs_response', 'under_review'] },
          deletedAt: null,
          ...extraFilter,
        },
        pagination
      );
    } catch (error: any) {
      this.log.error('Error finding overdue payments:', error);
      throw this.throwErrorHandler(error);
    }
  }

  async findByPeriod(
    cuid: string,
    leaseId: string,
    month: number,
    year: number,
    opts?: IFindOptions
  ): Promise<IPaymentDocument | null> {
    try {
      if (!cuid || !leaseId) {
        throw new Error('Client ID and Lease ID are required');
      }

      if (!month || month < 1 || month > 12) {
        throw new Error('Valid month (1-12) is required');
      }

      if (!year || year < 2020) {
        throw new Error('Valid year (2020 or later) is required');
      }

      return await this.findFirst(
        {
          cuid,
          lease: leaseId,
          paymentType: PaymentRecordType.RENT,
          'period.month': month,
          'period.year': year,
          deletedAt: null,
        },
        opts
      );
    } catch (error: any) {
      this.log.error('Error finding payment by period:', error);
      throw this.throwErrorHandler(error);
    }
  }

  async findByGatewayId(
    gatewayPaymentId: string,
    cuid: string,
    opts?: IFindOptions
  ): Promise<IPaymentDocument | null> {
    try {
      if (!gatewayPaymentId || !cuid) {
        throw new Error('Gateway payment ID and cuid are required');
      }

      return await this.findFirst({ gatewayPaymentId, cuid, deletedAt: null }, opts);
    } catch (error: any) {
      this.log.error('Error finding payment by gateway ID:', error);
      throw this.throwErrorHandler(error);
    }
  }

  async updateStatus(
    pid: string,
    cuid: string,
    status: PaymentRecordStatus,
    additionalData?: any
  ): Promise<IPaymentDocument | null> {
    try {
      if (!pid || !cuid) {
        throw new Error('Payment ID and Client ID are required');
      }

      if (!status || !Object.values(PaymentRecordStatus).includes(status)) {
        throw new Error('Valid payment status is required');
      }

      const update: any = { status, ...additionalData };

      if (status === PaymentRecordStatus.PAID) {
        update.paidAt = new Date();
      }

      return await this.update({ pid, cuid, deletedAt: null }, update);
    } catch (error: any) {
      this.log.error('Error updating payment status:', error);
      throw this.throwErrorHandler(error);
    }
  }

  async getTenantPaymentMetrics(
    cuid: string,
    tenantId: string,
    options?: {
      includeHistory?: boolean;
      historyLimit?: number;
    }
  ): Promise<{
    payments: any[];
    metrics: {
      totalRentPaid: number;
      onTimePaymentRate: number;
      averagePaymentDelay: number;
    };
  }> {
    if (!cuid || !tenantId) {
      throw new Error('Client ID and Tenant ID are required');
    }

    try {
      const result = await this.list(
        {
          cuid,
          tenant: tenantId,
          deletedAt: null,
          // Rent metrics only — facility wallet top-ups have their own balance view
          paymentType: { $ne: PaymentRecordType.FACILITY_TOPUP },
        },
        {
          sort: { dueDate: -1 },
        },
        true
      );

      const allPayments = result.items;

      const paidPayments = allPayments.filter((p: any) => p.status === PaymentRecordStatus.PAID);
      // Same rule as the lease's financial summary: rent only, net of refunds
      const totalRentPaid = paidPayments
        .filter((p: any) => FinancialCalculator.isRentCharge(p))
        .reduce((sum: number, p: any) => sum + FinancialCalculator.netPaid(p), 0);

      // Paid payments with due dates — for on-time calculation
      // "On time" = paid by end of due day (23:59:59), not millisecond-exact
      const paidWithDueDate = paidPayments.filter((p: any) => p.dueDate && p.paidAt);
      const onTimePayments = paidWithDueDate.filter((p: any) => {
        return dayjs(p.paidAt).isBefore(dayjs(p.dueDate).endOf('day').add(1, 'second'));
      });

      // Currently overdue: status OVERDUE, or PENDING/FAILED with past due date
      const overduePayments = allPayments.filter(
        (p: any) =>
          p.status === PaymentRecordStatus.OVERDUE ||
          ((p.status === PaymentRecordStatus.PENDING || p.status === PaymentRecordStatus.FAILED) &&
            p.dueDate &&
            dayjs().isAfter(dayjs(p.dueDate).endOf('day')))
      );

      // On-time rate denominator includes both paid and currently overdue payments
      // so the rate drops when payments are missed (not just when they're eventually paid late)
      const totalRelevant = paidWithDueDate.length + overduePayments.length;
      const onTimePaymentRate =
        totalRelevant > 0 ? calcPercentage(onTimePayments.length, totalRelevant) : 0;

      // Delay calculation — combines paid late delays with currently overdue delays
      const paidDelays = paidWithDueDate.map((p: any) =>
        FinancialCalculator.daysLate(p.dueDate, p.paidAt)
      );
      const overdueDelays = overduePayments
        .filter((p: any) => p.dueDate)
        .map((p: any) => FinancialCalculator.daysLate(p.dueDate));

      const allDelays = [...paidDelays, ...overdueDelays];
      const averagePaymentDelay =
        allDelays.length > 0
          ? Math.round(allDelays.reduce((a: number, b: number) => a + b, 0) / allDelays.length)
          : 0;

      const historyLimit = options?.historyLimit || 50;
      const paymentHistory = options?.includeHistory
        ? allPayments.slice(0, historyLimit).map((payment: any) => ({
            id: payment._id.toString(),
            pytuid: payment.pytuid,
            invoiceNumber: payment.invoiceNumber,
            paymentType: payment.paymentType,
            amount: FinancialCalculator.paymentTotal(payment),
            status: payment.status,
            dueDate: payment.dueDate,
            paidAt: payment.paidAt,
            createdAt: payment.createdAt,
          }))
        : [];

      return {
        payments: paymentHistory,
        metrics: {
          totalRentPaid,
          onTimePaymentRate,
          averagePaymentDelay,
        },
      };
    } catch (error: any) {
      this.log.error('Error getting tenant payment metrics:', error);
      throw this.throwErrorHandler(error);
    }
  }

  /**
   * Aggregated payment stats for a client (or a specific tenant's profile).
   * Used by MetricsService for the PM dashboard and by UserService for the tenant detail page.
   *
   * @param cuid  Client unique ID
   * @param opts  Optional scoping — if profileId is provided, stats are scoped to that tenant
   */
  async getPaymentStats(
    cuid: string,
    opts?: { profileId?: string; propertyId?: string }
  ): Promise<{
    byCurrency: Array<{
      currency: string;
      totalRevenue: number;
      monthRevenue: number;
      pendingAmount: number;
    }>;
    overdueCount: number;
    totalCount: number;
    onTimeRate: number;
    avgPaymentDelayDays: number;
  }> {
    const now = new Date();
    const monthStart = dayjs.utc().startOf('month').toDate();

    // Exclude vendor expense records — same reason as findByCuid().
    // These are internal cost-side accounting entries (vendorId set), not
    // tenant-facing payments. Including them skews dashboard stats.
    // Facility top-ups are the tenant's prepaid wallet money, not revenue — the wallet has its own stats.
    const match: Record<string, any> = {
      cuid,
      deletedAt: null,
      vendorId: { $exists: false },
      paymentType: { $ne: PaymentRecordType.FACILITY_TOPUP },
    };
    if (opts?.profileId) {
      match.tenant = opts.profileId;
    }

    // When filtering by property, join to lease to access lease.property.id
    const propertyFilterStages: PipelineStage[] = [];
    if (opts?.propertyId) {
      propertyFilterStages.push(
        {
          $lookup: {
            from: 'leases',
            localField: 'lease',
            foreignField: '_id',
            as: '_leaseDoc',
          },
        },
        { $unwind: { path: '$_leaseDoc', preserveNullAndEmptyArrays: true } },
        {
          $match: {
            $or: [
              { '_leaseDoc.property.id': new Types.ObjectId(opts.propertyId) },
              { propertyId: new Types.ObjectId(opts.propertyId) },
            ],
          },
        }
      );
    }

    const results = await this.aggregate([
      { $match: match },
      ...propertyFilterStages,
      {
        $facet: {
          // Collected revenue: verified PAID records net of partial refunds. Deposit refunds are
          // money paid out, and unreviewed staff manual entries aren't verified yet.
          revenue: [
            {
              $match: {
                status: PaymentRecordStatus.PAID,
                paymentType: { $ne: PaymentRecordType.DEPOSIT_REFUND },
                managerReviewRequired: { $ne: true },
              },
            },
            { $addFields: { netAmount: NET_OF_REFUNDS_EXPR } },
            {
              $group: {
                _id: '$currency',
                totalRevenue: { $sum: '$netAmount' },
                monthRevenue: {
                  $sum: {
                    $cond: [{ $gte: ['$paidAt', monthStart] }, '$netAmount', 0],
                  },
                },
              },
            },
          ],
          // Unreviewed staff manual entries are expected but not yet collected
          pending: [
            {
              $match: {
                $or: [
                  { status: PaymentRecordStatus.PENDING },
                  {
                    status: PaymentRecordStatus.PAID,
                    managerReviewRequired: true,
                    paymentType: { $ne: PaymentRecordType.DEPOSIT_REFUND },
                  },
                ],
              },
            },
            { $group: { _id: '$currency', pendingAmount: { $sum: '$baseAmount' } } },
          ],
          // Count payments that are overdue by status OR pending/failed with past due date
          overdue: [
            {
              $match: {
                $or: [
                  { status: PaymentRecordStatus.OVERDUE },
                  {
                    status: { $in: [PaymentRecordStatus.PENDING, PaymentRecordStatus.FAILED] },
                    dueDate: { $lt: now },
                  },
                ],
              },
            },
            { $count: 'count' },
          ],
          // On-time rate: paid-on-time / (total paid with due date + currently overdue)
          timing: [
            {
              $match: {
                status: PaymentRecordStatus.PAID,
                dueDate: { $exists: true },
                paidAt: { $exists: true },
              },
            },
            {
              $project: {
                // End of due day = dueDate + 86399999ms (23:59:59.999)
                dueDayEnd: {
                  $add: [{ $dateTrunc: { date: '$dueDate', unit: 'day' } }, 86399999],
                },
                paidAt: 1,
              },
            },
            {
              $project: {
                delayMs: { $subtract: ['$paidAt', '$dueDayEnd'] },
                onTime: { $lte: ['$paidAt', '$dueDayEnd'] },
              },
            },
            {
              $group: {
                _id: null,
                totalPaid: { $sum: 1 },
                onTimeCount: { $sum: { $cond: ['$onTime', 1, 0] } },
                avgDelayMs: { $avg: { $max: ['$delayMs', 0] } },
              },
            },
          ],
          total: [{ $count: 'count' }],
        },
      },
    ]);

    const raw = (results[0] || {}) as any;
    const timing = raw.timing?.[0] || {};
    const totalPaid = timing.totalPaid || 0;
    const onTimeCount = timing.onTimeCount || 0;
    const avgDelayMs = timing.avgDelayMs || 0;
    const overdueCount = raw.overdue?.[0]?.count || 0;

    // Zip revenue and pending arrays by currency
    const revMap = new Map<string, { totalRevenue: number; monthRevenue: number }>(
      (raw.revenue || []).map((r: any) => [
        r._id,
        { totalRevenue: r.totalRevenue || 0, monthRevenue: r.monthRevenue || 0 },
      ])
    );
    const pendMap = new Map<string, number>(
      (raw.pending || []).map((p: any) => [p._id, p.pendingAmount || 0])
    );
    const allCurrencies = new Set([...pendMap.keys(), ...revMap.keys()]);
    const byCurrency = [...allCurrencies].map((currency) => ({
      currency,
      totalRevenue: revMap.get(currency)?.totalRevenue ?? 0,
      monthRevenue: revMap.get(currency)?.monthRevenue ?? 0,
      pendingAmount: pendMap.get(currency) ?? 0,
    }));

    // On-time rate denominator includes overdue so the rate drops when payments are missed
    const onTimeDenominator = totalPaid + overdueCount;

    return {
      byCurrency,
      overdueCount,
      totalCount: raw.total?.[0]?.count || 0,
      onTimeRate: onTimeDenominator > 0 ? calcPercentage(onTimeCount, onTimeDenominator) : 0,
      avgPaymentDelayDays: avgDelayMs > 0 ? Math.round(msToDays(avgDelayMs)) : 0,
    };
  }

  /**
   * Aggregate paid payment income grouped by (currency, propertyId) for the P&L summary.
   * Joins Payment → Lease to resolve the property reference stored on the lease.
   *
   * @param cuid      Client unique ID (tenant isolation)
   * @param dateMatch Mongoose date filter applied to paidAt
   */
  async getIncomeByPropertyAndCurrency(
    cuid: string,
    dateMatch: { $gte: Date; $lte: Date },
    propertyId?: string
  ): Promise<
    Array<{ _id: { currency: string; propertyId: string }; total: number; propertyName: string }>
  > {
    const results = await this.aggregate([
      {
        // Income is verified rent-side money kept by the client: held security deposits and
        // deposit refunds aren't income, unreviewed staff entries aren't verified yet, and
        // refunded amounts are netted out (same rules as dashboard revenue, minus deposits).
        $match: {
          cuid,
          status: PaymentRecordStatus.PAID,
          paymentType: {
            $nin: [
              PaymentRecordType.SECURITY_DEPOSIT,
              PaymentRecordType.DEPOSIT_REFUND,
              // Facility wallet money is held for the tenant's services, not kept as income
              PaymentRecordType.FACILITY_TOPUP,
            ],
          },
          managerReviewRequired: { $ne: true },
          paidAt: dateMatch,
          deletedAt: null,
          vendorId: { $exists: false },
        },
      },
      {
        $lookup: {
          from: 'leases',
          localField: 'lease',
          foreignField: '_id',
          as: 'leaseDoc',
        },
      },
      { $unwind: { path: '$leaseDoc', preserveNullAndEmptyArrays: false } },
      ...(propertyId
        ? [{ $match: { 'leaseDoc.property.id': new Types.ObjectId(propertyId) } }]
        : []),
      // Resolve property name — lease.property only stores id + address, not name
      {
        $lookup: {
          from: 'properties',
          localField: 'leaseDoc.property.id',
          foreignField: '_id',
          as: '_propertyDoc',
        },
      },
      {
        $group: {
          _id: { currency: '$currency', propertyId: '$leaseDoc.property.id' },
          total: { $sum: NET_OF_REFUNDS_EXPR },
          propertyName: {
            $first: {
              $ifNull: [{ $arrayElemAt: ['$_propertyDoc.name', 0] }, '$leaseDoc.property.address'],
            },
          },
        },
      },
    ]);
    return results as unknown as Array<{
      _id: { currency: string; propertyId: string };
      total: number;
      propertyName: string;
    }>;
  }
}
