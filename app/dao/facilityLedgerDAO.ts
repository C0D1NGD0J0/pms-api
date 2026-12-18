import Logger from 'bunyan';
import { Model, Types } from 'mongoose';
import { createLogger } from '@utils/index';
import { ListResultWithPagination } from '@interfaces/utils.interface';
import { IFacilityLedgerEntryDocument, IFacilityLedgerEntry } from '@interfaces/facility.interface';

import { BaseDAO } from './baseDAO';
import { IFindOptions } from './interfaces/baseDAO.interface';
import {
  IFacilityCategoryTotal,
  IFacilityChargeBatch,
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
   * Inserts the entries in one write and skips any that already exist (unique index hit), so a
   * retried webhook or a re-run cron can never credit or charge twice.
   */
  async insertEntriesOnce(
    entries: Partial<IFacilityLedgerEntry>[]
  ): Promise<IFacilityLedgerEntryDocument[]> {
    if (entries.length === 0) return [];
    try {
      return (await this.ledgerModel.insertMany(entries, {
        ordered: false,
      })) as unknown as IFacilityLedgerEntryDocument[];
    } catch (error: any) {
      const writeErrors: { code?: number; err?: { code?: number } }[] = error?.writeErrors ?? [];
      const onlyDuplicates =
        writeErrors.length > 0 &&
        writeErrors.every((writeError) => (writeError.code ?? writeError.err?.code) === 11000);
      if (!onlyDuplicates) {
        this.log.error({ error }, 'Error inserting facility ledger entries');
        throw this.throwErrorHandler(error);
      }
      this.log.info(
        { skipped: writeErrors.length, accountIds: [...new Set(entries.map((e) => e.accountId))] },
        'Facility ledger entries already exist — skipped'
      );
      return (error.insertedDocs ?? []) as IFacilityLedgerEntryDocument[];
    }
  }

  /** Balance = sum of every live entry for the wallet (positive = credit, negative = owing). */
  async getBalance(cuid: string, accountId: string): Promise<number> {
    const balances = await this.getBalancesForAccounts(cuid, [accountId]);
    return balances.get(accountId) ?? 0;
  }

  async getBalancesForAccounts(cuid: string, accountIds: string[]): Promise<Map<string, number>> {
    try {
      if (accountIds.length === 0) return new Map();

      const rows = (await this.aggregate([
        { $match: { cuid, accountId: { $in: accountIds }, deletedAt: null } },
        { $group: { _id: '$accountId', balance: { $sum: '$amountInCents' } } },
      ])) as unknown as { _id: string; balance: number }[];

      return new Map(rows.map((row) => [row._id, row.balance]));
    } catch (error: any) {
      this.log.error({ error, cuid }, 'Error calculating facility balances');
      throw this.throwErrorHandler(error);
    }
  }

  /** Wallets in the client whose balance isn't zero (credit or owing), with that balance. */
  async getNonZeroBalances(cuid: string): Promise<{ accountId: string; balance: number }[]> {
    try {
      const rows = (await this.aggregate([
        { $match: { cuid, deletedAt: null } },
        { $group: { _id: '$accountId', balance: { $sum: '$amountInCents' } } },
        { $match: { balance: { $ne: 0 } } },
      ])) as unknown as { _id: string; balance: number }[];
      return rows.map((row) => ({ accountId: row._id, balance: row.balance }));
    } catch (error: any) {
      this.log.error({ error, cuid }, 'Error listing facility wallets with a balance');
      throw this.throwErrorHandler(error);
    }
  }

  async listForAccount(
    cuid: string,
    accountId: string,
    opts?: IFindOptions
  ): ListResultWithPagination<IFacilityLedgerEntryDocument[]> {
    try {
      return await this.list(
        { cuid, accountId, deletedAt: null },
        { ...opts, sort: { createdAt: -1 } },
        true
      );
    } catch (error: any) {
      this.log.error({ error, cuid, accountId }, 'Error listing facility ledger entries');
      throw this.throwErrorHandler(error);
    }
  }

  /** Money in and out grouped by entry type + category, for the wallet/property summaries. */
  async getCategoryTotals(
    cuid: string,
    match: { accountId?: string; propertyId?: string },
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
            ...(match.accountId && { accountId: match.accountId }),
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
    accountId: string,
    itemKey: string,
    lastN = 6
  ): Promise<number> {
    try {
      const rows = (await this.aggregate([
        {
          $match: {
            cuid,
            accountId,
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
      this.log.error({ error, cuid, accountId, itemKey }, 'Error averaging meter usage');
      throw this.throwErrorHandler(error);
    }
  }

  /** Latest meter reading per wallet for one metered item, in a single query. */
  async getLastMeterReadings(
    cuid: string,
    accountIds: string[],
    itemKey: string
  ): Promise<Map<string, IFacilityLedgerEntryDocument>> {
    try {
      if (accountIds.length === 0) return new Map();

      const rows = (await this.aggregate([
        {
          $match: {
            cuid,
            accountId: { $in: accountIds },
            itemKey,
            'meterReading.currentReading': { $exists: true },
            deletedAt: null,
          },
        },
        { $sort: { createdAt: -1 } },
        { $group: { _id: '$accountId', latest: { $first: '$$ROOT' } } },
      ])) as unknown as { _id: string; latest: IFacilityLedgerEntryDocument }[];

      return new Map(rows.map((row) => [row._id, row.latest]));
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
  /**
   * Recent charge rounds staff entered on a property, so they can be edited or removed.
   * Automatic fixed charges have no batchId and are left out.
   */
  async listChargeBatches(
    cuid: string,
    propertyId: string,
    limit = 20
  ): Promise<IFacilityChargeBatch[]> {
    try {
      const rows = (await this.aggregate([
        {
          $match: {
            cuid,
            propertyId: new Types.ObjectId(propertyId),
            type: 'charge',
            batchId: { $type: 'string' },
            deletedAt: null,
          },
        },
        {
          $group: {
            _id: '$batchId',
            itemKey: { $first: '$itemKey' },
            description: { $first: '$description' },
            createdAt: { $max: '$createdAt' },
            sourceExpenseId: { $first: '$sourceExpenseId' },
            isMeterRound: { $max: { $cond: [{ $ifNull: ['$meterReading', false] }, true, false] } },
            // Charges are stored negative; rounds show the money charged as positive figures
            totalInCents: { $sum: { $multiply: ['$amountInCents', -1] } },
            charges: {
              $push: {
                accountId: '$accountId',
                amountInCents: { $multiply: ['$amountInCents', -1] },
              },
            },
          },
        },
        { $sort: { createdAt: -1 } },
        { $limit: limit },
      ])) as unknown as ({
        _id: string;
        sourceExpenseId?: Types.ObjectId | null;
      } & Omit<IFacilityChargeBatch, 'batchId' | 'sourceExpenseId'>)[];

      return rows.map(({ _id, sourceExpenseId, ...row }) => ({
        ...row,
        batchId: _id,
        sourceExpenseId: sourceExpenseId ? sourceExpenseId.toString() : null,
      }));
    } catch (error: any) {
      this.log.error({ error, cuid, propertyId }, 'Error listing facility charge rounds');
      throw this.throwErrorHandler(error);
    }
  }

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
