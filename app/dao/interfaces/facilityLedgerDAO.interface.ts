import { ListResultWithPagination } from '@interfaces/utils.interface';
import { IFacilityLedgerEntryDocument, IFacilityLedgerEntry } from '@interfaces/facility.interface';

import { IFindOptions, IBaseDAO } from './baseDAO.interface';

export interface IFacilityLedgerDAO extends IBaseDAO<IFacilityLedgerEntryDocument> {
  getCategoryTotals(
    cuid: string,
    match: { accountId?: string; propertyId?: string },
    range: { from?: Date; to?: Date }
  ): Promise<IFacilityCategoryTotal[]>;
  listForAccount(
    cuid: string,
    accountId: string,
    opts?: IFindOptions
  ): ListResultWithPagination<IFacilityLedgerEntryDocument[]>;
  getLastMeterReadings(
    cuid: string,
    accountIds: string[],
    itemKey: string
  ): Promise<Map<string, IFacilityLedgerEntryDocument>>;
  getAverageMeterUsage(
    cuid: string,
    accountId: string,
    itemKey: string,
    lastN?: number
  ): Promise<number>;
  listChargeBatches(
    cuid: string,
    propertyId: string,
    limit?: number
  ): Promise<IFacilityChargeBatch[]>;
  insertEntriesOnce(
    entries: Partial<IFacilityLedgerEntry>[]
  ): Promise<IFacilityLedgerEntryDocument[]>;
  getBalancesForAccounts(cuid: string, accountIds: string[]): Promise<Map<string, number>>;
  getNonZeroBalances(cuid: string): Promise<{ accountId: string; balance: number }[]>;
  softDeleteBatch(cuid: string, propertyId: string, batchId: string): Promise<number>;
  getBalance(cuid: string, accountId: string): Promise<number>;
}

/** One staff-entered charge round (typed amounts or a meter round), newest first. */
export interface IFacilityChargeBatch {
  charges: { accountId: string; amountInCents: number }[];
  sourceExpenseId: string | null;
  isMeterRound: boolean;
  totalInCents: number;
  description: string;
  createdAt: Date;
  batchId: string;
  itemKey: string;
}

export interface IFacilityCategoryTotal {
  category: string | null;
  amountInCents: number;
  type: string;
}
