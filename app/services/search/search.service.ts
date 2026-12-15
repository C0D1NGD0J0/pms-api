import Logger from 'bunyan';
import { t } from '@shared/languages';
import { UserService } from '@services/user/user.service';
import { LeaseService } from '@services/lease/lease.service';
import { SEARCH_CONSTANTS, createLogger } from '@utils/index';
import { VendorService } from '@services/vendor/vendor.service';
import { ROLE_GROUPS } from '@shared/constants/roles.constants';
import { PropertyService } from '@services/property/property.service';
import { PermissionService } from '@services/permission/permission.service';
import { IMaintenanceRequestDocument } from '@interfaces/maintenanceRequest.interface';
import { MaintenanceRequestService } from '@services/maintenanceRequest/serviceRequest.service';
import {
  GlobalSearchResultType,
  IGlobalSearchResponse,
  IGlobalSearchResult,
} from '@interfaces/search.interface';
import {
  IPromiseReturnedData,
  ISuccessReturnData,
  PermissionResource,
  PermissionAction,
  IRequestContext,
} from '@interfaces/utils.interface';

interface ISearchGroup {
  run: () => Promise<IGlobalSearchResult[]>;
  resource: PermissionResource;
  type: GlobalSearchResultType;
  // Plan feature the group needs, as in the matching list route's requireFeature
  feature?: 'vendorManagement';
}

interface IConstructor {
  maintenanceRequestService: MaintenanceRequestService;
  permissionService: PermissionService;
  propertyService: PropertyService;
  vendorService: VendorService;
  leaseService: LeaseService;
  userService: UserService;
}

export class SearchService {
  private readonly maintenanceRequestService: MaintenanceRequestService;
  private readonly permissionService: PermissionService;
  private readonly propertyService: PropertyService;
  private readonly vendorService: VendorService;
  private readonly leaseService: LeaseService;
  private readonly userService: UserService;
  private readonly log: Logger;

  constructor({
    maintenanceRequestService,
    permissionService,
    propertyService,
    vendorService,
    leaseService,
    userService,
  }: IConstructor) {
    this.maintenanceRequestService = maintenanceRequestService;
    this.permissionService = permissionService;
    this.propertyService = propertyService;
    this.vendorService = vendorService;
    this.leaseService = leaseService;
    this.userService = userService;
    this.log = createLogger('SearchService');
  }

  async globalSearch(
    cuid: string,
    context: IRequestContext,
    query: string
  ): IPromiseReturnedData<IGlobalSearchResponse> {
    try {
      const searchTerm = query.trim();
      if (searchTerm.length < SEARCH_CONSTANTS.MIN_TERM_LENGTH) {
        return this.buildSearchResponse([]);
      }

      const groups: ISearchGroup[] = [
        {
          type: 'property',
          resource: PermissionResource.PROPERTY,
          run: () => this.searchProperties(cuid, context, searchTerm),
        },
        {
          type: 'tenant',
          resource: PermissionResource.USER,
          run: () => this.searchTenants(cuid, searchTerm),
        },
        {
          type: 'staff',
          resource: PermissionResource.USER,
          run: () => this.searchStaff(cuid, searchTerm),
        },
        {
          type: 'vendor',
          resource: PermissionResource.VENDOR,
          feature: 'vendorManagement',
          run: () => this.searchVendors(cuid, searchTerm),
        },
        {
          type: 'lease',
          resource: PermissionResource.LEASE,
          run: () => this.searchLeases(cuid, context, searchTerm),
        },
        {
          type: 'serviceRequest',
          resource: PermissionResource.MAINTENANCE,
          run: () => this.searchServiceRequests(context, searchTerm),
        },
      ];

      const allowedGroups = await this.filterAllowedGroups(cuid, context, groups);
      const settled = await Promise.allSettled(allowedGroups.map((group) => group.run()));

      // One failing lookup must not hide the other record types
      const results: IGlobalSearchResult[] = [];
      settled.forEach((outcome, index) => {
        if (outcome.status === 'fulfilled') {
          results.push(...outcome.value);
          return;
        }
        this.log.error(
          { error: outcome.reason, cuid, type: allowedGroups[index].type },
          'Global search lookup failed'
        );
      });

      return this.buildSearchResponse(results);
    } catch (error) {
      this.log.error({ error, cuid }, 'Error running global search');
      throw error;
    }
  }

  private buildSearchResponse(
    results: IGlobalSearchResult[]
  ): ISuccessReturnData<IGlobalSearchResponse> {
    return {
      success: true,
      data: { results },
      message: t('common.success.retrieved', { resource: 'Search results' }),
    };
  }

  private async filterAllowedGroups(
    cuid: string,
    context: IRequestContext,
    groups: ISearchGroup[]
  ): Promise<ISearchGroup[]> {
    const { currentuser } = context;
    const entitlements = context.entitlements?.entitlements;
    const checks = await Promise.all(
      groups.map((group) =>
        this.permissionService.checkPermission({
          role: currentuser.client.role,
          department: currentuser.employeeInfo?.department,
          resource: group.resource,
          action: PermissionAction.LIST,
          context: { clientId: cuid, userId: currentuser.sub },
        })
      )
    );
    return groups.filter(
      (group, index) => checks[index].granted && (!group.feature || !!entitlements?.[group.feature])
    );
  }

  private async searchProperties(
    cuid: string,
    context: IRequestContext,
    searchTerm: string
  ): Promise<IGlobalSearchResult[]> {
    const result = await this.propertyService.getClientProperties(cuid, context.currentuser, {
      filters: { searchTerm },
      pagination: { page: 1, limit: SEARCH_CONSTANTS.GLOBAL_LIMIT_PER_TYPE },
    });

    return (result.data?.items ?? []).map((property) => ({
      type: 'property',
      id: property.pid,
      title: property.name,
      subtitle: property.address?.fullAddress || undefined,
    }));
  }

  private async searchTenants(cuid: string, searchTerm: string): Promise<IGlobalSearchResult[]> {
    const result = await this.userService.getFilteredUsers(
      cuid,
      { role: ['tenant'], search: searchTerm },
      { limit: SEARCH_CONSTANTS.GLOBAL_LIMIT_PER_TYPE, skip: 0 }
    );

    return (result.data?.items ?? []).map((tenant) => ({
      type: 'tenant',
      id: tenant.uid,
      title: tenant.fullName || tenant.email,
      subtitle: tenant.email,
    }));
  }

  private async searchStaff(cuid: string, searchTerm: string): Promise<IGlobalSearchResult[]> {
    const result = await this.userService.getFilteredUsers(
      cuid,
      { role: [...ROLE_GROUPS.EMPLOYEE_ROLES], search: searchTerm },
      { limit: SEARCH_CONSTANTS.GLOBAL_LIMIT_PER_TYPE, skip: 0 }
    );

    return (result.data?.items ?? []).map((employee) => ({
      type: 'staff',
      id: employee.uid,
      title: employee.fullName || employee.email,
      subtitle: employee.employeeInfo?.jobTitle || employee.email,
    }));
  }

  private async searchVendors(cuid: string, searchTerm: string): Promise<IGlobalSearchResult[]> {
    const result = await this.vendorService.getFilteredVendors(
      cuid,
      { search: searchTerm },
      { limit: SEARCH_CONSTANTS.GLOBAL_LIMIT_PER_TYPE, skip: 0 }
    );

    // Vendor pages are keyed by the vendor's vuid, not the account holder's uid
    return (result.data?.items ?? []).flatMap((vendor): IGlobalSearchResult[] => {
      const vuid = vendor.vendorInfo?.vuid;
      if (!vuid) return [];
      return [
        {
          type: 'vendor',
          id: vuid,
          title: vendor.vendorInfo?.companyName || vendor.fullName || vendor.email,
          subtitle: vendor.vendorInfo?.contactPerson || vendor.email,
        },
      ];
    });
  }

  private async searchLeases(
    cuid: string,
    context: IRequestContext,
    searchTerm: string
  ): Promise<IGlobalSearchResult[]> {
    const result = await this.leaseService.getFilteredLeases(
      cuid,
      { search: searchTerm },
      { page: 1, limit: SEARCH_CONSTANTS.GLOBAL_LIMIT_PER_TYPE },
      context
    );

    return (result.items ?? []).map((lease) => ({
      type: 'lease',
      id: lease.luid,
      title: lease.leaseNumber,
      subtitle: lease.propertyAddress,
      status: lease.status,
    }));
  }

  private async searchServiceRequests(
    context: IRequestContext,
    searchTerm: string
  ): Promise<IGlobalSearchResult[]> {
    const result = await this.maintenanceRequestService.listRequests(
      context,
      { search: searchTerm },
      { page: 1, limit: SEARCH_CONSTANTS.GLOBAL_LIMIT_PER_TYPE }
    );

    return (result.data?.items ?? []).map((request: IMaintenanceRequestDocument) => ({
      type: 'serviceRequest',
      id: request.mruid,
      title: request.title,
      subtitle: request.mruid,
      status: request.status,
    }));
  }
}
