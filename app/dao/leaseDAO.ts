import dayjs from 'dayjs';
import Logger from 'bunyan';
import { Types } from 'mongoose';
import { type QueryFilter, ClientSession, Model } from 'mongoose';
import { calcPercentage, roundToDecimal } from '@utils/math.utils';
import { paginateResult, createLogger, escapeRegExp } from '@utils/index';
import { DEFAULT_LATE_FEE_GRACE_DAYS, FinancialCalculator } from '@utils/financial';
import {
  ListResultWithPagination,
  IPaginationQuery,
  UploadResult,
} from '@interfaces/utils.interface';
import {
  ILeaseFilterOptions,
  ILeaseDocument,
  ILeaseFormData,
  ILeaseListItem,
  IRentRollItem,
  ILeaseStats,
  LeaseStatus,
} from '@interfaces/lease.interface';

import { BaseDAO } from './baseDAO';
import { ILeaseDAO } from './interfaces/leaseDAO.interface';
import { IFindOptions } from './interfaces/baseDAO.interface';

const SINGLE_ACTIVE_LEASE_DOCUMENT_TYPES = ['lease_agreement', 'signed_lease'];

export class LeaseDAO extends BaseDAO<ILeaseDocument> implements ILeaseDAO {
  private readonly log: Logger;

  constructor({ leaseModel }: { leaseModel: Model<ILeaseDocument> }) {
    super(leaseModel);
    this.log = createLogger('LeaseDAO');
  }

  async createLease(
    cuid: string,
    data: Omit<ILeaseFormData, 'tenantInfo'>,
    session?: ClientSession
  ): Promise<ILeaseDocument> {
    try {
      const leaseData: any = {
        ...data,
        cuid,
      };

      const lease = await this.insert(leaseData, session);
      return lease;
    } catch (error: any) {
      this.log.error('Error creating lease:', error);
      throw error;
    }
  }

  async getLeaseById(
    cuid: string,
    leaseId: string,
    opts?: IFindOptions
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Getting lease ${leaseId} for client ${cuid}`);

      const query: QueryFilter<ILeaseDocument> = {
        _id: leaseId,
        cuid,
        deletedAt: null,
      };

      return await this.findFirst(query, opts);
    } catch (error: any) {
      this.log.error('Error getting lease by ID:', error);
      throw error;
    }
  }

  async getFilteredLeases(
    cuid: string,
    filters: ILeaseFilterOptions,
    pagination: IPaginationQuery
  ): ListResultWithPagination<ILeaseListItem[]> {
    try {
      this.log.info(`Getting filtered leases for client ${cuid}`, { filters, pagination });

      const query: QueryFilter<ILeaseDocument> = { cuid, deletedAt: null };

      if (filters.approvalStatus) {
        query.approvalStatus = Array.isArray(filters.approvalStatus)
          ? { $in: filters.approvalStatus }
          : filters.approvalStatus;
      }

      if (filters.status) {
        query.status = Array.isArray(filters.status) ? { $in: filters.status } : filters.status;
      }

      if (filters.propertyId) {
        query['property.id'] = filters.propertyId;
      }

      if (filters.unitId) {
        query['property.unitId'] = filters.unitId;
      }

      if (filters.tenantId) {
        query.tenantId = filters.tenantId;
      }

      if (filters.type) {
        query.type = Array.isArray(filters.type) ? { $in: filters.type } : filters.type;
      }

      if (filters.signingMethod) {
        query.signingMethod = filters.signingMethod;
      }

      if (filters.startDateFrom || filters.startDateTo) {
        query['duration.startDate'] = {};
        if (filters.startDateFrom) {
          query['duration.startDate'].$gte = filters.startDateFrom;
        }
        if (filters.startDateTo) {
          query['duration.startDate'].$lte = filters.startDateTo;
        }
      }

      if (filters.endDateFrom || filters.endDateTo) {
        query['duration.endDate'] = {};
        if (filters.endDateFrom) {
          query['duration.endDate'].$gte = filters.endDateFrom;
        }
        if (filters.endDateTo) {
          query['duration.endDate'].$lte = filters.endDateTo;
        }
      }

      if (filters.minRent || filters.maxRent) {
        query['fees.rentAmount'] = {};
        if (filters.minRent) {
          query['fees.rentAmount'].$gte = filters.minRent;
        }
        if (filters.maxRent) {
          query['fees.rentAmount'].$lte = filters.maxRent;
        }
      }

      if (filters.createdAfter || filters.createdBefore) {
        query.createdAt = {};
        if (filters.createdAfter) {
          query.createdAt.$gte = filters.createdAfter;
        }
        if (filters.createdBefore) {
          query.createdAt.$lte = filters.createdBefore;
        }
      }

      if (filters.isExpiringSoon) {
        const today = new Date();
        const sixtyDaysFromNow = new Date();
        sixtyDaysFromNow.setDate(today.getDate() + 60);

        query['duration.endDate'] = {
          $gte: today,
          $lte: sixtyDaysFromNow,
        };
        query.status = LeaseStatus.ACTIVE;
      }

      if (filters.search) {
        query.$or = [
          { leaseNumber: { $regex: escapeRegExp(filters.search), $options: 'i' } },
          { 'property.address': { $regex: escapeRegExp(filters.search), $options: 'i' } },
        ];
      }

      const page = Math.max(1, pagination.page || 1);
      const limit = Math.max(1, Math.min(pagination.limit || 10, 100));
      const skip = (page - 1) * limit;

      let sortOption: Record<string, 1 | -1> = { createdAt: -1 };

      if (pagination.sortBy && pagination.sort) {
        const sortDirection = pagination.sort === 'asc' ? 1 : -1;
        sortOption = { [pagination.sortBy]: sortDirection };
      }

      const [result, totalCount] = await Promise.all([
        this.list(query, {
          sort: sortOption,
          skip,
          limit,
          projection:
            'luid leaseNumber status duration.startDate duration.endDate duration.terminationDate fees.rentAmount fees.securityDeposit fees.currency fees.lateFeeDays fees.rentDueDay fees.acceptedPaymentMethod fees.processingFeePayer property.unitId property.managedBy tenantId signingMethod eSignature.status includeManagementFee petPolicy.allowed petPolicy.monthlyFee',
          populate: [
            {
              path: 'tenantId',
              select: 'uid email',
              populate: {
                path: 'profile',
                select: 'personalInfo.firstName personalInfo.lastName',
              },
            },
            { path: 'property.id', select: 'pid name address.fullAddress fees.managementFees' },
            { path: 'property.managedBy', select: 'uid' },
            { path: 'property.unitId', select: 'unitNumber puid' },
          ],
        }),
        this.countDocuments(query),
      ]);

      const transformedList = result.items.map((lease: any) => {
        const leaseObj = lease.toObject ? lease.toObject() : lease;

        const tenant = leaseObj.tenantId;
        const profile = tenant?.profile;
        const tenantName =
          profile?.personalInfo?.firstName && profile?.personalInfo?.lastName
            ? `${profile.personalInfo.firstName} ${profile.personalInfo.lastName}`
            : tenant?.email || 'N/A';

        const propertyAddress = leaseObj.property?.id?.address?.fullAddress || 'N/A';
        const propertyName = leaseObj.property?.id?.name || 'Unknown Property';
        const unitNumber = leaseObj.property?.unitId?.unitNumber || null;
        const unitPuid = leaseObj.property?.unitId?.puid || null;

        const { totalMonthlyRent } = FinancialCalculator.leaseMonthlyFees(leaseObj);

        return {
          luid: leaseObj.luid,
          leaseNumber: leaseObj.leaseNumber,
          propertyAddress,
          unitNumber,
          unitPuid,
          rentAmount: totalMonthlyRent,
          currency: leaseObj.fees?.currency ?? 'USD',
          // Move-out inspections offer to refund it on approval
          securityDeposit: leaseObj.fees?.securityDeposit ?? 0,
          lateFeesGracePeriod: leaseObj.fees?.lateFeeDays || DEFAULT_LATE_FEE_GRACE_DAYS,
          rentDueDay: leaseObj.fees?.rentDueDay ?? 1,
          acceptedPaymentMethod: leaseObj.fees?.acceptedPaymentMethod ?? null,
          processingFeePayer: leaseObj.fees?.processingFeePayer ?? 'landlord',
          startDate: leaseObj.duration?.startDate,
          endDate: leaseObj.duration?.endDate,
          terminationDate: leaseObj.duration?.terminationDate ?? null,
          status: leaseObj.status,
          sentForSignature:
            leaseObj.signingMethod === 'electronic' && leaseObj.eSignature?.status === 'sent',
          tenantActivated: leaseObj.status === 'active',
          tenant: {
            id: tenant?._id?.toString() || '',
            uid: tenant?.uid,
            email: tenant?.email,
            fullName: tenantName,
          },
          daysUntilExpiry: leaseObj.daysUntilExpiry ?? null,
          isExpiringSoon: leaseObj.isExpiringSoon ?? false,
          isInGracePeriod: leaseObj.isInGracePeriod ?? false,
          petsAllowed: leaseObj.petPolicy?.allowed ?? false,
          property: {
            pid: leaseObj.property?.id?.pid,
            name: propertyName,
            address: propertyAddress,
            managedByUid: leaseObj.property?.managedBy?.uid || null,
          },
        };
      });

      const paginationInfo = paginateResult(totalCount, skip, limit);

      return {
        items: transformedList,
        pagination: paginationInfo,
      };
    } catch (error: any) {
      this.log.error('Error getting filtered leases:', error);
      throw error;
    }
  }

  async updateLease(
    cuid: string,
    leaseId: string,
    data: Partial<ILeaseDocument>
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Updating lease ${leaseId} for client ${cuid}`);

      const lease = await this.update(
        { _id: leaseId, cuid, deletedAt: null },
        { $set: data },
        { returnDocument: 'after' as const, runValidators: true }
      );

      return lease;
    } catch (error: any) {
      this.log.error('Error updating lease:', error);
      throw error;
    }
  }

  async deleteLease(cuid: string, leaseId: string): Promise<boolean> {
    try {
      this.log.info(`Soft deleting lease ${leaseId} for client ${cuid}`);

      const lease = await this.update(
        { _id: leaseId, cuid, deletedAt: null },
        { $set: { deletedAt: new Date() } }
      );

      return lease !== null;
    } catch (error: any) {
      this.log.error('Error deleting lease:', error);
      throw error;
    }
  }

  async checkOverlappingLeases(
    cuid: string,
    propertyId: string,
    unitId: string | undefined,
    startDate: Date,
    endDate: Date,
    excludeLeaseId?: string
  ): Promise<ILeaseDocument[]> {
    try {
      this.log.info(
        `Checking overlapping leases for property ${propertyId}${unitId ? `, unit ${unitId}` : ' (property-level)'}`
      );

      const overlaps: ILeaseDocument[] = [];

      if (unitId) {
        const query: QueryFilter<ILeaseDocument> = {
          cuid,
          'property.unitId': unitId,
          deletedAt: null,
          status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE, LeaseStatus.DRAFT] },
          'duration.startDate': { $lte: endDate },
          'duration.endDate': { $gte: startDate },
        };

        if (excludeLeaseId) {
          query._id = { $ne: excludeLeaseId };
        }

        const unitOverlaps = await this.list(query, {}, true);
        overlaps.push(...unitOverlaps.items);

        // Check 1b: Property-level lease exists (blocks all units)
        const propertyLevelLease = await this.findPropertyLevelLease(
          cuid,
          propertyId,
          startDate,
          endDate,
          excludeLeaseId
        );

        if (propertyLevelLease) {
          overlaps.push(propertyLevelLease);
        }
      }
      // Case 2: Creating PROPERTY-level lease (entire property)
      else {
        // Check 2a: Other property-level leases
        const propertyQuery: QueryFilter<ILeaseDocument> = {
          cuid,
          'property.id': propertyId,
          'property.unitId': { $exists: false },
          deletedAt: null,
          status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE, LeaseStatus.DRAFT] },
          'duration.startDate': { $lte: endDate },
          'duration.endDate': { $gte: startDate },
        };

        if (excludeLeaseId) {
          propertyQuery._id = { $ne: excludeLeaseId };
        }

        const propertyOverlaps = await this.list(propertyQuery, {}, true);
        overlaps.push(...propertyOverlaps.items);

        // Check 2b: ANY unit-level leases exist (blocks property-level lease)
        const unitLeases = await this.findActiveUnitLeases(
          cuid,
          propertyId,
          startDate,
          endDate,
          excludeLeaseId
        );

        overlaps.push(...unitLeases);
      }

      return overlaps;
    } catch (error: any) {
      this.log.error('Error checking overlapping leases:', error);
      throw error;
    }
  }

  /**
   * Find property-level lease (lease without unitId - entire property)
   */
  async findPropertyLevelLease(
    cuid: string,
    propertyId: string,
    startDate: Date,
    endDate: Date,
    excludeLeaseId?: string
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(
        `Checking for property-level lease on property ${propertyId} from ${startDate} to ${endDate}`
      );

      const query: QueryFilter<ILeaseDocument> = {
        cuid,
        'property.id': propertyId,
        $or: [{ 'property.unitId': { $exists: false } }, { 'property.unitId': null }],
        status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE, LeaseStatus.DRAFT] },
        'duration.startDate': { $lte: endDate },
        'duration.endDate': { $gte: startDate },
        deletedAt: null,
      };

      if (excludeLeaseId) {
        query._id = { $ne: excludeLeaseId };
      }

      return await this.findFirst(query);
    } catch (error: any) {
      this.log.error('Error finding property-level lease:', error);
      throw error;
    }
  }

  /**
   * Find all active unit-level leases on a property
   */
  async findActiveUnitLeases(
    cuid: string,
    propertyId: string,
    startDate: Date,
    endDate: Date,
    excludeLeaseId?: string
  ): Promise<ILeaseDocument[]> {
    try {
      this.log.info(
        `Checking for active unit-level leases on property ${propertyId} from ${startDate} to ${endDate}`
      );

      const query: QueryFilter<ILeaseDocument> = {
        cuid,
        'property.id': propertyId,
        'property.unitId': { $exists: true, $ne: null },
        status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE, LeaseStatus.DRAFT] },
        'duration.startDate': { $lte: endDate },
        'duration.endDate': { $gte: startDate },
        deletedAt: null,
      };

      if (excludeLeaseId) {
        query._id = { $ne: excludeLeaseId };
      }

      const result = await this.list(query, {}, true);
      return result.items;
    } catch (error: any) {
      this.log.error('Error finding active unit leases:', error);
      throw error;
    }
  }

  async getActiveLeaseByTenant(cuid: string, tenantId: string): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Getting active lease for tenant ${tenantId}`);

      return await this.findFirst(
        {
          cuid,
          tenantId,
          status: LeaseStatus.ACTIVE,
          deletedAt: null,
        },
        {
          populate: { path: 'property.id', select: 'name address' },
        }
      );
    } catch (error: any) {
      this.log.error('Error getting active lease by tenant:', error);
      throw error;
    }
  }

  async getActiveLeaseByUnit(cuid: string, unitId: string): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Getting active lease for unit ${unitId}`);

      return await this.findFirst(
        {
          cuid,
          'property.unitId': unitId,
          status: LeaseStatus.ACTIVE,
          deletedAt: null,
        },
        {
          populate: {
            path: 'tenantId',
            select: 'email uid',
            populate: { path: 'profile', select: 'personalInfo.firstName personalInfo.lastName' },
          },
        }
      );
    } catch (error: any) {
      this.log.error('Error getting active lease by unit:', error);
      throw error;
    }
  }

  async getExpiringLeases(
    cuid: string,
    daysAhead: number,
    propertyId?: string
  ): Promise<ILeaseDocument[]> {
    try {
      this.log.info(`Getting leases expiring within ${daysAhead} days for client ${cuid}`);

      const today = new Date();
      const futureDate = new Date();
      futureDate.setDate(today.getDate() + daysAhead);

      const query: Record<string, any> = {
        cuid,
        status: LeaseStatus.ACTIVE,
        deletedAt: null,
        'duration.endDate': {
          $gte: today,
          $lte: futureDate,
        },
      };
      if (propertyId) query['property.id'] = propertyId;

      const result = await this.list(query, {
        populate: [
          {
            path: 'tenantId',
            select: 'email uid',
            populate: { path: 'profile', select: 'personalInfo.firstName personalInfo.lastName' },
          },
          { path: 'property.id', select: 'name address' },
        ],
        sort: { 'duration.endDate': 1 },
      });

      return result.items;
    } catch (error: any) {
      this.log.error('Error getting expiring leases:', error);
      throw error;
    }
  }

  async updateLeaseStatus(cuid: string, leaseId: string, status: LeaseStatus): Promise<boolean> {
    try {
      this.log.info(`Updating status for lease ${leaseId} to ${status}`);

      const lease = await this.update(
        { _id: leaseId, cuid, deletedAt: null },
        { $set: { status } }
      );

      return lease !== null;
    } catch (error: any) {
      this.log.error('Error updating lease status:', error);
      throw error;
    }
  }

  async terminateLease(
    cuid: string,
    leaseId: string,
    terminationData: {
      terminationDate: Date;
      terminationReason: string;
      moveOutDate?: Date;
      notes?: string;
    },
    terminatedBy: {
      userId: string;
      name: string;
    }
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Terminating lease ${leaseId} for client ${cuid}`);

      const updateData: any = {
        $set: {
          status: LeaseStatus.TERMINATED,
          'duration.terminationDate': terminationData.terminationDate,
          terminationReason: terminationData.terminationReason,
        },
        $push: {
          lastModifiedBy: {
            userId: new Types.ObjectId(terminatedBy.userId),
            name: terminatedBy.name,
            date: new Date(),
            action: 'terminated',
          },
        },
      };

      if (terminationData.moveOutDate) {
        updateData.$set['duration.moveOutDate'] = terminationData.moveOutDate;
      }

      if (terminationData.notes) {
        updateData.$set.internalNotes = terminationData.notes;
      }

      return await this.update({ _id: leaseId, cuid, deletedAt: null }, updateData, {
        returnDocument: 'after' as const,
      });
    } catch (error: any) {
      this.log.error('Error terminating lease:', error);
      throw error;
    }
  }

  async getLeaseStats(cuid: string, filters?: QueryFilter<ILeaseDocument>): Promise<ILeaseStats> {
    try {
      this.log.info(`Getting lease stats for client ${cuid}`, { filters });

      const baseQuery: QueryFilter<ILeaseDocument> = { cuid, deletedAt: null, ...filters };

      const today = new Date();
      const thirtyDaysFromNow = new Date();
      thirtyDaysFromNow.setDate(today.getDate() + 30);
      const sixtyDaysFromNow = new Date();
      sixtyDaysFromNow.setDate(today.getDate() + 60);
      const ninetyDaysFromNow = new Date();
      ninetyDaysFromNow.setDate(today.getDate() + 90);

      const [
        totalLeases,
        leasesByStatus,
        avgDuration,
        totalRent,
        expiring30,
        expiring60,
        expiring90,
        totalUnits,
        occupiedUnits,
      ] = await Promise.all([
        this.countDocuments(baseQuery),
        this.aggregate([{ $match: baseQuery }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
        this.aggregate([
          { $match: { ...baseQuery, status: LeaseStatus.ACTIVE } },
          {
            $project: {
              durationMs: {
                $subtract: ['$duration.endDate', '$duration.startDate'],
              },
            },
          },
          {
            $group: {
              _id: null,
              avgDurationMs: { $avg: '$durationMs' },
            },
          },
        ]),
        this.aggregate([
          { $match: { ...baseQuery, status: LeaseStatus.ACTIVE } },
          {
            $group: {
              _id: '$fees.currency',
              total: { $sum: '$fees.rentAmount' },
            },
          },
        ]),
        this.countDocuments({
          ...baseQuery,
          status: LeaseStatus.ACTIVE,
          'duration.endDate': { $gte: today, $lte: thirtyDaysFromNow },
        }),
        this.countDocuments({
          ...baseQuery,
          status: LeaseStatus.ACTIVE,
          'duration.endDate': { $gte: today, $lte: sixtyDaysFromNow },
        }),
        this.countDocuments({
          ...baseQuery,
          status: LeaseStatus.ACTIVE,
          'duration.endDate': { $gte: today, $lte: ninetyDaysFromNow },
        }),
        this.countDocuments({ ...baseQuery, 'property.unitId': { $exists: true } }),
        this.countDocuments({
          ...baseQuery,
          status: LeaseStatus.ACTIVE,
          'property.unitId': { $exists: true },
        }),
      ]);

      const statusMap: any = {
        draft: 0,
        pending_signature: 0,
        active: 0,
        expired: 0,
        terminated: 0,
        cancelled: 0,
      };

      leasesByStatus.forEach((item: any) => {
        statusMap[item._id] = item.count;
      });

      const averageLeaseDuration =
        avgDuration.length > 0
          ? (avgDuration[0] as any).avgDurationMs / (1000 * 60 * 60 * 24 * 30)
          : 0;

      const monthlyRentByCurrency = (totalRent as any[]).map((r) => ({
        currency: r._id as string,
        total: r.total as number,
      }));

      const occupancyRate = calcPercentage(occupiedUnits, totalUnits);

      return {
        totalLeases,
        leasesByStatus: statusMap,
        averageLeaseDuration: Math.round(averageLeaseDuration),
        monthlyRentByCurrency,
        expiringIn30Days: expiring30,
        expiringIn60Days: expiring60,
        expiringIn90Days: expiring90,
        occupancyRate: roundToDecimal(occupancyRate, 2),
      };
    } catch (error: any) {
      this.log.error('Error getting lease stats:', error);
      throw error;
    }
  }

  async getRentRollData(cuid: string, propertyId?: string): Promise<IRentRollItem[]> {
    try {
      this.log.info(`Getting rent roll data for client ${cuid}`, { propertyId });

      const matchQuery: QueryFilter<ILeaseDocument> = {
        cuid,
        deletedAt: null,
        status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE] },
      };

      if (propertyId) {
        matchQuery['property.id'] = new Types.ObjectId(propertyId);
      }

      const rentRoll = await this.aggregate([
        { $match: matchQuery },
        {
          $lookup: {
            from: 'users',
            localField: 'tenantId',
            foreignField: '_id',
            as: 'tenant',
          },
        },
        { $unwind: '$tenant' },
        {
          $lookup: {
            from: 'properties',
            localField: 'property.id',
            foreignField: '_id',
            as: 'propertyDetails',
          },
        },
        { $unwind: '$propertyDetails' },
        {
          $lookup: {
            from: 'propertyunits',
            localField: 'property.unitId',
            foreignField: '_id',
            as: 'unitDetails',
          },
        },
        {
          $addFields: {
            unitNumber: {
              $cond: {
                if: { $gt: [{ $size: '$unitDetails' }, 0] },
                then: { $arrayElemAt: ['$unitDetails.unitNumber', 0] },
                else: null,
              },
            },
            daysUntilExpiry: {
              $cond: {
                if: { $ne: ['$duration.endDate', null] },
                then: {
                  $divide: [{ $subtract: ['$duration.endDate', new Date()] }, 1000 * 60 * 60 * 24],
                },
                else: null,
              },
            },
          },
        },
        {
          $project: {
            leaseId: '$_id',
            luid: 1,
            leaseNumber: 1,
            status: 1,
            tenantName: {
              $concat: ['$tenant.firstName', ' ', '$tenant.lastName'],
            },
            tenantEmail: '$tenant.email',
            propertyName: '$propertyDetails.name',
            propertyAddress: '$property.address',
            unitNumber: 1,
            rentAmount: '$fees.rentAmount',
            securityDeposit: '$fees.securityDeposit',
            currency: '$fees.currency',
            startDate: '$duration.startDate',
            endDate: '$duration.endDate',
            daysUntilExpiry: { $ceil: '$daysUntilExpiry' },
          },
        },
        { $sort: { 'propertyDetails.name': 1, unitNumber: 1 } },
      ]);

      return rentRoll as unknown as IRentRollItem[];
    } catch (error: any) {
      this.log.error('Error getting rent roll data:', error);
      throw error;
    }
  }

  /**
   * Update lease with uploaded document information
   */
  /** Turns upload results into lease.leaseDocuments entries. */
  buildLeaseDocumentEntries(uploadResults: UploadResult[], userId: string) {
    return uploadResults.map((upload) => {
      // Derive mimeType from filename extension
      const ext = upload.filename.split('.').pop()?.toLowerCase();
      let mimeType = 'application/pdf'; // default
      if (ext === 'jpg' || ext === 'jpeg') mimeType = 'image/jpeg';
      else if (ext === 'png') mimeType = 'image/png';

      return {
        documentType: upload.documentType || 'lease_agreement',
        status: 'active' as const,
        filename: upload.filename,
        url: upload.url,
        key: upload.key,
        mimeType,
        size: upload.size,
        uploadedBy: new Types.ObjectId(upload.actorId || userId),
        uploadedAt: new Date(),
      };
    });
  }

  async updateLeaseDocuments(
    leaseId: string,
    uploadResults: UploadResult[],
    userId: string,
    cuid?: string
  ): Promise<ILeaseDocument | null> {
    try {
      if (!leaseId || !uploadResults.length) {
        throw new Error('Lease ID and upload results are required');
      }

      const baseQuery: Record<string, any> = { _id: new Types.ObjectId(leaseId), deletedAt: null };
      if (cuid) baseQuery.cuid = cuid;
      const lease = await this.findFirst(baseQuery);
      if (!lease) {
        throw new Error('Lease not found');
      }

      // Deduplicate: skip documents whose S3 key already exists in the lease
      const existingKeys = new Set(
        (lease.leaseDocuments || []).map((doc: any) => doc.key).filter(Boolean)
      );

      // Process lease document uploads
      const newUploads = uploadResults.filter((upload) => {
        if (existingKeys.has(upload.key)) {
          this.log.warn('Skipping duplicate document (key already exists)', {
            leaseId,
            key: upload.key,
          });
          return false;
        }
        return true;
      });
      const processedDocuments = this.buildLeaseDocumentEntries(newUploads, userId);

      if (processedDocuments.length === 0) {
        this.log.info('All documents already exist, skipping update', { leaseId });
        return lease;
      }

      // A lease holds one active agreement and one active signed copy: a new one of either
      // type retires only the previous document of that same type
      const replacedTypes = [
        ...new Set(
          processedDocuments
            .map((doc) => doc.documentType)
            .filter((type) => SINGLE_ACTIVE_LEASE_DOCUMENT_TYPES.includes(type))
        ),
      ];
      const hasLeaseAgreement = replacedTypes.includes('lease_agreement');

      if (replacedTypes.length) {
        this.log.info('Marking existing active lease documents as inactive', {
          leaseId,
          replacedTypes,
        });

        await this.update(
          baseQuery,
          {
            $set: {
              'leaseDocuments.$[elem].status': 'inactive',
            },
          },
          {
            arrayFilters: [
              {
                'elem.documentType': { $in: replacedTypes },
                'elem.status': 'active',
              },
            ],
          }
        );
      }

      // Push the new documents and append (not overwrite) a modification
      // entry — the schema requires name + action on every entry.
      const updateOperation: any = {
        $push: {
          leaseDocuments: { $each: processedDocuments },
          lastModifiedBy: {
            userId: new Types.ObjectId(userId),
            name: 'Document upload',
            date: new Date(),
            action: 'updated',
          },
        },
      };

      this.log.info('Updating lease documents', {
        leaseId,
        documentCount: processedDocuments.length,
        hasLeaseAgreement,
      });

      return await this.update(baseQuery, updateOperation);
    } catch (error: any) {
      this.log.error('Error updating lease documents:', error);
      throw error;
    }
  }

  /**
   * Update lease document status (active, failed, deleted)
   */
  async updateLeaseDocumentStatus(
    leaseId: string,
    status: 'active' | 'failed' | 'deleted',
    errorMessage?: string,
    cuid?: string
  ): Promise<ILeaseDocument | null> {
    try {
      const updateData: any = {
        'leaseDocuments.$[].status': status,
      };

      if (errorMessage) {
        updateData['leaseDocuments.$[].error'] = errorMessage;
      }

      this.log.info('Updating lease document status', {
        leaseId,
        status,
        hasError: !!errorMessage,
      });

      // Internal only: callers pass the _id of a lease they already loaded (or the PDF/upload
      // job's resourceId, which is the lease _id)
      const query: Record<string, any> = { _id: new Types.ObjectId(leaseId), deletedAt: null };
      if (cuid) query.cuid = cuid;

      return await this.update(query, { $set: updateData });
    } catch (error: any) {
      this.log.error('Error updating lease document status:', error);
      throw error;
    }
  }

  /**
   * Get tenant information for a lease (handles both invitation and user)
   */
  /**
   * Internal-only helper: lease must already be fetched with cuid scoping before calling this.
   * `lease.tenantId` is the User or Invitation _id (ObjectId). This method does NOT re-verify
   * tenant ownership — it relies on the caller having already scoped the lease query by cuid.
   */
  async getTenantInfo(lease: ILeaseDocument): Promise<{
    type: 'invitation' | 'user';
    email: string;
    name: string;
    isActive: boolean;
    data: any;
  }> {
    try {
      if (lease.useInvitationIdAsTenantId) {
        const InvitationModel = (await import('@models/invitation/invitation.model')).default;
        const invitation = await InvitationModel.findById(lease.tenantId);

        return {
          type: 'invitation',
          email: invitation?.inviteeEmail || '',
          name: invitation?.inviteeFullName || '',
          isActive: false,
          data: invitation,
        };
      } else {
        const UserModel = (await import('@models/user/user.model')).default;
        const user = await UserModel.findById(lease.tenantId).populate('profile');

        return {
          type: 'user',
          email: user?.email || '',
          name: (user as any)?.profile?.fullname || user?.email || '',
          isActive: user?.isActive || false,
          data: user,
        };
      }
    } catch (error: any) {
      this.log.error('Error getting tenant info:', error);
      throw error;
    }
  }

  /**
   * Get leases pending tenant acceptance (using invitation as temporary tenant)
   */
  async getLeasesPendingTenantAcceptance(cuid: string): Promise<ILeaseDocument[]> {
    try {
      const result = await this.list(
        {
          cuid,
          useInvitationIdAsTenantId: true,
          deletedAt: null,
        },
        {
          sort: { createdAt: -1 },
        }
      );
      return result.items;
    } catch (error: any) {
      this.log.error('Error getting leases pending tenant acceptance:', error);
      throw error;
    }
  }

  async hasNonDraftLeaseForProperty(propertyObjectId: string, cuid: string): Promise<boolean> {
    try {
      const count = await this.countDocuments({
        'property.id': new Types.ObjectId(propertyObjectId),
        status: { $nin: [LeaseStatus.DRAFT] },
        deletedAt: null,
        cuid,
      });
      return count > 0;
    } catch (error: any) {
      this.log.error('Error checking lease history for property:', error);
      throw error;
    }
  }

  async submitVacateRequest(
    cuid: string,
    leaseId: string,
    data: {
      requestedMoveOutDate: Date;
      reason: string;
    }
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Submitting vacate request for lease ${leaseId}`);

      return await this.update(
        {
          _id: leaseId,
          cuid,
          status: LeaseStatus.ACTIVE,
          deletedAt: null,
          $or: [
            { 'vacateRequest.status': { $exists: false } },
            { 'vacateRequest.status': null },
            { 'vacateRequest.status': 'rejected' },
          ],
        },
        {
          $set: {
            'vacateRequest.status': 'pending',
            'vacateRequest.requestedMoveOutDate': data.requestedMoveOutDate,
            'vacateRequest.reason': data.reason,
            'vacateRequest.submittedAt': new Date(),
          },
          $unset: {
            'vacateRequest.decision': '',
          },
        },
        { returnDocument: 'after' as const }
      );
    } catch (error: any) {
      this.log.error('Error submitting vacate request:', error);
      throw error;
    }
  }

  async decideVacateRequest(
    cuid: string,
    leaseId: string,
    decision: {
      approved: boolean;
      decidedBy: string;
      adjustedMoveOutDate?: Date;
      rejectionReason?: string;
    }
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(
        `${decision.approved ? 'Approving' : 'Rejecting'} vacate request for lease ${leaseId}`
      );

      const updateData: Record<string, any> = {
        'vacateRequest.status': decision.approved ? 'approved' : 'rejected',
        'vacateRequest.decision.decidedBy': new Types.ObjectId(decision.decidedBy),
        'vacateRequest.decision.decidedAt': new Date(),
      };

      if (decision.adjustedMoveOutDate) {
        updateData['vacateRequest.decision.adjustedMoveOutDate'] = decision.adjustedMoveOutDate;
      }

      if (decision.rejectionReason) {
        updateData['vacateRequest.decision.rejectionReason'] = decision.rejectionReason;
      }

      return await this.update(
        {
          _id: leaseId,
          cuid,
          'vacateRequest.status': 'pending',
          deletedAt: null,
        },
        { $set: updateData },
        { returnDocument: 'after' as const }
      );
    } catch (error: any) {
      this.log.error('Error deciding vacate request:', error);
      throw error;
    }
  }

  async getPendingVacateRequests(cuid: string): Promise<ILeaseDocument[]> {
    try {
      this.log.info(`Getting pending vacate requests for client ${cuid}`);

      const result = await this.list(
        {
          cuid,
          'vacateRequest.status': 'pending',
          deletedAt: null,
        },
        {
          sort: { 'vacateRequest.submittedAt': -1 },
          populate: [
            {
              path: 'tenantId',
              select: 'uid email',
              populate: {
                path: 'profile',
                select: 'personalInfo.firstName personalInfo.lastName',
              },
            },
            { path: 'property.id', select: 'pid name address.fullAddress' },
            { path: 'property.unitId', select: 'unitNumber puid' },
          ],
        }
      );

      return result.items;
    } catch (error: any) {
      this.log.error('Error getting pending vacate requests:', error);
      throw error;
    }
  }

  async getActiveOffboardings(
    cuid: string,
    page = 1,
    limit = 20
  ): Promise<{ items: ILeaseDocument[]; total: number }> {
    try {
      this.log.info(`Getting active offboardings for client ${cuid}`);

      // Only return recently terminated leases that still have incomplete offboarding.
      // Offboardings older than this window are excluded — if a deposit refund is
      // still pending after this period, it should surface via a separate alert.
      const OFFBOARDING_LOOKBACK_DAYS = 90;
      const lookbackDate = dayjs().subtract(OFFBOARDING_LOOKBACK_DAYS, 'day').toDate();

      const result = await this.list(
        {
          cuid,
          status: LeaseStatus.TERMINATED,
          'duration.terminationDate': { $gte: lookbackDate },
          deletedAt: null,
        },
        {
          page,
          limit,
          sort: { 'duration.terminationDate': -1 },
          populate: [
            {
              path: 'tenantId',
              select: 'uid email',
              populate: {
                path: 'profile',
                select: 'personalInfo.firstName personalInfo.lastName',
              },
            },
            { path: 'property.id', select: 'pid name address.fullAddress' },
            { path: 'property.unitId', select: 'unitNumber puid' },
          ],
        }
      );

      return { items: result.items, total: result.pagination?.total ?? 0 };
    } catch (error: any) {
      this.log.error('Error getting active offboardings:', error);
      throw error;
    }
  }

  async submitRenewalRequest(
    cuid: string,
    leaseId: string,
    data: {
      requestedTermMonths: number;
      message?: string;
    }
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Submitting renewal request for lease ${leaseId}`);

      return await this.update(
        {
          _id: leaseId,
          cuid,
          status: LeaseStatus.ACTIVE,
          deletedAt: null,
          'renewalRequest.status': { $ne: 'pending' },
        },
        {
          $set: {
            'renewalRequest.status': 'pending',
            'renewalRequest.requestedTermMonths': data.requestedTermMonths,
            'renewalRequest.message': data.message || '',
            'renewalRequest.submittedAt': new Date(),
          },
          $unset: {
            'renewalRequest.decision': '',
          },
        },
        { returnDocument: 'after' as const }
      );
    } catch (error: any) {
      this.log.error('Error submitting renewal request:', error);
      throw error;
    }
  }

  async decideRenewalRequest(
    cuid: string,
    leaseId: string,
    decision: {
      approved: boolean;
      decidedBy: string;
      rejectionReason?: string;
    }
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(
        `${decision.approved ? 'Approving' : 'Rejecting'} renewal request for lease ${leaseId}`
      );

      const updateData: Record<string, any> = {
        'renewalRequest.status': decision.approved ? 'approved' : 'rejected',
        'renewalRequest.decision.decidedBy': new Types.ObjectId(decision.decidedBy),
        'renewalRequest.decision.decidedAt': new Date(),
      };

      if (decision.rejectionReason) {
        updateData['renewalRequest.decision.rejectionReason'] = decision.rejectionReason;
      }

      return await this.update(
        {
          _id: leaseId,
          cuid,
          'renewalRequest.status': 'pending',
          deletedAt: null,
        },
        { $set: updateData },
        { returnDocument: 'after' as const }
      );
    } catch (error: any) {
      this.log.error('Error deciding renewal request:', error);
      throw error;
    }
  }

  async revertRenewalRequestDecision(
    cuid: string,
    leaseId: string
  ): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Reverting approved renewal request to pending for lease ${leaseId}`);

      return await this.update(
        {
          _id: leaseId,
          cuid,
          'renewalRequest.status': 'approved',
          deletedAt: null,
        },
        {
          $set: { 'renewalRequest.status': 'pending' },
          $unset: { 'renewalRequest.decision': '' },
        },
        { returnDocument: 'after' as const }
      );
    } catch (error: any) {
      this.log.error('Error reverting renewal request decision:', error);
      throw error;
    }
  }

  async findOpenRenewalForLease(cuid: string, leaseId: string): Promise<ILeaseDocument | null> {
    try {
      return await this.findFirst({
        previousLeaseId: new Types.ObjectId(leaseId),
        cuid,
        deletedAt: null,
        status: {
          $in: [
            LeaseStatus.DRAFT_RENEWAL,
            LeaseStatus.PENDING_SIGNATURE,
            LeaseStatus.READY_FOR_SIGNATURE,
            LeaseStatus.ACTIVE,
          ],
        },
      });
    } catch (error: any) {
      this.log.error('Error finding open renewal for lease:', error);
      throw error;
    }
  }

  async getPendingRenewalRequests(cuid: string): Promise<ILeaseDocument[]> {
    try {
      this.log.info(`Getting pending renewal requests for client ${cuid}`);

      const result = await this.list(
        {
          cuid,
          'renewalRequest.status': 'pending',
          deletedAt: null,
        },
        {
          // Soonest expiry first — those are the requests about to be auto-rejected
          sort: { 'duration.endDate': 1 },
          populate: [
            {
              path: 'tenantId',
              select: 'uid email',
              populate: {
                path: 'profile',
                select: 'personalInfo.firstName personalInfo.lastName',
              },
            },
            { path: 'property.id', select: 'pid name address.fullAddress' },
            { path: 'property.unitId', select: 'unitNumber puid' },
          ],
        }
      );

      return result.items;
    } catch (error: any) {
      this.log.error('Error getting pending renewal requests:', error);
      throw error;
    }
  }

  async setRenewalHold(leaseId: string, holdUntil: Date): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Setting renewal hold on lease ${leaseId} until ${holdUntil}`);

      return await this.update(
        {
          _id: leaseId,
          deletedAt: null,
        },
        {
          $set: {
            'renewalRequest.holdUntil': holdUntil,
          },
        },
        { returnDocument: 'after' as const }
      );
    } catch (error: any) {
      this.log.error('Error setting renewal hold:', error);
      throw error;
    }
  }

  async autoRejectRenewalRequest(leaseId: string): Promise<ILeaseDocument | null> {
    try {
      this.log.info(`Auto-rejecting renewal request for lease ${leaseId}`);

      return await this.update(
        {
          _id: leaseId,
          'renewalRequest.status': 'pending',
          deletedAt: null,
        },
        {
          $set: {
            'renewalRequest.status': 'rejected',
            'renewalRequest.decision.decidedBy': 'system',
            'renewalRequest.decision.decidedAt': new Date(),
            'renewalRequest.decision.rejectionReason': 'Not reviewed before lease expiry deadline',
          },
        },
        { returnDocument: 'after' as const }
      );
    } catch (error: any) {
      this.log.error('Error auto-rejecting renewal request:', error);
      throw error;
    }
  }

  async hasNonDraftLeaseForUnit(unitObjectId: string, cuid: string): Promise<boolean> {
    try {
      const count = await this.countDocuments({
        'property.unitId': new Types.ObjectId(unitObjectId),
        status: { $nin: [LeaseStatus.DRAFT] },
        deletedAt: null,
        cuid,
      });
      return count > 0;
    } catch (error: any) {
      this.log.error('Error checking lease history for unit:', error);
      throw error;
    }
  }
}
