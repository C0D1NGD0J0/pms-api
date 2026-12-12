import { ListResultWithPagination } from '@interfaces/utils.interface';
import { IFacilityLedgerEntryDocument, IFacilityLedgerEntry } from '@interfaces/facility.interface';

import { IFindOptions, IBaseDAO } from './baseDAO.interface';

export interface IFacilityLedgerDAO extends IBaseDAO<IFacilityLedgerEntryDocument> {
  getCategoryTotals(
    cuid: string,
    match: { leaseId?: string; propertyId?: string },
    range: { from?: Date; to?: Date }
  ): Promise<IFacilityCategoryTotal[]>;
  getLastMeterReadings(
    cuid: string,
    leaseIds: string[],
    itemKey: string
  ): Promise<Map<string, IFacilityLedgerEntryDocument>>;
  listForLease(
    cuid: string,
    leaseId: string,
    opts?: IFindOptions
  ): ListResultWithPagination<IFacilityLedgerEntryDocument[]>;
  getAverageMeterUsage(
    cuid: string,
    leaseId: string,
    itemKey: string,
    lastN?: number
  ): Promise<number>;
  insertEntriesOnce(
    entries: Partial<IFacilityLedgerEntry>[]
  ): Promise<IFacilityLedgerEntryDocument[]>;
  getBalancesForLeases(cuid: string, leaseIds: string[]): Promise<Map<string, number>>;
  softDeleteBatch(cuid: string, propertyId: string, batchId: string): Promise<number>;
  getBalance(cuid: string, leaseId: string): Promise<number>;
}

export interface IFacilityCategoryTotal {
  category: string | null;
  amountInCents: number;
  type: string;
}
