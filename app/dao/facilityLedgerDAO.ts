import Logger from 'bunyan';
import { Model, Types } from 'mongoose';
import { createLogger } from '@utils/index';
import { ListResultWithPagination } from '@interfaces/utils.interface';
import { IFacilityLedgerEntryDocument, IFacilityLedgerEntry } from '@interfaces/facility.interface';

import { BaseDAO } from './baseDAO';
import { IFindOptions } from './interfaces/baseDAO.interface';
import {
  IFacilityCategoryTotal,
  IFacilityLedgerDAO,
} from './interfaces/facilityLedgerDAO.interface';

export class FacilityLedgerDAO
  extends BaseDAO<IFacilityLedgerEntryDocument>
  implements IFacilityLedgerDAO
{
  private readonly log: Logger;
  private readonly ledgerModel: Model<IFacilityLedgerEntryDocument>;

  constructor({
    facilityLedgerEntryModel,
  }: {
    facilityLedgerEntryModel: Model<IFacilityLedgerEntryDocument>;
  }) {
    super(facilityLedgerEntryModel);
    this.ledgerModel = facilityLedgerEntryModel;
    this.log = createLogger('FacilityLedgerDAO');
  }

  /**
   * Inserts entries one by one and skips any that already exist (unique index hit), so a
   * retried webhook or a re-run cron can never credit or charge twice.
   */
  async insertEntriesOnce(
    entries: Partial<IFacilityLedgerEntry>[]
  ): Promise<IFacilityLedgerEntryDocument[]> {
    const inserted: IFacilityLedgerEntryDocument[] = [];
    for (const entry of entries) {
      try {
        inserted.push(await this.ledgerModel.create(entry));
      } catch (error: any) {
        if (error?.code === 11000) {
          this.log.info(
            { leaseId: entry.leaseId, type: entry.type, itemKey: entry.itemKey },
            'Facility ledger entry already exists — skipped'
          );
          continue;
        }
        this.log.error({ error, leaseId: entry.leaseId }, 'Error inserting facility ledger entry');
        throw this.throwErrorHandler(error);
      }
    }
    return inserted;
  }

  /** Balance = sum of every live entry for the lease (positive = credit, negative = owing). */
  async getBalance(cuid: string, leaseId: string): Promise<number> {
    const balances = await this.getBalancesForLeases(cuid, [leaseId]);
    return balances.get(leaseId) ?? 0;
  }

  async getBalancesForLeases(cuid: string, leaseIds: string[]): Promise<Map<string, number>> {
    try {
      if (leaseIds.length === 0) return new Map();

      const rows = (await this.aggregate([
        {
          $match: {
            cuid,
            leaseId: { $in: leaseIds.map((id) => new Types.ObjectId(id)) },
            deletedAt: null,
          },
        },
        { $group: { _id: '$leaseId', balance: { $sum: '$amountInCents' } } },
      ])) as unknown as { _id: Types.ObjectId; balance: number }[];

      return new Map(rows.map((row) => [row._id.toString(), row.balance]));
    } catch (error: any) {
      this.log.error({ error, cuid }, 'Error calculating facility balances');
      throw this.throwErrorHandler(error);
    }
  }

  async listForLease(
    cuid: string,
    leaseId: string,
    opts?: IFindOptions
  ): ListResultWithPagination<IFacilityLedgerEntryDocument[]> {
    try {
      return await this.list(
        { cuid, leaseId: new Types.ObjectId(leaseId), deletedAt: null },
        { ...opts, sort: { createdAt: -1 } },
        true
      );
    } catch (error: any) {
      this.log.error({ error, cuid, leaseId }, 'Error listing facility ledger entries');
      throw this.throwErrorHandler(error);
    }
  }

  /** Money in and out grouped by entry type + category, for the tenant/property summaries. */
  async getCategoryTotals(
    cuid: string,
    match: { leaseId?: string; propertyId?: string },
    range: { from?: Date; to?: Date }
  ): Promise<IFacilityCategoryTotal[]> {
    try {
      const createdAt: Record<string, Date> = {};
      if (range.from) createdAt.$gte = range.from;
      if (range.to) createdAt.$lte = range.to;

      const rows = (await this.aggregate([
        {
          $match: {
            cuid,
            deletedAt: null,
            ...(match.leaseId && { leaseId: new Types.ObjectId(match.leaseId) }),
            ...(match.propertyId && { propertyId: new Types.ObjectId(match.propertyId) }),
            ...(Object.keys(createdAt).length > 0 && { createdAt }),
          },
        },
        {
          $group: {
            _id: { type: '$type', category: '$category' },
            amountInCents: { $sum: '$amountInCents' },
          },
        },
      ])) as unknown as { _id: { type: string; category?: string }; amountInCents: number }[];

      return rows.map((row) => ({
        type: row._id.type,
        category: row._id.category ?? null,
        amountInCents: row.amountInCents,
      }));
    } catch (error: any) {
      this.log.error({ error, cuid, match }, 'Error calculating facility category totals');
      throw this.throwErrorHandler(error);
    }
  }

  /** Average usage of a unit's last few readings (0 when there's no history). */
  async getAverageMeterUsage(
    cuid: string,
    leaseId: string,
    itemKey: string,
    lastN = 6
  ): Promise<number> {
    try {
      const rows = (await this.aggregate([
        {
          $match: {
            cuid,
            leaseId: new Types.ObjectId(leaseId),
            itemKey,
            'meterReading.meterReset': { $ne: true },
            'meterReading.usage': { $gt: 0 },
            deletedAt: null,
          },
        },
        { $sort: { createdAt: -1 } },
        { $limit: lastN },
        { $group: { _id: null, average: { $avg: '$meterReading.usage' } } },
      ])) as unknown as { average: number }[];
      return rows[0]?.average ?? 0;
    } catch (error: any) {
      this.log.error({ error, cuid, leaseId, itemKey }, 'Error averaging meter usage');
      throw this.throwErrorHandler(error);
    }
  }

  /** Latest meter reading per lease for one metered item, in a single query. */
  async getLastMeterReadings(
    cuid: string,
    leaseIds: string[],
    itemKey: string
  ): Promise<Map<string, IFacilityLedgerEntryDocument>> {
    try {
      if (leaseIds.length === 0) return new Map();

      const rows = (await this.aggregate([
        {
          $match: {
            cuid,
            leaseId: { $in: leaseIds.map((id) => new Types.ObjectId(id)) },
            itemKey,
            'meterReading.currentReading': { $exists: true },
            deletedAt: null,
          },
        },
        { $sort: { createdAt: -1 } },
        { $group: { _id: '$leaseId', latest: { $first: '$$ROOT' } } },
      ])) as unknown as { _id: Types.ObjectId; latest: IFacilityLedgerEntryDocument }[];

      return new Map(rows.map((row) => [row._id.toString(), row.latest]));
    } catch (error: any) {
      this.log.error({ error, cuid, itemKey }, 'Error fetching last meter readings');
      throw this.throwErrorHandler(error);
    }
  }

  /**
   * Soft-deletes every entry created in one batch (a manager's charge round or a meter-reading
   * round) so it can be replaced. Only manager-entered rows carry a batchId — the cron's
   * fixed-item charges don't, so they can never be deleted (and re-created) this way.
   */
  async softDeleteBatch(cuid: string, propertyId: string, batchId: string): Promise<number> {
    try {
      const result = await this.updateMany(
        { cuid, propertyId: new Types.ObjectId(propertyId), batchId, deletedAt: null },
        { $set: { deletedAt: new Date() } }
      );
      return result.modifiedCount;
    } catch (error: any) {
      this.log.error({ error, cuid, batchId }, 'Error deleting facility ledger batch');
      throw this.throwErrorHandler(error);
    }
  }
}
