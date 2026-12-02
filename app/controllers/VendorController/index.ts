import Logger from 'bunyan';
import { Response } from 'express';
import { createLogger } from '@utils/index';
import { httpStatusCodes } from '@utils/constants';
import { AppRequest } from '@interfaces/utils.interface';
import { VendorService } from '@services/vendor/vendor.service';
import { IVendorFilterOptions } from '@dao/interfaces/vendorDAO.interface';

export class VendorController {
  private readonly log: Logger;
  private readonly vendorService: VendorService;

  constructor({ vendorService }: { vendorService: VendorService }) {
    this.log = createLogger('VendorController');
    this.vendorService = vendorService;
  }

  getFilteredVendors = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const { status, businessType, page, limit, sortBy, sort } = req.query;

    const filterOptions: IVendorFilterOptions = {
      status: status as 'active' | 'inactive',
      businessType: businessType as string,
    };

    const paginationOpts = {
      page: page ? parseInt(page as string, 10) : 1,
      limit: limit ? parseInt(limit as string, 10) : 10,
      sortBy: sortBy as string | undefined,
      sort: sort as 'asc' | 'desc' | undefined,
      skip:
        ((page ? parseInt(page as string, 10) : 1) - 1) *
        (limit ? parseInt(limit as string, 10) : 10),
    };

    const result = await this.vendorService.getFilteredVendors(
      cuid as string,
      filterOptions,
      paginationOpts
    );

    res.status(httpStatusCodes.OK).json(result);
  };

  getSingleVendor = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;

    const result = await this.vendorService.getVendorInfo(cuid as string, vuid as string);

    res.status(httpStatusCodes.OK).json(result);
  };

  getClientVendors = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;

    const vendors = await this.vendorService.getClientVendors(cuid as string);

    const result = {
      success: true,
      data: vendors,
      message: 'Client vendors retrieved successfully',
    };

    res.status(httpStatusCodes.OK).json(result);
  };

  getVendorReviews = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;
    const { page, limit } = req.query;

    const paginationOpts = {
      page: page ? parseInt(page as string, 10) : 1,
      limit: limit ? Math.min(parseInt(limit as string, 10), 50) : 10,
    };

    const result = await this.vendorService.getVendorReviews(cuid, vuid, paginationOpts);

    res.status(httpStatusCodes.OK).json(result);
  };

  getVendorStats = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const { status } = req.query;

    const result = await this.vendorService.getVendorStats(cuid as string, {
      status: status as 'active' | 'inactive',
    });

    res.status(httpStatusCodes.OK).json(result);
  };

  getVendorTeamMembers = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid, vuid } = req.params;
    const { page, limit, status } = req.query;

    const paginationOpts = {
      page: page ? parseInt(page as string, 10) : 1,
      limit: limit ? parseInt(limit as string, 10) : 10,
      skip:
        ((page ? parseInt(page as string, 10) : 1) - 1) *
        (limit ? parseInt(limit as string, 10) : 10),
    };

    const result = await this.vendorService.getVendorTeamMembers(
      req.context,
      cuid,
      vuid,
      status as 'active' | 'inactive' | undefined,
      paginationOpts
    );

    res.status(httpStatusCodes.OK).json(result);
  };

  getVendorForEdit = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid, vuid } = req.params;
    const currentUser = req.context.currentuser!;

    try {
      // Get vendor document
      const vendorDoc = await this.vendorService.getVendorById(vuid);
      if (!vendorDoc) {
        res.status(httpStatusCodes.NOT_FOUND).json({
          success: false,
          message: 'Vendor not found',
        });
        return;
      }

      // Find the client connection for this vendor
      const clientConnection = vendorDoc.connectedClients?.find((cc: any) => cc.cuid === cuid);
      if (!clientConnection) {
        res.status(httpStatusCodes.NOT_FOUND).json({
          success: false,
          message: 'Vendor is not connected to this client',
        });
        return;
      }

      // Check if current user is the primary account holder
      if (clientConnection.primaryAccountHolderUserId?.toString() !== currentUser.sub) {
        res.status(httpStatusCodes.FORBIDDEN).json({
          success: false,
          message: 'Only primary account holders can access vendor edit data',
        });
        return;
      }

      // Return vendor data formatted for editing
      const vendorData = {
        vuid: vendorDoc.vuid,
        companyName: vendorDoc.companyName,
        businessType: vendorDoc.businessType,
        registrationNumber: vendorDoc.registrationNumber,
        taxId: vendorDoc.taxId,
        servicesOffered: vendorDoc.servicesOffered,
        address: vendorDoc.address,
        contactPerson: vendorDoc.contactPerson,
        serviceAreas: vendorDoc.serviceAreas,
        insuranceInfo: vendorDoc.insuranceInfo,
        yearsInBusiness: vendorDoc.yearsInBusiness,
        isConnected: clientConnection.isConnected,
        primaryAccountHolderUserId: clientConnection.primaryAccountHolderUserId,
      };

      res.status(httpStatusCodes.OK).json({
        success: true,
        data: vendorData,
        message: 'Vendor data retrieved successfully',
      });
    } catch (error) {
      this.log.error('Error retrieving vendor for edit:', error);
      res.status(httpStatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: 'Error retrieving vendor data',
      });
    }
  };

  updateTeamMember = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid, vuid, uid } = req.params;
    const result = await this.vendorService.updateTeamMember(
      req.context,
      cuid,
      vuid,
      uid,
      req.body
    );
    res.status(httpStatusCodes.OK).json(result);
  };

  toggleTeamMemberStatus = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid, vuid, uid } = req.params;
    const { isActive } = req.body;
    const result = await this.vendorService.toggleTeamMemberStatus(
      req.context,
      cuid,
      vuid,
      uid,
      isActive
    );
    res.status(httpStatusCodes.OK).json(result);
  };

  updateVendorDetails = async (req: AppRequest, res: Response): Promise<void> => {
    const { vuid } = req.params;
    const updateData = req.body;
    const currentUser = req.context.currentuser!;

    const result = await this.vendorService.updateVendorInfo(
      vuid,
      updateData,
      undefined,
      currentUser.sub
    );

    res.status(httpStatusCodes.OK).json(result);
  };

  getPayoutAccount = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;
    const result = await this.vendorService.getPayoutAccount(cuid as string, vuid as string);
    res.status(httpStatusCodes.OK).json(result);
  };

  listPayoutBanks = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const result = await this.vendorService.listPayoutBanks(cuid as string);
    res.status(httpStatusCodes.OK).json(result);
  };

  resolvePayoutBankAccount = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const { bankCode, accountNumber } = req.body;
    const result = await this.vendorService.resolvePayoutBankAccount(cuid as string, {
      bankCode,
      accountNumber,
    });
    res.status(httpStatusCodes.OK).json(result);
  };

  addPayoutBankAccount = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;
    const { bankCode, accountNumber } = req.body;
    const result = await this.vendorService.savePayoutBankAccount(
      cuid as string,
      vuid as string,
      { bankCode, accountNumber },
      'add'
    );
    res.status(httpStatusCodes.CREATED).json(result);
  };

  changePayoutBankAccount = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;
    const { bankCode, accountNumber } = req.body;
    const result = await this.vendorService.savePayoutBankAccount(
      cuid as string,
      vuid as string,
      { bankCode, accountNumber },
      'change'
    );
    res.status(httpStatusCodes.OK).json(result);
  };

  initiatePayoutOnboarding = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;

    const result = await this.vendorService.initiatePayoutOnboarding(
      cuid as string,
      vuid as string
    );

    res.status(httpStatusCodes.OK).json(result);
  };

  getPayoutOnboardingLink = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;
    const queryParams = (req.query.params || req.query) as Record<string, string>;
    const { returnUrl, refreshUrl } = queryParams;

    const result = await this.vendorService.getPayoutOnboardingLink(
      cuid as string,
      vuid as string,
      returnUrl as string,
      refreshUrl as string
    );

    res.status(httpStatusCodes.OK).json(result);
  };

  syncPayoutAccountStatus = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;

    const result = await this.vendorService.syncPayoutAccountStatus(cuid as string, vuid as string);

    res.status(httpStatusCodes.OK).json(result);
  };

  getPayoutDashboardLink = async (req: AppRequest, res: Response) => {
    const { cuid, vuid } = req.params;

    const result = await this.vendorService.getPayoutDashboardLink(cuid as string, vuid as string);

    res.status(httpStatusCodes.OK).json(result);
  };
}
