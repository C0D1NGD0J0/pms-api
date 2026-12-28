import { Types } from 'mongoose';
import { ClientDAO } from '@dao/clientDAO';
import { IRequestContext } from '@interfaces/utils.interface';
import { IClientDocument } from '@interfaces/client.interface';
import { ClientService } from '@services/client/client.service';
import { BadRequestError, NotFoundError } from '@shared/customErrors';
import { PermissionService } from '@services/permission/permission.service';

describe('ClientService - Account Verification', () => {
  let clientService: ClientService;
  let mockClientDAO: jest.Mocked<ClientDAO>;

  const mockUserId = new Types.ObjectId().toString();
  const mockClientId = new Types.ObjectId();

  const mockContext: IRequestContext = {
    currentuser: {
      sub: mockUserId,
      email: 'admin@example.com',
      client: { cuid: 'TEST123', role: 'super-admin' },
    },
    request: {
      params: { cuid: 'TEST123' },
      url: '/api/v1/clients/TEST123/verify-account',
    },
    requestId: 'req-123',
  } as any;

  beforeEach(() => {
    mockClientDAO = {
      getClientByCuid: jest.fn(),
      updateById: jest.fn(),
    } as any;

    clientService = new ClientService({
      s3Service: { signFileUrls: jest.fn(async (items: any[]) => items) } as any,
      clientDAO: mockClientDAO,
      propertyDAO: {} as any,
      propertyUnitDAO: {} as any,
      userDAO: {} as any,
      profileDAO: {} as any,
      authCache: {} as any,
      userCache: {
        invalidateUserDetail: jest.fn().mockResolvedValue(undefined),
        invalidateUserLists: jest.fn().mockResolvedValue(undefined),
      } as any,
      subscriptionDAO: {} as any,
      subscriptionService: {} as any,
      emitterService: { emit: jest.fn(), on: jest.fn() } as any,
      notificationService: {} as any,
      sseService: {} as any,
      paymentGatewayService: {} as any,
      vendorDAO: {} as any,
      featureFlagService: { isEnabled: jest.fn().mockReturnValue(true) } as any,
      permissionService: new PermissionService(),
      queueFactory: { getQueue: jest.fn().mockReturnValue({ addToEmailQueue: jest.fn() }) } as any,
      paymentProcessorDAO: {} as any,
    });
  });

  describe('verifyAccount', () => {
    const stripeVerifiedClient: Partial<IClientDocument> = {
      _id: mockClientId,
      cuid: 'TEST123',
      isVerified: false,
      identification: {
        idType: 'passport',
        idNumber: 'AB123456',
        dataProcessingConsent: true,
        expiryDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000), // 1 year from now
      },
    } as any;

    it('should successfully verify account when identification data is present and valid', async () => {
      const mockUpdatedClient = {
        ...stripeVerifiedClient,
        isVerified: true,
        identityVerification: { verifiedAt: new Date(), verifiedBy: mockUserId },
      };
      mockClientDAO.getClientByCuid.mockResolvedValue(stripeVerifiedClient as IClientDocument);
      mockClientDAO.updateById.mockResolvedValue(mockUpdatedClient as IClientDocument);

      const result = await clientService.verifyAccount(mockContext);

      expect(result.success).toBe(true);
      expect(result.data.isVerified).toBe(true);
      expect(mockClientDAO.updateById).toHaveBeenCalledWith(
        mockClientId.toString(),
        expect.objectContaining({
          $set: expect.objectContaining({
            isVerified: true,
            // Not a Stripe check: an earlier session's status and error are replaced
            'identityVerification.sessionStatus': 'admin_verified',
            'identityVerification.lastError': null,
            'identityVerification.verifiedBy': mockUserId,
          }),
        })
      );
    });

    it('should throw NotFoundError when client does not exist', async () => {
      mockClientDAO.getClientByCuid.mockResolvedValue(null);

      await expect(clientService.verifyAccount(mockContext)).rejects.toThrow(NotFoundError);
      expect(mockClientDAO.updateById).not.toHaveBeenCalled();
    });

    it('should throw BadRequestError when client is already verified', async () => {
      const alreadyVerified = { ...stripeVerifiedClient, isVerified: true };
      mockClientDAO.getClientByCuid.mockResolvedValue(alreadyVerified as IClientDocument);

      await expect(clientService.verifyAccount(mockContext)).rejects.toThrow(BadRequestError);
      expect(mockClientDAO.updateById).not.toHaveBeenCalled();
    });

    it('should throw BadRequestError when update fails', async () => {
      mockClientDAO.getClientByCuid.mockResolvedValue(stripeVerifiedClient as IClientDocument);
      mockClientDAO.updateById.mockResolvedValue(null);

      await expect(clientService.verifyAccount(mockContext)).rejects.toThrow(BadRequestError);
    });
  });

  describe('handleIdentityWebhookEvent', () => {
    const sessionId = 'vs_test_123';
    const accountAdminId = new Types.ObjectId();
    const staffId = new Types.ObjectId();
    let mockUserDAO: { list: jest.Mock };
    let mockSSEService: { sendToUser: jest.Mock };
    let mockNotificationService: { createNotification: jest.Mock };
    let mockAuthCache: { invalidateCurrentUser: jest.Mock };
    let mockPaymentGatewayService: { retrieveIdentityVerificationSession: jest.Mock };

    const buildService = () =>
      new ClientService({
        s3Service: { signFileUrls: jest.fn(async (items: any[]) => items) } as any,
        clientDAO: mockClientDAO,
        propertyDAO: {} as any,
        propertyUnitDAO: {} as any,
        userDAO: mockUserDAO as any,
        profileDAO: {} as any,
        authCache: mockAuthCache as any,
        userCache: {} as any,
        subscriptionDAO: {} as any,
        subscriptionService: {} as any,
        emitterService: { emit: jest.fn(), on: jest.fn() } as any,
        notificationService: mockNotificationService as any,
        sseService: mockSSEService as any,
        paymentGatewayService: mockPaymentGatewayService as any,
        vendorDAO: {} as any,
        featureFlagService: { isEnabled: jest.fn().mockReturnValue(true) } as any,
        permissionService: new PermissionService(),
        queueFactory: { getQueue: jest.fn() } as any,
        paymentProcessorDAO: {} as any,
      });

    beforeEach(() => {
      mockClientDAO = { findFirst: jest.fn(), updateById: jest.fn() } as any;
      mockSSEService = { sendToUser: jest.fn().mockResolvedValue(true) };
      // The account's team: the owner and one staff member
      mockUserDAO = {
        list: jest.fn().mockResolvedValue({ items: [{ _id: accountAdminId }, { _id: staffId }] }),
      };
      mockNotificationService = { createNotification: jest.fn().mockResolvedValue({}) };
      mockAuthCache = { invalidateCurrentUser: jest.fn().mockResolvedValue({ success: true }) };
      mockPaymentGatewayService = {
        retrieveIdentityVerificationSession: jest.fn().mockResolvedValue({
          data: { documentType: 'passport', issuingCountry: 'CA' },
        }),
      };
      clientService = buildService();
    });

    const verifiedClient = () =>
      ({ _id: mockClientId, cuid: 'TEST123', accountAdmin: accountAdminId }) as any;

    it('marks client verified, busts the team cache, pushes SSE and notifies the owner', async () => {
      mockClientDAO.findFirst.mockResolvedValue(verifiedClient());

      await clientService.handleIdentityWebhookEvent('verified', sessionId);

      expect(mockClientDAO.updateById).toHaveBeenCalledWith(
        mockClientId.toString(),
        expect.objectContaining({ $set: expect.objectContaining({ isVerified: true }) })
      );
      for (const userId of [accountAdminId, staffId]) {
        expect(mockAuthCache.invalidateCurrentUser).toHaveBeenCalledWith(
          userId.toString(),
          'TEST123'
        );
        expect(mockSSEService.sendToUser).toHaveBeenCalledWith(
          userId.toString(),
          'TEST123',
          { resource: 'identity', action: 'verified' },
          'resource-event'
        );
      }
      expect(mockNotificationService.createNotification).toHaveBeenCalledTimes(1);
      expect(mockNotificationService.createNotification).toHaveBeenCalledWith(
        'TEST123',
        'system',
        expect.objectContaining({
          recipient: accountAdminId.toString(),
          title: 'client.identity.verifiedTitle',
        })
      );
    });

    it('records why the check failed and notifies the owner', async () => {
      mockClientDAO.findFirst.mockResolvedValue(verifiedClient());

      await clientService.handleIdentityWebhookEvent(
        'requires_input',
        sessionId,
        'document_expired'
      );

      expect(mockPaymentGatewayService.retrieveIdentityVerificationSession).not.toHaveBeenCalled();
      expect(mockClientDAO.updateById).toHaveBeenCalledWith(mockClientId.toString(), {
        $set: {
          'identityVerification.sessionStatus': 'requires_input',
          'identityVerification.lastError': 'document_expired',
        },
      });
      expect(mockSSEService.sendToUser).toHaveBeenCalledWith(
        accountAdminId.toString(),
        'TEST123',
        { resource: 'identity', action: 'requires_input' },
        'resource-event'
      );
      expect(mockNotificationService.createNotification).toHaveBeenCalledWith(
        'TEST123',
        'system',
        expect.objectContaining({ title: 'client.identity.failedTitle' })
      );
    });

    it('marks the check as processing while Stripe reviews the document, without a notification', async () => {
      mockClientDAO.findFirst.mockResolvedValue(verifiedClient());

      await clientService.handleIdentityWebhookEvent('processing', sessionId);

      expect(mockClientDAO.updateById).toHaveBeenCalledWith(mockClientId.toString(), {
        $set: {
          'identityVerification.sessionStatus': 'processing',
          'identityVerification.lastError': null,
        },
      });
      expect(mockSSEService.sendToUser).toHaveBeenCalledWith(
        staffId.toString(),
        'TEST123',
        { resource: 'identity', action: 'processing' },
        'resource-event'
      );
      expect(mockNotificationService.createNotification).not.toHaveBeenCalled();
    });

    it('ignores a late event once the account is verified', async () => {
      mockClientDAO.findFirst.mockResolvedValue({ ...verifiedClient(), isVerified: true });

      await clientService.handleIdentityWebhookEvent('processing', sessionId);

      expect(mockClientDAO.updateById).not.toHaveBeenCalled();
      expect(mockSSEService.sendToUser).not.toHaveBeenCalled();
    });

    it('still updates the client and the team but skips the bell notification when accountAdmin is missing', async () => {
      mockClientDAO.findFirst.mockResolvedValue({ ...verifiedClient(), accountAdmin: undefined });

      await expect(
        clientService.handleIdentityWebhookEvent('verified', sessionId)
      ).resolves.toBeUndefined();

      expect(mockClientDAO.updateById).toHaveBeenCalled();
      expect(mockSSEService.sendToUser).toHaveBeenCalled();
      expect(mockNotificationService.createNotification).not.toHaveBeenCalled();
    });

    it('does not throw when SSE delivery fails, so the webhook is not retried', async () => {
      mockClientDAO.findFirst.mockResolvedValue(verifiedClient());
      mockSSEService.sendToUser.mockRejectedValue(new Error('redis down'));

      await expect(
        clientService.handleIdentityWebhookEvent('verified', sessionId)
      ).resolves.toBeUndefined();
      expect(mockClientDAO.updateById).toHaveBeenCalled();
    });

    it('returns early when no client matches the session', async () => {
      mockClientDAO.findFirst.mockResolvedValue(null);

      await clientService.handleIdentityWebhookEvent('verified', sessionId);

      expect(mockClientDAO.updateById).not.toHaveBeenCalled();
      expect(mockSSEService.sendToUser).not.toHaveBeenCalled();
    });
  });

  describe('initiateIdentityVerification', () => {
    it('points a Paystack account to its payout bank account instead of an ID check', async () => {
      const createIdentityVerificationSession = jest.fn();
      (clientService as any).paymentGatewayService = {
        getProviderForClient: jest.fn().mockResolvedValue('paystack'),
        createIdentityVerificationSession,
      };
      mockClientDAO.getClientByCuid.mockResolvedValue({
        _id: mockClientId,
        cuid: 'TEST123',
        isVerified: false,
      } as IClientDocument);

      await expect(clientService.initiateIdentityVerification(mockContext)).rejects.toThrow(
        BadRequestError
      );
      expect(createIdentityVerificationSession).not.toHaveBeenCalled();
    });
  });
});
