import Logger from 'bunyan';
import { t } from '@shared/languages';
import { UserDAO } from '@dao/userDAO';
import { VendorDAO } from '@dao/vendorDAO';
import { ClientDAO } from '@dao/clientDAO';
import { createLogger } from '@utils/index';
import { ProfileDAO } from '@dao/profileDAO';
import { ClientSession, Types } from 'mongoose';
import { UserCache } from '@caching/user.cache';
import { VendorCache } from '@caching/vendor.cache';
import { CurrentUser } from '@utils/currentUserRole';
import { GeoCoderService } from '@services/external';
import { S3Service } from '@services/fileUpload/awsS3';
import { PermissionService } from '@services/permission';
import { PaymentProcessorDAO } from '@dao/paymentProcessorDAO';
import { IFindOptions } from '@dao/interfaces/baseDAO.interface';
import { isAddressMove } from '@services/property/propertyAddress';
import { MaintenanceRequestDAO } from '@dao/maintenanceRequestDAO';
import { IUserRole, ROLES } from '@shared/constants/roles.constants';
import { IVendorFilterOptions } from '@dao/interfaces/vendorDAO.interface';
import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';
import { PayoutAccountService } from '@services/payments/payoutAccount.service';
import { IVendorDocument, NewVendor, IVendor } from '@interfaces/vendor.interface';
import { PaymentGatewayService } from '@services/paymentGateway/paymentGateway.service';
import { BadRequestError, ForbiddenError, NotFoundError } from '@shared/customErrors/index';
import {
  FilteredUserTableData,
  IUserDetailResponse,
  IVendorDetailInfo,
  IVendorTeamMember,
} from '@interfaces/user.interface';
import {
  ListResultWithPagination,
  ISuccessReturnData,
  PermissionResource,
  PermissionAction,
  IRequestContext,
  IPaginateResult,
} from '@interfaces/utils.interface';
interface IConstructor {
  paymentGatewayService: PaymentGatewayService;
  maintenanceRequestDAO: MaintenanceRequestDAO;
  payoutAccountService: PayoutAccountService;
  paymentProcessorDAO: PaymentProcessorDAO;
  permissionService: PermissionService;
  geoCoderService: GeoCoderService;
  vendorCache: VendorCache;
  profileDAO: ProfileDAO;
  s3Service: S3Service;
  userCache: UserCache;
  vendorDAO: VendorDAO;
  clientDAO: ClientDAO;
  userDAO: UserDAO;
}

export class VendorService {
  private logger: Logger;
  private userDAO: UserDAO;
  private vendorDAO: VendorDAO;
  private clientDAO: ClientDAO;
  private profileDAO: ProfileDAO;
  private vendorCache: VendorCache;
  private userCache: UserCache;
  private permissionService: PermissionService;
  private geoCoderService: GeoCoderService;
  private paymentGatewayService: PaymentGatewayService;
  private payoutAccountService: PayoutAccountService;
  private paymentProcessorDAO: PaymentProcessorDAO;
  private maintenanceRequestDAO: MaintenanceRequestDAO;
  private readonly s3Service: S3Service;

  constructor({
    s3Service,
    vendorDAO,
    userDAO,
    clientDAO,
    profileDAO,
    vendorCache,
    userCache,
    permissionService,
    geoCoderService,
    paymentGatewayService,
    payoutAccountService,
    paymentProcessorDAO,
    maintenanceRequestDAO,
  }: IConstructor) {
    this.s3Service = s3Service;
    this.vendorDAO = vendorDAO;
    this.userDAO = userDAO;
    this.clientDAO = clientDAO;
    this.profileDAO = profileDAO;
    this.vendorCache = vendorCache;
    this.userCache = userCache;
    this.permissionService = permissionService;
    this.geoCoderService = geoCoderService;
    this.paymentGatewayService = paymentGatewayService;
    this.payoutAccountService = payoutAccountService;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.maintenanceRequestDAO = maintenanceRequestDAO;
    this.logger = createLogger('VendorService');
  }

  async createVendor(
    vendorData: NewVendor,
    session?: ClientSession,
    linkedVendorUid?: string
  ): Promise<ISuccessReturnData<IVendorDocument>> {
    try {
      if (!vendorData.companyName) {
        throw new BadRequestError({
          message: t('common.errors.required', { field: 'Company name' }),
        });
      }

      if (!vendorData.connectedClients || vendorData.connectedClients.length === 0) {
        throw new BadRequestError({
          message: t('common.errors.required', { field: 'Connected clients information' }),
        });
      }

      // Validate unique client connections within the provided data
      const cuids = vendorData.connectedClients.map((client) => client.cuid);
      const uniqueCuids = [...new Set(cuids)];
      if (cuids.length !== uniqueCuids.length) {
        throw new BadRequestError({
          message: t('vendor.errors.duplicateClientConnections'),
        });
      }

      // Check for existing vendor with priority order:
      // 1. linkedVendorUid (if provided from CSV)
      // 2. Registration number (exact match)
      // 3. Company name (fallback)
      let existingVendor = null;

      if (linkedVendorUid && linkedVendorUid.trim()) {
        try {
          existingVendor = await this.vendorDAO.getVendorByVuid(linkedVendorUid.trim());
        } catch (error) {
          this.logger.warn(
            `linkedVendorUid ${linkedVendorUid} not found, falling back to other methods`
          );
        }
      }

      if (
        !existingVendor &&
        vendorData.registrationNumber &&
        vendorData.registrationNumber.trim()
      ) {
        existingVendor = await this.vendorDAO.findByRegistrationNumber(
          vendorData.registrationNumber.trim()
        );
      }

      if (!existingVendor && vendorData.companyName && vendorData.companyName.trim()) {
        existingVendor = await this.vendorDAO.findByCompanyName(vendorData.companyName.trim());
      }

      if (existingVendor) {
        // Validate data consistency if linkedVendorUid was used to find the vendor
        if (linkedVendorUid && linkedVendorUid.trim() === existingVendor.vuid) {
          const conflicts = [];

          // Check for company name mismatch
          if (
            vendorData.companyName &&
            vendorData.companyName.trim().toLowerCase() !==
              existingVendor.companyName?.toLowerCase()
          ) {
            conflicts.push(
              `Company name mismatch: expected "${existingVendor.companyName}", got "${vendorData.companyName}"`
            );
          }

          // Check for registration number mismatch (if both are provided)
          if (
            vendorData.registrationNumber &&
            existingVendor.registrationNumber &&
            vendorData.registrationNumber.trim() !== existingVendor.registrationNumber.trim()
          ) {
            conflicts.push(
              `Registration number mismatch: expected "${existingVendor.registrationNumber}", got "${vendorData.registrationNumber}"`
            );
          }

          if (conflicts.length > 0) {
            this.logger.warn(
              `Vendor data conflicts for linkedVendorUid ${linkedVendorUid}: ${conflicts.join(', ')}`
            );
            // For now, we'll log the warning but still proceed with linking
            // In the future, this could be configurable to either throw an error or update the data
          }
        }

        // Add new client connections, avoiding duplicates
        const newConnections = vendorData.connectedClients.filter(
          (newClient) =>
            !existingVendor.connectedClients.some((existing) => existing.cuid === newClient.cuid)
        );

        if (newConnections.length > 0) {
          existingVendor.connectedClients.push(...newConnections);
          await this.vendorDAO.updateVendor(
            existingVendor._id,
            { connectedClients: existingVendor.connectedClients },
            session
          );
        }

        return {
          success: true,
          data: existingVendor,
          message: t('common.success.updated', { resource: 'Vendor connection' }),
        };
      }

      const vendor = await this.vendorDAO.createVendor(vendorData, session);

      this.logger.info(
        `Vendor created successfully: ${vendor.vuid} for user ${vendorData.companyName}`
      );

      return {
        success: true,
        data: vendor,
        message: t('common.success.created', { resource: 'Vendor' }),
      };
    } catch (error) {
      this.logger.error(`Error creating vendor: ${error}`);
      throw error;
    }
  }

  async getVendorByUserId(userId: string): Promise<IVendorDocument | null> {
    try {
      return await this.vendorDAO.getVendorByprimaryAccountHolderUserId(userId);
    } catch (error) {
      this.logger.error(`Error getting vendor for user ${userId}: ${error}`);
      throw error;
    }
  }

  async disconnectFromClient(vendorId: string, cuid: string): Promise<void> {
    try {
      await this.vendorDAO.disconnectClient(vendorId, cuid);
    } catch (error) {
      this.logger.error(`Error disconnecting vendor ${vendorId} from client ${cuid}: ${error}`);
      throw error;
    }
  }

  async reconnectToClient(vendorId: string, cuid: string): Promise<void> {
    try {
      await this.vendorDAO.reconnectClient(vendorId, cuid);
    } catch (error) {
      this.logger.error(`Error reconnecting vendor ${vendorId} to client ${cuid}: ${error}`);
      throw error;
    }
  }

  async updateVendorInfo(
    vendorId: string,
    updateData: Partial<IVendor>,
    session?: ClientSession,
    callerUserId?: string
  ): Promise<ISuccessReturnData<IVendorDocument>> {
    try {
      // getVendorById accepts a vuid or an _id, so the ownership check can't be skipped by
      // passing an id the vuid lookup doesn't recognise
      const existing =
        callerUserId || updateData.address?.fullAddress
          ? await this.vendorDAO.getVendorById(vendorId)
          : null;
      if (callerUserId) {
        if (!existing) {
          throw new NotFoundError({
            message: t('common.errors.notFound', { resource: 'Vendor' }),
          });
        }
        const clientConn = existing.connectedClients?.find(
          (cc) => cc.primaryAccountHolderUserId?.toString() === callerUserId
        );
        if (!clientConn) {
          throw new ForbiddenError({
            message: t('vendor.errors.onlyPrimaryCanUpdate'),
          });
        }
      }

      // The UI re-sends the full address on every save: only a real move is looked up (each
      // lookup is a paid call); otherwise keep the coordinates we already have
      if (
        updateData.address?.fullAddress &&
        existing &&
        !isAddressMove(existing as any, updateData.address)
      ) {
        updateData.address = {
          ...updateData.address,
          computedLocation: existing.address?.computedLocation,
        } as typeof updateData.address;
      } else if (updateData.address?.fullAddress) {
        const geoResult = await this.geoCoderService.parseLocation(updateData.address.fullAddress);
        if (geoResult.success && geoResult.data) {
          const { street, city, state, postCode, country, coordinates } = geoResult.data;
          updateData.address = {
            ...updateData.address,
            street: street || updateData.address.street,
            city: city || updateData.address.city,
            state: state || updateData.address.state,
            postCode: postCode || updateData.address.postCode,
            country: country || updateData.address.country,
            computedLocation: { type: 'Point', coordinates },
          } as typeof updateData.address;
        } else {
          this.logger.warn(
            `Could not geocode vendor address: "${updateData.address.fullAddress}" — saving without coordinates`
          );
        }
      }

      const vendor = await this.vendorDAO.updateVendor(vendorId, updateData, session);
      if (!vendor) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Vendor' }),
        });
      }

      return {
        success: true,
        data: vendor,
        message: t('common.success.updated', { resource: 'Vendor information' }),
      };
    } catch (error) {
      this.logger.error(`Error updating vendor ${vendorId}: ${error}`);
      throw error;
    }
  }

  async getClientVendors(cuid: string): Promise<ListResultWithPagination<IVendorDocument[]>> {
    try {
      return await this.vendorDAO.getClientVendors(cuid);
    } catch (error) {
      this.logger.error(`Error getting client vendors for ${cuid}: ${error}`);
      throw error;
    }
  }

  async getVendorById(vendorId: string): Promise<IVendorDocument | null> {
    try {
      return await this.vendorDAO.getVendorById(vendorId);
    } catch (error) {
      this.logger.error(`Error getting vendor ${vendorId}: ${error}`);
      throw error;
    }
  }

  async getVendorByVuid(vuid: string): Promise<IVendorDocument | null> {
    try {
      return await this.vendorDAO.getVendorByVuid(vuid);
    } catch (error) {
      this.logger.error(`Error getting vendor ${vuid}: ${error}`);
      throw error;
    }
  }

  async createVendorFromCompanyProfile(
    cuid: string,
    primaryAccountHolderUserId: string,
    companyProfile: any
  ): Promise<IVendorDocument> {
    try {
      const vendorData: NewVendor = {
        isprimaryAccountHolderUserId: true,
        connectedClients: [
          {
            cuid,
            isConnected: true,
            primaryAccountHolderUserId: new Types.ObjectId(primaryAccountHolderUserId),
          },
        ],
        companyName: companyProfile.legalEntityName || companyProfile.companyName,
        businessType: companyProfile.businessType || 'professional_services',
        registrationNumber: companyProfile.registrationNumber,
        taxId: companyProfile.taxId,
        address: companyProfile.address
          ? {
              fullAddress: companyProfile.address.fullAddress,
              street: companyProfile.address.street,
              city: companyProfile.address.city,
              state: companyProfile.address.state,
              country: companyProfile.address.country,
              postCode: companyProfile.address.postCode,
              computedLocation: {
                type: 'Point',
                coordinates: companyProfile.address.coordinates || [0, 0],
              },
            }
          : undefined,
        contactPerson: companyProfile.contactPerson
          ? {
              name: companyProfile.contactPerson.name,
              jobTitle: companyProfile.contactPerson.jobTitle || 'Owner',
              email: companyProfile.contactPerson.email,
              phone: companyProfile.contactPerson.phone,
            }
          : undefined,
      };

      const result = await this.createVendor(vendorData);
      return result.data!;
    } catch (error) {
      this.logger.error(`Error creating vendor from company profile: ${error}`);
      throw error;
    }
  }

  async getFilteredVendors(
    cuid: string,
    filterOptions: IVendorFilterOptions,
    paginationOpts: IFindOptions
  ): Promise<ISuccessReturnData<{ items: FilteredUserTableData[]; pagination: IPaginateResult }>> {
    try {
      if (!cuid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      const cachedResult = await this.vendorCache.getFilteredVendors(
        cuid,
        filterOptions,
        paginationOpts
      );
      if (cachedResult.success && cachedResult.data) {
        this.logger.info('Filtered vendors retrieved from cache', { cuid, filterOptions });
        return {
          success: true,
          data: {
            items: cachedResult.data.items,
            pagination: cachedResult.data.pagination,
          },
          message: t('common.success.retrieved', { resource: 'Users' }),
        };
      }

      // Use the optimized DAO method for filtering and pagination
      const result = await this.vendorDAO.getFilteredVendors(cuid, filterOptions, paginationOpts);

      // Collect vendor user IDs to batch-fetch ratings
      const vendorUserIds = result.items
        .map((v: IVendorDocument) => {
          const conn = v.connectedClients.find((cc) => cc.cuid === cuid);
          return conn?.primaryAccountHolderUserId?.toString();
        })
        .filter(Boolean) as string[];

      const ratingsMap = await this.maintenanceRequestDAO.getVendorAvgRatingBatch(vendorUserIds);

      // Map vendor documents to FilteredUserTableData format for consistency
      const vendorTableData: FilteredUserTableData[] = await Promise.all(
        result.items.map(async (vendor: IVendorDocument) => {
          const clientVendorConnection = vendor.connectedClients.find((cc) => cc.cuid === cuid);

          // Get user data for the primary account holder
          const user = await this.userDAO.getUserById(
            clientVendorConnection!.primaryAccountHolderUserId.toString(),
            { populate: 'profile' }
          );

          const firstName = user?.profile?.personalInfo?.firstName || '';
          const lastName = user?.profile?.personalInfo?.lastName || '';
          const fullName = `${firstName} ${lastName}`.trim();
          const userClientConnection = user?.cuids?.find((c: any) => c.cuid === cuid);
          const vendorRating = ratingsMap.get(user?._id?.toString() || '') || 0;

          return {
            uid: user?.uid || '',
            email: user?.email || '',
            isActive: user?.isActive || false,
            fullName: fullName || undefined,
            displayName: fullName || user?.email || vendor.companyName || 'Unknown User',
            isConnected: clientVendorConnection?.isConnected || false,
            phoneNumber: user?.profile?.personalInfo?.phoneNumber || undefined,
            vendorInfo: {
              vuid: vendor.vuid || '',
              companyName: vendor.companyName || 'Unknown Company',
              businessType: vendor.businessType || 'General Contractor',
              serviceType: vendor.businessType || 'General Contractor',
              contactPerson: vendor.contactPerson?.name || fullName || undefined,
              rating: vendorRating > 0 ? parseFloat(vendorRating.toFixed(1)) : 0,
              reviewCount: 0,
              completedJobs: 0,
              averageResponseTime: '24h',
              averageServiceCost: 0,
              isLinkedAccount: !!userClientConnection?.linkedVendorUid,
              linkedVendorUid: userClientConnection?.linkedVendorUid || '',
              isPrimaryVendor: !userClientConnection?.linkedVendorUid,
            },
          };
        })
      );

      await this.vendorCache.saveFilteredVendors(cuid, vendorTableData, {
        filters: filterOptions,
        pagination: paginationOpts,
      });

      return {
        success: true,
        data: {
          items: vendorTableData,
          pagination: result.pagination!,
        },
        message: t('common.success.retrieved', { resource: 'Users' }),
      };
    } catch (error) {
      this.logger.error('Error getting filtered vendors:', {
        cuid,
        filterOptions,
        error: error.message || error,
      });
      throw error;
    }
  }

  async getVendorTeamMembers(
    cxt: IRequestContext,
    cuid: string,
    vuid: string,
    status?: 'active' | 'inactive',
    paginationOpts?: any
  ): Promise<
    ISuccessReturnData<{
      items: IVendorTeamMember[];
      pagination: IPaginateResult | undefined;
    }>
  > {
    const currentuser = cxt.currentuser!;

    try {
      if (!cuid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      const vendor = await this.vendorDAO.findFirst({
        vuid,
        'connectedClients.cuid': cuid,
        deletedAt: null,
      });
      if (!vendor) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Vendor' }) });
      }

      // Check if the vendor is associated with this client
      const vendorConnection = vendor.connectedClients?.find((c: any) => c.cuid === cuid);
      if (!vendorConnection || !vendorConnection.isConnected) {
        throw new NotFoundError({ message: t('vendor.errors.notAssociatedWithClient') });
      }

      const allowedRoles = [IUserRole.SUPER_ADMIN, IUserRole.MANAGER, IUserRole.ADMIN].includes(
        currentuser.client.role as IUserRole
      );
      const isPrimaryVendor =
        vendorConnection.primaryAccountHolderUserId.toString() === currentuser.sub.toString();
      const primaryVendorUserId = vendorConnection.primaryAccountHolderUserId.toString();
      const isTeamMember = CurrentUser.isVendorTeamMemberOf(currentuser, vendor.vuid);

      if (!allowedRoles && !isPrimaryVendor && !isTeamMember) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'view',
            resource: 'vendor team members',
          }),
        });
      }

      // For admin/manager roles, verify vendor:read:any permission
      if (allowedRoles) {
        const canAccess = await this.permissionService.canAccessResource(
          currentuser,
          PermissionResource.VENDOR,
          PermissionAction.READ,
          vendor
        );
        if (!canAccess) {
          throw new ForbiddenError({
            message: t('common.errors.insufficientPermissions', {
              action: 'view',
              resource: 'vendor team',
            }),
          });
        }
      }

      // Team members plus the organisation's primary account holder
      const linkedUsersResult = await this.userDAO.getLinkedVendorUsers(
        vendor.vuid,
        cuid,
        {
          ...paginationOpts,
          populate: [{ path: 'profile', select: 'personalInfo contactInfo' }],
        },
        primaryVendorUserId
      );

      // Filter by status if provided
      let teamMembers = linkedUsersResult.items;
      if (status !== undefined) {
        teamMembers = teamMembers.filter((user: any) =>
          status === 'active' ? user.isActive : !user.isActive
        );
      }

      // Format the response
      const formattedMembers: IVendorTeamMember[] = teamMembers.map((member: any) => {
        const personalInfo = member.profile?.personalInfo || {};
        const contactInfo = member.profile?.contactInfo || {};
        const memberConnection = member.cuids?.find((c: any) => c.cuid === cuid);

        return {
          uid: member.uid,
          email: member.email,
          displayName:
            memberConnection?.clientDisplayName ||
            `${personalInfo.firstName || ''} ${personalInfo.lastName || ''}`.trim() ||
            member.email,
          firstName: personalInfo.firstName || '',
          lastName: personalInfo.lastName || '',
          phoneNumber: personalInfo.phoneNumber || contactInfo.phoneNumber || '',
          isActive: member.isActive,
          role: memberConnection?.role || 'Team Member',
          joinedDate: member.createdAt,
          isTeamMember: true,
          lastLogin: member.lastLogin || null,
        };
      });

      return {
        success: true,
        data: {
          items: formattedMembers,
          pagination: linkedUsersResult.pagination,
        },
        message: t('common.success.retrieved', { resource: 'Team members' }),
      };
    } catch (error) {
      this.logger.error('Error getting vendor team members:', {
        cuid,
        vendorId: vuid,
        error: error.message || error,
      });
      throw error;
    }
  }

  async getVendorReviews(
    cuid: string,
    vuid: string,
    paginationOpts: { page: number; limit: number }
  ): Promise<ISuccessReturnData> {
    if (!cuid || !vuid) {
      throw new BadRequestError({
        message: t('common.errors.required', { field: 'Client ID and vendor ID' }),
      });
    }

    const vendor = await this.vendorDAO.getVendorByVuid(vuid);
    if (!vendor) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Vendor' }) });
    }

    const clientConnection = vendor.connectedClients.find((cc) => cc.cuid === cuid);
    if (!clientConnection) {
      throw new NotFoundError({ message: t('vendor.errors.notConnectedToClient') });
    }

    const vendorUserId = clientConnection.primaryAccountHolderUserId.toString();
    const result = await this.maintenanceRequestDAO.getVendorReviews(
      cuid,
      vendorUserId,
      paginationOpts
    );

    const reviews = result.reviews.map((r) => ({
      title: r.tenantName,
      subtitle: `${r.category || 'General'} — ${
        r.completedAt
          ? new Date(r.completedAt).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
          : 'N/A'
      }`,
      rating: r.rating,
      reviewText: r.comment || '',
    }));

    return {
      success: true,
      data: {
        reviews,
        averageRating: result.averageRating > 0 ? parseFloat(result.averageRating.toFixed(1)) : 0,
        pagination: {
          page: paginationOpts.page,
          limit: paginationOpts.limit,
          total: result.total,
          totalPages: Math.ceil(result.total / paginationOpts.limit),
        },
      },
      message: t('common.success.retrieved', { resource: 'Vendor reviews' }),
    };
  }

  async getVendorInfo(
    cuid: string,
    vuid: string
  ): Promise<ISuccessReturnData<IUserDetailResponse | null>> {
    try {
      if (!cuid || !vuid) {
        throw new BadRequestError({
          message: t('common.errors.required', { field: 'Client ID and vendor ID' }),
        });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      const vendor = await this.vendorDAO.getVendorByVuid(vuid);
      if (!vendor) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Vendor' }) });
      }

      // Check if vendor is connected to this client
      const clientConnection = vendor.connectedClients.find((cc) => cc.cuid === cuid);
      if (!clientConnection) {
        throw new NotFoundError({ message: t('vendor.errors.notConnectedToClient') });
      }

      // Get user data for the primary account holder with profile populated
      const user = await this.userDAO.getUserById(
        clientConnection.primaryAccountHolderUserId.toString(),
        { populate: 'profile' }
      );
      if (!user) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Vendor user account' }),
        });
      }

      const profile = user.profile;
      const firstName = profile?.personalInfo?.firstName || '';
      const lastName = profile?.personalInfo?.lastName || '';
      const fullName = `${firstName} ${lastName}`.trim();
      const userClientConnection = user.cuids?.find((c: any) => c.cuid === cuid);
      const _personalInfo = profile?.personalInfo || {};
      // The bucket is private: send a short-lived signed avatar link
      const vendorAvatar = (_personalInfo as any).avatar;
      if (vendorAvatar?.key) await this.s3Service.signFileUrls([vendorAvatar]);

      // Extract roles from client connection
      const roles = userClientConnection?.roles || [];

      // Get linked users if this is a primary vendor
      let linkedUsers: any[] = [];
      if (!userClientConnection?.linkedVendorUid) {
        try {
          const linkedUsersResult = await this.userDAO.getLinkedVendorUsers(vendor.vuid, cuid);
          linkedUsers = linkedUsersResult.items.map((linkedUser: any) => {
            const personalInfo = linkedUser.profile?.personalInfo || {};
            return {
              uid: linkedUser.uid,
              displayName:
                personalInfo.displayName ||
                `${personalInfo.firstName || ''} ${personalInfo.lastName || ''}`.trim() ||
                linkedUser.email,
              email: linkedUser.email,
              isActive: linkedUser.isActive,
              phoneNumber: personalInfo.phoneNumber || undefined,
            };
          });
        } catch (error) {
          this.logger.error('Error fetching linked vendor users:', error);
          linkedUsers = [];
        }
      }

      // Fetch real maintenance stats and rating for this vendor
      const [maintenanceStats, avgRating] = await Promise.all([
        this.maintenanceRequestDAO.getStats(cuid, {
          vendorUserId: user._id.toString(),
        }),
        this.maintenanceRequestDAO.getVendorAvgRating(user._id.toString()),
      ]);

      // Build the vendor detail info (nested in vendorInfo property)
      const vendorDetailInfo: IVendorDetailInfo = {
        vuid: vendor.vuid,
        companyName: vendor?.companyName || (_personalInfo as any).displayName || fullName || '',
        businessType: vendor?.businessType || 'General Contractor',
        yearsInBusiness: vendor?.yearsInBusiness || 0,
        registrationNumber: vendor?.registrationNumber || '',
        taxId: vendor?.taxId || '',

        address: {
          fullAddress: vendor?.address?.fullAddress || '',
          street: vendor?.address?.street || '',
          city: vendor?.address?.city || '',
          state: vendor?.address?.state || '',
          country: vendor?.address?.country || '',
          postCode: vendor?.address?.postCode || '',
        },

        // Services
        servicesOffered: vendor?.servicesOffered || {},

        serviceAreas: {
          maxDistance: vendor?.serviceAreas?.maxDistance || 25,
        },

        // Insurance - all fields must have values (not undefined)
        insuranceInfo: {
          provider: vendor?.insuranceInfo?.provider || '',
          policyNumber: vendor?.insuranceInfo?.policyNumber || '',
          expirationDate: vendor?.insuranceInfo?.expirationDate || null,
          coverageAmount: vendor?.insuranceInfo?.coverageAmount || 0,
        },

        // Contact person - all fields must have values (not undefined)
        contactPerson: {
          name: vendor?.contactPerson?.name || (_personalInfo as any).displayName || fullName || '',
          jobTitle: vendor?.contactPerson?.jobTitle || 'Employee',
          email: vendor?.contactPerson?.email || '',
          phone: vendor?.contactPerson?.phone || (_personalInfo as any).phoneNumber || '',
        },

        stats: {
          completedJobs: maintenanceStats.completed,
          activeJobs: maintenanceStats.assigned + maintenanceStats.inProgress,
          rating: String(avgRating > 0 ? avgRating.toFixed(1) : '0'),
          responseTime:
            maintenanceStats.avgResolutionDays > 0
              ? `${maintenanceStats.avgResolutionDays}d`
              : 'N/A',
          onTimeRate: maintenanceStats.completed > 0 ? `${maintenanceStats.onTimeRate}%` : 'N/A',
        },

        // Vendor tags
        tags: this.generateVendorTags(vendor, userClientConnection),

        // Linked vendor info if applicable
        isLinkedAccount: !!userClientConnection?.linkedVendorUid,
        linkedVendorUid: userClientConnection?.linkedVendorUid || null,
        isPrimaryVendor: !userClientConnection?.linkedVendorUid,

        // Linked users (only for primary vendors)
        ...(linkedUsers.length > 0 ? { linkedUsers } : {}),
      };

      const userData: IUserDetailResponse = {
        profile: {
          id: profile?._id?.toString() || '',
          uid: user?.uid || '',
          firstName: firstName || '',
          lastName: lastName || '',
          fullName: fullName || '',
          avatar: (_personalInfo as any).avatar?.url || '',
          phoneNumber: (_personalInfo as any).phoneNumber || '',
          email: user?.email || '',
          about: (_personalInfo as any).bio || '',
          contact: {
            phone: (_personalInfo as any).phoneNumber || '',
            email: user?.email || '',
          },
          roles: roles,
          isActive: user?.isActive,
          userType: ROLES.VENDOR,
        },
        vendorInfo: vendorDetailInfo,
        status: user.isActive ? 'Active' : 'Inactive',
      };

      return {
        success: true,
        data: userData,
        message: t('common.success.retrieved', { resource: 'Vendor' }),
      };
    } catch (error) {
      this.logger.error('Error getting single vendor:', {
        cuid,
        vuid,
        error: error.message || error,
      });
      throw error;
    }
  }

  private generateVendorTags(vendorInfo: any, clientConnection: any): string[] {
    const tags = [];

    // Business type
    if (vendorInfo.businessType) {
      tags.push(vendorInfo.businessType);
    }

    // Insurance status
    if (vendorInfo.insuranceInfo?.expirationDate) {
      const expirationDate = new Date(vendorInfo.insuranceInfo.expirationDate);
      if (expirationDate > new Date()) {
        tags.push('Insured');
      }
    }

    // Years in business
    if (vendorInfo.yearsInBusiness > 5) {
      tags.push('Established');
    }

    // Linked account
    if (clientConnection.linkedVendorUid) {
      tags.push('Sub-contractor');
    } else {
      tags.push('Primary Vendor');
    }

    // Service specialties
    const services = vendorInfo.servicesOffered || {};
    const activeServices = Object.keys(services).filter((key) => services[key]);
    if (activeServices.length > 0) {
      tags.push(`${activeServices.length} Services`);
    }

    return tags;
  }

  async updateTeamMember(
    cxt: IRequestContext,
    cuid: string,
    vuid: string,
    uid: string,
    updateData: { firstName?: string; lastName?: string; phoneNumber?: string }
  ): Promise<ISuccessReturnData<any>> {
    const currentuser = cxt.currentuser!;
    try {
      const vendor = await this.vendorDAO.findFirst({
        vuid,
        'connectedClients.cuid': cuid,
        deletedAt: null,
      });
      if (!vendor)
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Vendor' }) });

      const vendorConnection = vendor.connectedClients?.find((c: any) => c.cuid === cuid);
      if (!vendorConnection) {
        throw new NotFoundError({ message: t('vendor.errors.notAssociatedWithClient') });
      }

      const allowedRoles = [IUserRole.SUPER_ADMIN, IUserRole.MANAGER, IUserRole.ADMIN].includes(
        currentuser.client.role as IUserRole
      );
      const isPrimaryVendor =
        vendorConnection.primaryAccountHolderUserId.toString() === currentuser.sub.toString();

      if (!allowedRoles && !isPrimaryVendor) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'update',
            resource: 'team member',
          }),
        });
      }

      const user = await this.userDAO.findFirst({ uid, 'cuids.cuid': cuid });
      if (!user) throw new NotFoundError({ message: t('user.errors.notFound') });

      // Update top-level User fields
      const userUpdate: any = {};
      if (updateData.firstName) userUpdate.firstName = updateData.firstName;
      if (updateData.lastName) userUpdate.lastName = updateData.lastName;
      if (Object.keys(userUpdate).length > 0) {
        await this.userDAO.updateById(user._id.toString(), { $set: userUpdate });
      }

      // Update Profile personalInfo fields
      const profileUpdate: any = {};
      if (updateData.firstName) profileUpdate.firstName = updateData.firstName;
      if (updateData.lastName) profileUpdate.lastName = updateData.lastName;
      if (updateData.phoneNumber) profileUpdate.phoneNumber = updateData.phoneNumber;

      if (Object.keys(profileUpdate).length > 0) {
        const profile = await this.profileDAO.getProfileByUserId(user._id.toString());
        if (profile) {
          await this.profileDAO.updatePersonalInfo(profile._id.toString(), profileUpdate);
        }
      }

      await this.userCache.invalidateUserDetail(cuid, uid);
      await this.userCache.invalidateUserLists(cuid);

      return {
        success: true,
        data: { uid, ...updateData },
        message: t('common.success.updated', { resource: 'Team member' }),
      };
    } catch (error) {
      this.logger.error('Error updating team member:', {
        cuid,
        vuid,
        uid,
        error: error.message || error,
      });
      throw error;
    }
  }

  async toggleTeamMemberStatus(
    cxt: IRequestContext,
    cuid: string,
    vuid: string,
    uid: string,
    isActive: boolean
  ): Promise<ISuccessReturnData<any>> {
    const currentuser = cxt.currentuser!;
    try {
      const vendor = await this.vendorDAO.findFirst({
        vuid,
        'connectedClients.cuid': cuid,
        deletedAt: null,
      });
      if (!vendor)
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Vendor' }) });

      const vendorConnection = vendor.connectedClients?.find((c: any) => c.cuid === cuid);
      if (!vendorConnection) {
        throw new NotFoundError({ message: t('vendor.errors.notAssociatedWithClient') });
      }

      const allowedRoles = [IUserRole.SUPER_ADMIN, IUserRole.MANAGER, IUserRole.ADMIN].includes(
        currentuser.client.role as IUserRole
      );
      const isPrimaryVendor =
        vendorConnection.primaryAccountHolderUserId.toString() === currentuser.sub.toString();

      if (!allowedRoles && !isPrimaryVendor) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'update',
            resource: 'team member status',
          }),
        });
      }

      const user = await this.userDAO.findFirst({ uid, 'cuids.cuid': cuid });
      if (!user) throw new NotFoundError({ message: t('user.errors.notFound') });

      if (user.uid === currentuser.uid) {
        throw new BadRequestError({ message: t('vendor.errors.cannotChangeOwnStatus') });
      }

      await this.userDAO.updateById(user._id.toString(), { $set: { isActive } });

      await this.userCache.invalidateUserDetail(cuid, uid);
      await this.userCache.invalidateUserLists(cuid);

      return {
        success: true,
        data: { uid, isActive },
        message: isActive
          ? t('vendor.success.teamMemberActivated')
          : t('vendor.success.teamMemberDeactivated'),
      };
    } catch (error) {
      this.logger.error('Error toggling team member status:', {
        cuid,
        vuid,
        uid,
        error: error.message || error,
      });
      throw error;
    }
  }

  async getVendorStats(
    cuid: string,
    filterOptions: { status?: 'active' | 'inactive' } = {}
  ): Promise<ISuccessReturnData<any>> {
    try {
      if (!cuid) {
        throw new BadRequestError({
          message: t('common.errors.required', { field: 'Client ID' }),
        });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      const vendorStats = await this.vendorDAO.getClientVendorStats(cuid, {
        status: filterOptions.status,
      });

      return {
        success: true,
        data: {
          businessTypeDistribution: vendorStats.businessTypeDistribution,
          servicesDistribution: vendorStats.servicesDistribution,
          totalVendors: vendorStats.totalVendors,
          activeVendors: vendorStats.activeVendors,
        },
        message: t('common.success.retrieved', { resource: 'Vendor statistics' }),
      };
    } catch (error) {
      this.logger.error(`Error getting vendor stats for client ${cuid}: ${error}`);
      throw error;
    }
  }

  /**
   * Initiate payout account onboarding for a primary vendor.
   * Guard: client.settings.vendorPayoutMode must be 'express'.
   */
  async initiatePayoutOnboarding(
    cuid: string,
    vuid: string
  ): Promise<ISuccessReturnData<{ accountId: string }>> {
    try {
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client)
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });

      if ((client.settings as any)?.vendorPayoutMode !== 'express') {
        throw new BadRequestError({
          message: t('common.errors.featureNotAvailable'),
        });
      }

      // Nigerian vendors are paid by Paystack bank transfer to the bank account they add, not Stripe
      const provider = await this.paymentGatewayService.getProviderForClient(cuid, { client });
      if (provider === IPaymentGatewayProvider.PAYSTACK) {
        throw new BadRequestError({
          message: t('payment.payout.errors.vendorUseBankAccount'),
        });
      }

      // Idempotent: vendor has one Stripe account regardless of which client invited them
      const existing = await this.paymentProcessorDAO.findByVuid(vuid);
      if (existing) {
        // Ensure this client's connectedClients entry reflects the existing Stripe account status
        await this.vendorDAO.updateClientPayoutAccount(vuid, cuid, {
          isSetup: existing.detailsSubmitted || false,
          payoutsEnabled: existing.payoutsEnabled || false,
          chargesEnabled: existing.chargesEnabled || false,
        });
        return { success: true, data: { accountId: existing.accountId } };
      }

      return this.payoutAccountService.initiateVendorAccount(cuid, vuid);
    } catch (error: any) {
      this.logger.error({ error: error.message, cuid, vuid }, 'Error initiating payout onboarding');
      throw error;
    }
  }

  /**
   * Return the provider-hosted KYC onboarding link for a vendor's payout account.
   */
  async getPayoutOnboardingLink(
    cuid: string,
    vuid: string,
    returnUrl: string,
    refreshUrl: string
  ): Promise<ISuccessReturnData<{ url: string }>> {
    return this.payoutAccountService.getVendorKycOnboardingLink(cuid, vuid, returnUrl, refreshUrl);
  }

  /**
   * Sync payout account status from the provider and update the PaymentProcessor record.
   */
  async syncPayoutAccountStatus(
    cuid: string,
    vuid: string
  ): Promise<
    ISuccessReturnData<{ isSetup: boolean; payoutsEnabled: boolean; chargesEnabled: boolean }>
  > {
    try {
      const processor = await this.paymentProcessorDAO.findByVuid(vuid);
      if (!processor) {
        throw new NotFoundError({ message: t('vendor.errors.payoutAccountNotFound') });
      }

      const result = await this.paymentGatewayService.getConnectAccount(
        IPaymentGatewayProvider.STRIPE,
        processor.accountId
      );

      if (!result.success || !result.data) {
        throw new BadRequestError({
          message: t('common.errors.operationFailed', { action: 'retrieve payout account status' }),
        });
      }

      const account = result.data;
      const justVerified = !processor.payoutsEnabled && account.payouts_enabled;

      await this.paymentProcessorDAO.upsertForVendor({
        accountId: processor.accountId,
        chargesEnabled: account.charges_enabled || false,
        payoutsEnabled: account.payouts_enabled || false,
        detailsSubmitted: account.details_submitted || false,
        ...(justVerified ? { onboardedAt: new Date() } : {}),
        ownerType: 'vendor',
        vuid,
        cuid,
      });

      // Sync per-client payout state into connectedClients
      await this.vendorDAO.updateClientPayoutAccount(vuid, cuid, {
        isSetup: account.details_submitted || false,
        payoutsEnabled: account.payouts_enabled || false,
        chargesEnabled: account.charges_enabled || false,
      });

      // Invalidate cached user data so /me returns fresh payoutAccount status
      const vendorRecord = await this.vendorDAO.findFirst({ vuid, deletedAt: null });
      if (vendorRecord) {
        const clientConn = vendorRecord.connectedClients.find((c) => c.cuid === cuid);
        if (clientConn?.primaryAccountHolderUserId) {
          const vendorUser = await this.userDAO.findFirst({
            _id: clientConn.primaryAccountHolderUserId,
          });
          if (vendorUser?.uid) {
            await this.userCache.invalidateUserDetail(cuid, vendorUser.uid);
          }
        }
      }

      return {
        success: true,
        data: {
          isSetup: account.details_submitted || false,
          payoutsEnabled: account.payouts_enabled || false,
          chargesEnabled: account.charges_enabled || false,
        },
      };
    } catch (error: any) {
      this.logger.error(
        { error: error.message, cuid, vuid },
        'Error syncing payout account status'
      );
      throw error;
    }
  }

  async getPayoutDashboardLink(
    cuid: string,
    vuid: string
  ): Promise<ISuccessReturnData<{ url: string }>> {
    return this.payoutAccountService.getVendorDashboardLink(cuid, vuid);
  }

  // ── Payout bank account (vendors of Paystack / Nigerian clients) ─────────────

  async getPayoutAccount(cuid: string, vuid: string) {
    return this.payoutAccountService.getVendorPayoutAccount(cuid, vuid);
  }

  async listPayoutBanks(cuid: string) {
    return this.payoutAccountService.listPayoutBanks(cuid);
  }

  async resolvePayoutBankAccount(cuid: string, data: { bankCode: string; accountNumber: string }) {
    return this.payoutAccountService.resolvePayoutBankAccount(cuid, data);
  }

  async savePayoutBankAccount(
    cuid: string,
    vuid: string,
    data: { bankCode: string; accountNumber: string },
    mode: 'add' | 'change'
  ) {
    return this.payoutAccountService.saveVendorPaystackBankAccount(cuid, vuid, data, mode);
  }
}
