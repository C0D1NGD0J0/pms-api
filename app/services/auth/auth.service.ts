import dayjs from 'dayjs';
import Logger from 'bunyan';
import { t } from '@shared/languages';
import { EmailQueue } from '@queues/index';
import { AuthCache } from '@caching/index';
import { envVariables } from '@shared/config';
import { QueueFactory } from '@services/queue';
import { ClientSession, Types } from 'mongoose';
import { UserCache } from '@caching/user.cache';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { ICurrentUser } from '@interfaces/user.interface';
import { IUserRole } from '@shared/constants/roles.constants';
import { PaymentMethodType } from '@interfaces/lease.interface';
import { subscriptionPlanConfig } from '@services/subscription';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { IActiveAccountInfo } from '@interfaces/client.interface';
import { PaymentService } from '@services/payments/payments.service';
import { IUserDocument, ISignupData } from '@interfaces/user.interface';
import { TwilioService } from '@services/external/twilio/twilio.service';
import { PaystackService } from '@services/external/paystack/paystack.service';
import { FeatureFlagService } from '@services/featureFlag/featureFlag.service';
import { PaymentProcessorProvider } from '@interfaces/paymentProcessor.interface';
import { UserDisconnectedPayload, EventTypes } from '@interfaces/events.interface';
import { EventEmitterService } from '@services/eventEmitter/eventsEmitter.service';
import { PaymentRecordType, IPaymentFormData } from '@interfaces/payments.interface';
import { ISuccessReturnData, TokenType, MailType } from '@interfaces/utils.interface';
import { paymentProviderForCountry, PAYSTACK_COUNTRY_CODES } from '@utils/marketRules';
import { SubscriptionService, AuthTokenService, VendorService } from '@services/index';
import { PaymentProcessorDAO, ProfileDAO, ClientDAO, LeaseDAO, UserDAO } from '@dao/index';
import {
  PaymentGatewayService,
  toProcessorProvider,
} from '@services/paymentGateway/paymentGateway.service';
import {
  IPaymentGatewayProvider,
  ISubscriptionStatus,
  PlanName,
} from '@interfaces/subscription.interface';
import {
  ValidationRequestError,
  InvalidRequestError,
  UnauthorizedError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '@shared/customErrors';
import {
  STRIPE_SUPPORTED_COUNTRY_CODES,
  getCurrencyForCountry,
  readPaystackSavedCard,
  getStatedCountryCode,
  getLocationDetails,
  generateShortUID,
  hashGenerator,
  JWT_KEY_NAMES,
  createLogger,
  hashToken,
  JOB_NAME,
} from '@utils/index';

import { WebAuthnService } from './webauthn.service';

const ELECTRONIC_PAYMENT_METHODS = new Set<PaymentMethodType>(['auto-debit']);

interface IConstructor {
  paymentGatewayService: PaymentGatewayService;
  subscriptionService: SubscriptionService;
  paymentProcessorDAO: PaymentProcessorDAO;
  featureFlagService: FeatureFlagService;
  emitterService: EventEmitterService;
  paystackService: PaystackService;
  subscriptionDAO: SubscriptionDAO;
  webAuthnService: WebAuthnService;
  paymentService: PaymentService;
  tokenService: AuthTokenService;
  twilioService: TwilioService;
  vendorService: VendorService;
  queueFactory: QueueFactory;
  profileDAO: ProfileDAO;
  userCache: UserCache;
  authCache: AuthCache;
  clientDAO: ClientDAO;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

export class AuthService {
  private readonly log: Logger;
  private readonly userDAO: UserDAO;
  private readonly clientDAO: ClientDAO;
  private readonly authCache: AuthCache;
  private readonly userCache: UserCache;
  private readonly profileDAO: ProfileDAO;
  private readonly queueFactory: QueueFactory;
  private readonly tokenService: AuthTokenService;
  private readonly vendorService: VendorService;
  private readonly leaseDAO: LeaseDAO;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly paymentGatewayService: PaymentGatewayService;
  private readonly paystackService: PaystackService;
  private readonly subscriptionService: SubscriptionService;
  private readonly paymentService: PaymentService;
  private readonly emitterService: EventEmitterService;
  private readonly twilioService: TwilioService;
  private readonly featureFlagService: FeatureFlagService;
  private readonly webAuthnService: WebAuthnService;
  private readonly subscriptionDAO: SubscriptionDAO;

  constructor({
    userDAO,
    clientDAO,
    profileDAO,
    queueFactory,
    tokenService,
    authCache,
    userCache,
    vendorService,
    leaseDAO,
    paymentProcessorDAO,
    paymentGatewayService,
    paystackService,
    subscriptionService,
    paymentService,
    emitterService,
    twilioService,
    featureFlagService,
    webAuthnService,
    subscriptionDAO,
  }: IConstructor) {
    this.userDAO = userDAO;
    this.clientDAO = clientDAO;
    this.authCache = authCache;
    this.userCache = userCache;
    this.profileDAO = profileDAO;
    this.queueFactory = queueFactory;
    this.tokenService = tokenService;
    this.vendorService = vendorService;
    this.leaseDAO = leaseDAO;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.paymentGatewayService = paymentGatewayService;
    this.paystackService = paystackService;
    this.subscriptionService = subscriptionService;
    this.paymentService = paymentService;
    this.emitterService = emitterService;
    this.twilioService = twilioService;
    this.featureFlagService = featureFlagService;
    this.webAuthnService = webAuthnService;
    this.subscriptionDAO = subscriptionDAO;
    this.log = createLogger('AuthService');
  }

  async refreshToken(data: { refreshToken: string }): Promise<
    ISuccessReturnData<{
      accessToken: string;
      refreshToken: string;
      rememberMe: boolean;
    }>
  > {
    const { refreshToken } = data;

    if (!refreshToken) {
      this.log.error('RefreshToken missing');
      throw new UnauthorizedError({ message: t('auth.errors.invalidRefreshToken') });
    }

    const decoded = await this.tokenService.verifyJwtToken(
      JWT_KEY_NAMES.REFRESH_TOKEN as TokenType,
      refreshToken
    );

    if (!decoded.success || !decoded.data?.sub) {
      this.log.error('RefreshToken validation failed');
      throw new UnauthorizedError({ message: t('auth.errors.tokenExpired') });
    }

    const userId = decoded.data.sub;
    const cuid = decoded.data.cuid;

    const storedRefreshToken = await this.authCache.getRefreshToken(userId, cuid);
    if (!storedRefreshToken.success || !storedRefreshToken.data) {
      this.log.error('RefreshToken not found or expired');
      throw new UnauthorizedError();
    }

    if (storedRefreshToken.data !== refreshToken) {
      this.log.warn(
        { userId, cuid },
        'Refresh token mismatch — possible replay. Revoking session.'
      );
      await this.authCache.invalidateUserSession(userId, cuid);
      throw new UnauthorizedError({ message: t('auth.errors.invalidRefreshToken') });
    }

    const user = await this.userDAO.getUserById(userId);
    if (!user) {
      throw new UnauthorizedError({ message: t('auth.errors.tokenExpired') });
    }
    const clientEntry = user.cuids?.find((c) => c.cuid === cuid);
    if (!clientEntry?.isConnected) {
      this.log.warn({ userId, cuid }, 'Refresh rejected — user disconnected from client');
      throw new UnauthorizedError({ message: t('auth.errors.tokenExpired') });
    }

    const tokens = this.tokenService.createJwtTokens({
      sub: userId,
      rememberMe: decoded.data.rememberMe,
      cuid,
    });

    const saved = await this.authCache.saveRefreshToken(
      userId,
      cuid,
      tokens.refreshToken,
      decoded.data.rememberMe
    );
    if (!saved.success) {
      throw new UnauthorizedError({ message: t('auth.errors.invalidRefreshToken') });
    }

    return {
      success: true,
      data: tokens,
      message: t('auth.success.tokenRefreshed'),
    };
  }

  async getTokenUser(token: string): Promise<ISuccessReturnData> {
    if (!token) {
      this.log.error('Token missing in validateToken');
      throw new UnauthorizedError({ message: t('auth.errors.authenticationRequired') });
    }

    const decoded = await this.tokenService.verifyJwtToken(
      JWT_KEY_NAMES.ACCESS_TOKEN as TokenType,
      token
    );

    if (!decoded.success || !decoded.data?.sub) {
      this.log.error('Token validation failed');
      throw new UnauthorizedError({ message: t('auth.errors.invalidAuthToken') });
    }

    const user = await this.userDAO.getUserById(decoded.data.sub);
    if (!user) {
      this.log.error('User not found for token');
      throw new UnauthorizedError();
    }

    if (!user.isActive) {
      this.log.error('User account inactive');
      throw new UnauthorizedError({ message: t('auth.errors.accountVerificationPending') });
    }

    const activeConnection = user.cuids.find((c) => c.cuid === decoded.data.cuid);
    if (!activeConnection || !activeConnection.isConnected) {
      this.log.error('User connection inactive');
      throw new UnauthorizedError({ message: t('auth.errors.connectionInactive') });
    }

    return {
      data: null,
      success: true,
      message: t('auth.success.tokenValidated'),
    };
  }

  async verifyClientAccess(userId: string, clientId: string): Promise<ISuccessReturnData> {
    const user = await this.userDAO.getUserById(userId);

    if (!user) {
      throw new ForbiddenError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }
    const client = await this.clientDAO.getClientByCuid(clientId);
    if (!client) {
      throw new ForbiddenError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const clientAccount = user.cuids.find((c) => c.cuid === clientId);
    if (!clientAccount) {
      throw new ForbiddenError({ message: t('auth.errors.noAccessToClient') });
    }

    return {
      success: true,
      data: null,
      message: t('auth.success.userHasAccess'),
    };
  }

  /**
   * Stripe countries, plus Paystack countries (Nigeria) while the Paystack switch is on.
   * Only rent and payouts use Paystack; the app subscription is billed on Stripe either way.
   */
  /** ISO-2 codes a landlord can sign up from right now; the signup form checks against it. */
  getSignupCountries(): ISuccessReturnData<{ countries: string[] }> {
    const paystackCountries = this.featureFlagService.isEnabled(FeatureFlag.PAYSTACK)
      ? PAYSTACK_COUNTRY_CODES
      : [];
    return {
      success: true,
      data: { countries: [...STRIPE_SUPPORTED_COUNTRY_CODES, ...paystackCountries] },
    };
  }

  private isSignupCountrySupported(countryCode: string | null | undefined): countryCode is string {
    if (!countryCode) return false;
    if (STRIPE_SUPPORTED_COUNTRY_CODES.includes(countryCode)) return true;
    return (
      paymentProviderForCountry(countryCode) === 'paystack' &&
      this.featureFlagService.isEnabled(FeatureFlag.PAYSTACK)
    );
  }

  /**
   * A landlord account owned by `ownerId`, in its country's currency. Signup gives it a new
   * subscription; a linked account passes `subscription` to share its owner's plan instead.
   */
  private createClientForOwner(
    ownerId: Types.ObjectId,
    input: {
      cuid: string;
      displayName: string;
      countryCode: string;
      dataProcessingConsent: boolean;
      accountType: { category: string; isEnterpriseAccount: boolean };
      companyProfile?: ISignupData['companyProfile'];
      subscription?: Types.ObjectId;
    },
    session?: ClientSession
  ) {
    return this.clientDAO.insert(
      {
        cuid: input.cuid,
        accountAdmin: ownerId,
        displayName: input.displayName,
        dataProcessingConsent: input.dataProcessingConsent,
        settings: { defaultCurrency: getCurrencyForCountry(input.countryCode) } as any,
        accountType: input.accountType as any,
        ...(input.companyProfile && { companyProfile: input.companyProfile }),
        ...(input.subscription && { subscription: input.subscription }),
      },
      session
    );
  }

  /**
   * An owner's second (linked) account, for properties in the other market: a Canadian landlord
   * adds a Nigerian account, or the reverse. It shares the first account's paid plan and limits,
   * and sets up its own payout account. One extra account per owner.
   */
  async addLinkedAccount(
    userId: string,
    currentCuid: string,
    input: { displayName: string; location: string }
  ): Promise<ISuccessReturnData<{ cuid: string }>> {
    const currentClient = await this.clientDAO.findFirst({ cuid: currentCuid });
    if (!currentClient || currentClient.accountAdmin?.toString() !== userId) {
      throw new ForbiddenError({ message: t('auth.errors.linkedAccount.ownerOnly') });
    }

    const { items: ownedAccounts } = await this.clientDAO.getClientsByAccountAdmin(userId);
    if (ownedAccounts.length >= 2) {
      throw new BadRequestError({ message: t('auth.errors.linkedAccount.limitReached') });
    }

    const subscription = await this.subscriptionDAO.findFirst({ cuid: currentCuid });
    if (
      !subscription ||
      subscription.planName === 'essential' ||
      subscription.status !== ISubscriptionStatus.ACTIVE
    ) {
      throw new BadRequestError({ message: t('auth.errors.linkedAccount.paidPlanRequired') });
    }

    // Same rule as signup: the country must be written out, since it picks the new account's
    // currency and market ("London" alone could be Canada, the UK or the US)
    const countryCode = getStatedCountryCode(input.location);
    if (!countryCode) {
      throw new BadRequestError({ message: t('auth.errors.signupCountryRequired') });
    }
    if (!this.isSignupCountrySupported(countryCode)) {
      throw new BadRequestError({
        message: t('auth.errors.unsupportedCountry', { country: input.location }),
      });
    }
    const isNairaAccount = (currency?: string) => currency === 'NGN';
    if (
      isNairaAccount(getCurrencyForCountry(countryCode)) ===
      isNairaAccount(currentClient.settings?.defaultCurrency)
    ) {
      throw new BadRequestError({ message: t('auth.errors.linkedAccount.sameMarket') });
    }

    const cuid = generateShortUID();
    const ownerId = new Types.ObjectId(userId);
    const session = await this.userDAO.startSession();
    await this.userDAO.withTransaction(session, async (session) => {
      // Checked again inside the transaction: two requests at once both write the owner's user
      // document, so MongoDB retries the second one, which then stops here
      if ((await this.clientDAO.countDocuments({ accountAdmin: ownerId }, session)) >= 2) {
        throw new BadRequestError({ message: t('auth.errors.linkedAccount.limitReached') });
      }
      await this.createClientForOwner(
        ownerId,
        {
          cuid,
          displayName: input.displayName,
          countryCode,
          dataProcessingConsent: !!currentClient.dataProcessingConsent,
          accountType: {
            category: currentClient.accountType?.category,
            isEnterpriseAccount: !!currentClient.accountType?.isEnterpriseAccount,
          },
          companyProfile: currentClient.accountType?.isEnterpriseAccount
            ? (currentClient.companyProfile as ISignupData['companyProfile'])
            : undefined,
          subscription: subscription._id as Types.ObjectId,
        },
        session
      );
      await this.userDAO.updateById(
        userId,
        {
          $push: {
            cuids: {
              cuid,
              isConnected: true,
              roles: [IUserRole.SUPER_ADMIN],
              primaryRole: IUserRole.SUPER_ADMIN,
              clientDisplayName: input.displayName,
            },
          },
        },
        {},
        session
      );
    });

    this.log.info({ userId, fromCuid: currentCuid, cuid }, 'Linked account created');
    return {
      success: true,
      data: { cuid },
      message: t('auth.success.linkedAccountCreated'),
    };
  }

  async signup(signupData: ISignupData): Promise<ISuccessReturnData> {
    // The country must be written out: it sets the account's currency and payment provider,
    // and can't be changed once payments are set up
    const countryCode = getStatedCountryCode(signupData.location);
    if (!countryCode) {
      throw new BadRequestError({ message: t('auth.errors.signupCountryRequired') });
    }
    if (!this.isSignupCountrySupported(countryCode)) {
      const normalizedLocation = getLocationDetails(signupData.location);
      const locationParts = normalizedLocation?.split(', ') ?? [];
      const countryName = locationParts[locationParts.length - 1] || signupData.location;
      throw new BadRequestError({
        message: t('auth.errors.unsupportedCountry', { country: countryName }),
      });
    }

    const session = await this.userDAO.startSession();
    const result = await this.userDAO.withTransaction(session, async (session) => {
      const _userId = new Types.ObjectId();
      const clientUid = generateShortUID();

      if (await this.userDAO.isEmailTaken(signupData.email)) {
        throw new ValidationRequestError({
          message: t('common.errors.validationFailed'),
          errorInfo: {
            email: [
              'Unable to create account with the provided information. Please try again or contact support.',
            ],
          },
        });
      }

      const user = await this.userDAO.insert(
        {
          uid: generateShortUID(),
          _id: _userId,
          isActive: false,
          activecuid: clientUid,
          email: signupData.email,
          password: signupData.password,
          activationToken: hashGenerator({}),
          activationTokenExpiresAt: dayjs().add(2, 'hour').toDate(),
          cuids: [
            {
              cuid: clientUid,
              isConnected: true,
              roles: [IUserRole.SUPER_ADMIN],
              primaryRole: IUserRole.SUPER_ADMIN,
              clientDisplayName:
                signupData.displayName ||
                signupData.companyProfile?.tradingName ||
                `${signupData.firstName} ${signupData.lastName}`,
            },
          ],
        },
        session
      );

      if (!user) {
        throw new InvalidRequestError({ message: t('auth.errors.userNotCreated') });
      }

      const isEnterpriseAccount = signupData.accountType.category === 'business';
      signupData.accountType.isEnterpriseAccount = isEnterpriseAccount;

      if (isEnterpriseAccount) {
        signupData.companyProfile = {
          ...signupData.companyProfile,
          contactInfo: {
            email: signupData.email,
            contactPerson: `${signupData.firstName} ${signupData.lastName}`,
          },
        };
      }
      const client = await this.createClientForOwner(
        _userId,
        {
          cuid: clientUid,
          displayName: signupData.displayName,
          countryCode,
          dataProcessingConsent: signupData.termsAccepted,
          accountType: {
            category: signupData.accountType.category,
            isEnterpriseAccount,
          },
          companyProfile: isEnterpriseAccount ? signupData.companyProfile : undefined,
        },
        session
      );

      const consentDate = signupData.termsAccepted ? new Date() : null;
      const profile = await this.profileDAO.createUserProfile(
        _userId,
        {
          user: _userId,
          puid: generateShortUID(),
          personalInfo: {
            displayName: signupData.displayName,
            firstName: signupData.firstName,
            lastName: signupData.lastName,
            location: getLocationDetails(signupData.location) || 'Unknown',
            phoneNumber: signupData.phoneNumber,
          },
          settings: {
            lang: signupData.lang,
            loginType: 'password',
            timeZone: signupData.timeZone,
            gdprSettings: {
              dataProcessingConsent: signupData.termsAccepted,
            } as any,
          },
          policies: {
            tos: { accepted: signupData.termsAccepted, acceptedOn: consentDate },
            privacy: { accepted: signupData.termsAccepted, acceptedOn: consentDate },
            marketing: { accepted: false, acceptedOn: null },
          } as any,
        },
        session
      );
      const subscriptionResult = await this.subscriptionService.createSubscription(
        client._id.toString(),
        {
          planLookUpKey: signupData.accountType.lookUpKey || '',
          planName: signupData.accountType.planName as PlanName,
          billingInterval: signupData.accountType.billingInterval as 'monthly' | 'annual',
          planId: signupData.accountType.planId,
          totalMonthlyPrice: signupData.accountType.totalMonthlyPrice,
        },
        session as any
      );

      if (!subscriptionResult.success) {
        throw new InvalidRequestError({
          message: subscriptionResult.message || t('auth.errors.subscriptionCreationFailed'),
        });
      }

      return {
        userId: _userId.toString(),
        clientId: client._id.toString(),
        cuid: clientUid,
        email: user.email,
        subscriptionId: subscriptionResult.data?._id?.toString() || '',
        planName: signupData.accountType.planName,
        planId: signupData.accountType.planId,
        planLookUpKey: signupData.accountType.lookUpKey,
        billingInterval: signupData.accountType.billingInterval,
        emailData: {
          to: user.email,
          subject: t('email.registration.subject'),
          emailType: MailType.ACCOUNT_ACTIVATION,
          data: {
            fullname: profile.fullname,
            activationUrl: `${envVariables.FRONTEND.URL}/account_activation/${client.cuid}?t=${user.activationToken}`,
          },
        },
      };
    });

    // Emit after transaction commit so listeners only act on committed data
    this.emitterService.emit(EventTypes.USER_SIGNUP_INITIATED, {
      subscriptionId: result.subscriptionId,
      billingInterval: (result.billingInterval as 'monthly' | 'annual') || 'monthly',
      planLookUpKey: result.planLookUpKey || '',
      planName: result.planName || '',
      planId: result.planId || '',
      clientId: result.clientId,
      cuid: result.cuid,
      userId: result.userId,
      email: result.email,
    });

    const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
    emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_ACTIVATION_JOB, result.emailData);

    return {
      data: null,
      success: true,
      message: t('auth.success.activationEmailSent', { email: result.emailData.to }),
    };
  }

  async login(data: {
    email: string;
    password?: string;
    otp?: string;
    requestOtp?: boolean;
    rememberMe?: boolean;
  }): Promise<ISuccessReturnData> {
    const { email, password, otp, requestOtp, rememberMe = false } = data;

    if (!email) {
      throw new BadRequestError({ message: t('auth.errors.emailPasswordRequired') });
    }

    // Every login response and error below is identical whether or not the email has an
    // account, so the login form can't be used to discover who is registered.
    if (requestOtp) {
      return this.requestLoginOTP(email);
    }

    if (password) {
      return this.loginWithPassword(email, password, rememberMe);
    }

    if (otp) {
      return this.loginWithOTP(email, otp, rememberMe);
    }

    // Step 1: email only. Passkey sign-in uses the discoverable flow (no email), and SMS
    // codes are sent only when the user asks for one. smsLogin is the platform-wide flag,
    // never per account, so the response is identical for every email.
    return {
      success: true,
      data: {
        step: 'password_required',
        loginType: 'password',
        smsLogin: this.featureFlagService.isEnabled(FeatureFlag.SMS),
      },
      message: t('auth.success.loginTypeResolved'),
    };
  }

  private invalidCredentials() {
    return new NotFoundError({ message: t('auth.errors.invalidCredentials') });
  }

  /** The verified phone if this account can sign in with an SMS code, otherwise null */
  private async getOTPLoginPhone(userId: IUserDocument['_id']): Promise<string | null> {
    const profile = await this.profileDAO.findFirst({ user: userId });
    const phoneVerification = profile?.settings?.phoneVerification;
    const canUseOTP =
      profile?.settings?.loginType === 'otp' &&
      this.featureFlagService.isEnabled(FeatureFlag.SMS) &&
      phoneVerification?.verified &&
      phoneVerification?.verifiedPhone;

    return canUseOTP ? phoneVerification!.verifiedPhone! : null;
  }

  private async requestLoginOTP(email: string): Promise<ISuccessReturnData> {
    const user = await this.userDAO.getActiveUserByEmail(email);
    const phone = user ? await this.getOTPLoginPhone(user._id) : null;

    if (phone) {
      // Not awaited: waiting on the SMS provider would make eligible accounts measurably slower
      this.twilioService.sendOTP(phone).catch((error) => {
        this.log.error({ error }, 'Failed to send login OTP');
      });
    }

    return {
      success: true,
      data: { step: 'otp_sent', loginType: 'otp' },
      message: t('auth.success.otpRequested'),
    };
  }

  private async loginWithPassword(
    email: string,
    password: string,
    rememberMe: boolean
  ): Promise<ISuccessReturnData> {
    const user = await this.userDAO.verifyCredentials(email, password);
    if (!user) {
      throw this.invalidCredentials();
    }

    return this.completeLogin(user, rememberMe);
  }

  private async loginWithOTP(
    email: string,
    otp: string,
    rememberMe: boolean
  ): Promise<ISuccessReturnData> {
    const user = await this.userDAO.getActiveUserByEmail(email);
    const phone = user ? await this.getOTPLoginPhone(user._id) : null;
    if (!user || !phone) {
      throw this.invalidCredentials();
    }

    const result = await this.twilioService.verifyOTP(phone, otp);
    if (!result.valid) {
      throw this.invalidCredentials();
    }

    return this.completeLogin(user, rememberMe);
  }

  async completeLoginFromPasskey(
    user: IUserDocument,
    rememberMe: boolean
  ): Promise<ISuccessReturnData> {
    return this.completeLogin(user, rememberMe);
  }

  private async completeLogin(user: any, rememberMe: boolean): Promise<ISuccessReturnData> {
    const connectedClients = user.cuids.filter((c: any) => c.isConnected);

    if (connectedClients.length === 0) {
      throw new UnauthorizedError({ message: t('auth.errors.allConnectionsDisabled') });
    }

    // Check suspension status for all connected CUIDs to skip closed accounts
    const connectedCuids = connectedClients.map((c: any) => c.cuid);
    const clientsResult = await this.clientDAO.list(
      { cuid: { $in: connectedCuids } },
      { projection: '+suspension.isActive +suspension.closedAt', limit: connectedCuids.length }
    );
    const suspendedCuids = new Set(
      (clientsResult?.items ?? [])
        .filter((c: any) => c.suspension?.isActive && c.suspension.closedAt)
        .map((c: any) => c.cuid)
    );
    const nonSuspendedClients = connectedClients.filter((c: any) => !suspendedCuids.has(c.cuid));

    if (nonSuspendedClients.length === 0) {
      throw new UnauthorizedError({
        message: 'All your accounts have been closed. Please contact support.',
      });
    }

    let activeAccount = nonSuspendedClients.find((c: any) => c.cuid === user.activecuid);

    if (!activeAccount) {
      activeAccount = nonSuspendedClients[0];
      await this.userDAO.updateById(user._id.toString(), {
        $set: { activecuid: activeAccount.cuid },
      });
      await this.userCache.invalidateUserDetail(activeAccount.cuid, user.uid).catch((err) => {
        this.log.warn(
          { err, cuid: activeAccount.cuid },
          'Cache invalidation failed after active account fallback'
        );
      });
    }

    const tokens = this.tokenService.createJwtTokens({
      sub: user._id.toString(),
      rememberMe,
      cuid: activeAccount.cuid,
    });
    await this.authCache.saveRefreshToken(
      user._id.toString(),
      activeAccount.cuid,
      tokens.refreshToken,
      rememberMe
    );
    const currentuser = await this.profileDAO.generateCurrentUserInfo(user._id.toString());
    if (currentuser?.subscription?.plan?.name) {
      const planConfig = subscriptionPlanConfig.getConfig(currentuser.subscription.plan.name);
      if (planConfig) currentuser.subscription.entitlements = planConfig.features;
    }
    currentuser && (await this.authCache.saveCurrentUser(currentuser));

    const otherAccounts = connectedClients
      .filter((c: any) => c.cuid !== activeAccount.cuid)
      .map((c: any) => ({ cuid: c.cuid, clientDisplayName: c.clientDisplayName }));

    return {
      success: true,
      data: {
        step: 'authenticated',
        rememberMe,
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        activeAccount: {
          cuid: activeAccount.cuid,
          clientDisplayName: activeAccount.clientDisplayName,
        },
        accounts: otherAccounts,
      },
      message: t('auth.success.loginSuccessful'),
    };
  }

  async getCurrentUser(userId: string): Promise<ISuccessReturnData> {
    if (!userId) {
      this.log.error('User ID is required. | GetCurrentUser');
      throw new BadRequestError({ message: t('auth.errors.userIdRequired') });
    }

    const currentuser = await this.profileDAO.generateCurrentUserInfo(userId);
    if (!currentuser) {
      this.log.error('User not found. | GetCurrentUser');
      throw new UnauthorizedError({ message: t('common.errors.unauthorized') });
    }
    if (currentuser.subscription?.plan?.name) {
      const planConfig = subscriptionPlanConfig.getConfig(currentuser.subscription.plan.name);
      if (planConfig) currentuser.subscription.entitlements = planConfig.features;
    }

    const cachedResp = await this.authCache.saveCurrentUser(currentuser);
    if (!cachedResp.success) {
      return {
        success: cachedResp.success,
        data: null,
      };
    }

    return {
      success: true,
      data: currentuser,
    };
  }

  async switchActiveAccount(
    userId: string,
    newcuid: string
  ): Promise<
    ISuccessReturnData<{
      accessToken: string;
      refreshToken: string;
      activeAccount: IActiveAccountInfo;
    }>
  > {
    if (!userId || !newcuid) {
      throw new BadRequestError({ message: t('auth.errors.userIdAndcuidRequired') });
    }

    const user = await this.userDAO.getUserById(userId);
    if (!user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const accountExists = user.cuids.find((c) => c.cuid === newcuid);
    if (!accountExists) {
      throw new NotFoundError({ message: t('auth.errors.unableToSelectAccount') });
    }

    // Validate that the new account is connected
    if (!accountExists.isConnected) {
      throw new UnauthorizedError({ message: t('auth.errors.connectionInactive') });
    }

    // Block switching to a closed account
    const targetClient = await this.clientDAO.findFirst(
      { cuid: newcuid },
      { select: '+suspension.isActive +suspension.closedAt' }
    );
    if (targetClient?.suspension?.isActive && targetClient.suspension.closedAt) {
      throw new ForbiddenError({
        message: 'This account has been closed. You cannot switch to it.',
      });
    }

    await this.userDAO.updateById(userId, { $set: { activecuid: newcuid } });
    await this.userCache.invalidateUserDetail(newcuid, user.uid).catch((err) => {
      this.log.warn({ err, cuid: newcuid }, 'Cache invalidation failed after account switch');
    });
    const activeAccount = user.cuids.find((c) => c.cuid === newcuid)!;
    const tokens = this.tokenService.createJwtTokens({
      sub: user._id.toString(),
      rememberMe: false,
      cuid: activeAccount.cuid,
    });
    await this.authCache.saveRefreshToken(user._id.toString(), newcuid, tokens.refreshToken, false);

    const currentuser = await this.profileDAO.generateCurrentUserInfo(user._id.toString());
    if (currentuser?.subscription?.plan?.name) {
      const planConfig = subscriptionPlanConfig.getConfig(currentuser.subscription.plan.name);
      if (planConfig) currentuser.subscription.entitlements = planConfig.features;
    }
    currentuser && (await this.authCache.saveCurrentUser(currentuser));

    return {
      success: true,
      data: {
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        activeAccount: {
          cuid: activeAccount.cuid,
          clientDisplayName: activeAccount.clientDisplayName,
        },
      },
      message: t('auth.success.accountSelected'),
    };
  }

  async accountActivation(
    token: string,
    consentData: { firstName: string; lastName: string }
  ): Promise<ISuccessReturnData> {
    if (!token) {
      this.log.error(t('auth.errors.activationTokenMissing'));
      throw new BadRequestError({ message: t('auth.errors.activationTokenMissing') });
    }

    const pendingUser = await this.userDAO.findFirst(
      {
        activationToken: token.trim(),
        activationTokenExpiresAt: { $gt: new Date() },
        isActive: false,
      },
      { populate: 'profile' }
    );

    if (!pendingUser) {
      throw new NotFoundError({ message: t('auth.errors.invalidActivationToken') });
    }

    const storedFirst = pendingUser.profile?.personalInfo?.firstName?.trim().toLowerCase() ?? '';
    const storedLast = pendingUser.profile?.personalInfo?.lastName?.trim().toLowerCase() ?? '';
    const givenFirst = consentData.firstName.trim().toLowerCase();
    const givenLast = consentData.lastName.trim().toLowerCase();

    if (storedFirst && storedLast && (storedFirst !== givenFirst || storedLast !== givenLast)) {
      throw new ValidationRequestError({
        message: t('auth.errors.consentNameMismatch'),
      });
    }

    const acceptedBy = `${consentData.firstName} ${consentData.lastName}`.trim();
    const userId = await this.userDAO.activateAccount(token.trim(), { acceptedBy });
    if (!userId) {
      throw new NotFoundError({ message: t('auth.errors.invalidActivationToken') });
    }

    return { success: true, data: null, message: t('auth.success.accountActivated') };
  }

  async sendActivationLink(email: string): Promise<ISuccessReturnData> {
    if (!email) {
      throw new BadRequestError({ message: t('auth.errors.emailRequired') });
    }

    // Same answer whether or not the email has a pending account, so nobody can probe for accounts
    const sentMessage = {
      success: true,
      data: undefined,
      message: t('auth.success.activationEmailSent', { email }),
    };
    await this.userDAO.createActivationToken('', email);
    const user = await this.userDAO.findFirst(
      { email, isActive: false, deletedAt: null },
      { populate: 'profile', select: '+activationToken' }
    );
    if (!user) return sentMessage;

    const emailData = {
      to: user.email,
      subject: t('email.registration.subject'),
      emailType: MailType.ACCOUNT_ACTIVATION,
      data: {
        fullname: user.profile?.fullname || '',
        activationUrl: `${envVariables.FRONTEND.URL}/account_activation/${user.activecuid}?t=${user.activationToken}`,
      },
    };
    const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
    emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_ACTIVATION_JOB, emailData);
    // Never return the email data: it holds the activation link, which would let a script
    // activate an account without access to its inbox
    return sentMessage;
  }

  /**
   * Redeems an email-change link: one atomic write swaps the login email for the pending one, then
   * every session is revoked (the old email may have been compromised) and the old address is told.
   */
  async confirmEmailChange(token: string): Promise<ISuccessReturnData> {
    const userBeforeChange = await this.userDAO.confirmPendingEmail(hashToken(token));
    if (!userBeforeChange?.pendingEmail) {
      throw new BadRequestError({ message: t('user.emailChange.invalidToken') });
    }

    const userId = userBeforeChange._id.toString();
    const previousEmail = userBeforeChange.email;
    const newEmail = userBeforeChange.pendingEmail;

    const cacheResults = await Promise.allSettled(
      (userBeforeChange.cuids ?? []).flatMap((connection) => [
        this.authCache.invalidateUserSession(userId, connection.cuid),
        this.userCache.invalidateUserDetail(connection.cuid, userBeforeChange.uid),
      ])
    );
    if (cacheResults.some((result) => result.status === 'rejected')) {
      this.log.warn({ userId }, 'Some sessions could not be invalidated after email change');
    }

    const profile = await this.profileDAO.getProfileByUserId(userId).catch(() => null);
    const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
    emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_ACTIVATION_JOB, {
      to: previousEmail,
      subject: t('user.emailChange.completedSubject'),
      emailType: MailType.EMAIL_CHANGE_NOTICE,
      data: {
        fullname: profile?.fullname || previousEmail,
        newEmail,
        stage: 'completed',
        changedAt: dayjs().format('MMMM D, YYYY [at] h:mm A'),
      },
    });

    this.log.info({ userId, uid: userBeforeChange.uid }, 'Login email changed');
    return { success: true, data: null, message: t('user.emailChange.confirmed') };
  }

  async forgotPassword(email: string): Promise<ISuccessReturnData> {
    if (!email) {
      this.log.error('User email is required. | ForgotPassword');
      throw new BadRequestError({ message: t('auth.errors.userEmailRequired') });
    }

    // Always return success to prevent account enumeration
    const genericResponse = {
      data: null,
      success: true,
      message: 'If an account with that email exists, a password reset link has been sent.',
    };

    await this.userDAO.createPasswordResetToken(email);
    const user = await this.userDAO.getActiveUserByEmail(email, {
      populate: 'profile',
      select: '+passwordResetToken',
    });
    if (!user) {
      return genericResponse;
    }

    const emailData = {
      subject: t('email.forgotPassword.subject'),
      to: user.email,
      data: {
        fullname: user.profile?.fullname || '',
        resetUrl: `${envVariables.FRONTEND.URL}/reset_password/${user.passwordResetToken}`,
      },
      emailType: MailType.FORGOT_PASSWORD,
    };

    const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
    emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_ACTIVATION_JOB, emailData);
    return genericResponse;
  }

  async resetPassword(resetToken: string, password: string): Promise<ISuccessReturnData> {
    if (!resetToken && !password) {
      this.log.error('User email and token are required. | ResetPassword');
      throw new BadRequestError({ message: t('auth.errors.invalidEmailToken') });
    }

    const result = await this.userDAO.resetPassword(resetToken, password);
    if (!result) {
      throw new BadRequestError({ message: t('auth.errors.invalidEmailToken') });
    }
    const user = await this.userDAO.getActiveUserByEmail(result.email, { populate: 'profile' });
    if (!user) {
      throw new NotFoundError({ message: t('auth.errors.noRecordFound') });
    }

    const emailData = {
      subject: t('email.forgotPassword.subject'),
      to: user.email,
      data: {
        fullname: user.profile?.fullname || '',
      },
      emailType: MailType.PASSWORD_RESET,
    };

    const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
    emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_ACTIVATION_JOB, emailData);
    return {
      data: null,
      success: true,
      message: t('auth.success.passwordResetEmailSent', { email: user.email }),
    };
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string
  ): Promise<ISuccessReturnData> {
    await this.userDAO.changePassword(userId, currentPassword, newPassword);
    return {
      data: null,
      success: true,
      message: 'Password updated successfully',
    };
  }

  async logout(accessToken: string): Promise<ISuccessReturnData> {
    if (!accessToken) {
      this.log.error('Access token is required. | Logout');
    }
    const payload = await this.tokenService.verifyJwtToken(
      JWT_KEY_NAMES.ACCESS_TOKEN as TokenType,
      accessToken
    );
    if (!payload.success || !payload.data?.sub) {
      throw new ForbiddenError({ message: t('auth.errors.invalidAuthTokenLogout') });
    }

    await this.authCache.invalidateUserSession(payload.data.sub as string, payload.data.cuid);
    return { success: true, data: null, message: t('auth.success.logoutSuccessful') };
  }

  async loginAfterInvitationSignup(
    userId: string,
    cuid: string
  ): Promise<
    ISuccessReturnData<{
      accessToken: string;
      refreshToken: string;
      activeAccount: IActiveAccountInfo;
      accounts: IActiveAccountInfo[] | null;
    }>
  > {
    try {
      const user = await this.userDAO.getUserById(userId);
      if (!user) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
      }

      const activeConnection = user.cuids.find((c) => c.cuid === cuid);
      if (!activeConnection) {
        throw new UnauthorizedError({ message: t('auth.errors.noAccessToClient') });
      }

      const tokens = this.tokenService.createJwtTokens({
        sub: user._id.toString(),
        rememberMe: false,
        cuid: activeConnection.cuid,
      });

      // Cache tokens and user info
      await this.authCache.saveRefreshToken(user._id.toString(), cuid, tokens.refreshToken, false);

      const currentuser = await this.profileDAO.generateCurrentUserInfo(user._id.toString());
      currentuser && (await this.authCache.saveCurrentUser(currentuser));

      // Get all connected clients for account switching
      const connectedClients = user.cuids.filter((c) => c.isConnected);
      const otherAccounts = connectedClients
        .filter((c) => c.cuid !== activeConnection.cuid)
        .map((c) => ({ cuid: c.cuid, clientDisplayName: c.clientDisplayName }));

      return {
        success: true,
        data: {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          activeAccount: {
            cuid: activeConnection.cuid,
            clientDisplayName: activeConnection.clientDisplayName,
          },
          accounts:
            otherAccounts.length > 0
              ? otherAccounts
              : [
                  {
                    cuid: activeConnection.cuid,
                    clientDisplayName: activeConnection.clientDisplayName,
                  },
                ],
        },
        message: t('auth.success.loginSuccessful'),
      };
    } catch (error) {
      this.log.error('Error in login after invitation signup:', error);
      throw error;
    }
  }

  async completeOnboarding(
    userId: string,
    cuid: string,
    body: {
      policies?: {
        tos: { accepted: true };
        privacy: { accepted: true };
        marketing: { accepted: boolean };
      };
      newPassword?: string;
      lang?: string;
      timeZone?: string;
      location?: string;
    }
  ): Promise<ISuccessReturnData> {
    const profile = await this.profileDAO.getProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Profile' }) });
    }

    const now = new Date();
    const updateFields: Record<string, any> = {};

    // Invited users consented while accepting; only re-stamp when consent is given here
    if (body.policies) {
      Object.assign(updateFields, {
        'policies.tos.accepted': true,
        'policies.tos.acceptedOn': now,
        'policies.privacy.accepted': true,
        'policies.privacy.acceptedOn': now,
        'policies.marketing.accepted': body.policies.marketing.accepted,
        'policies.marketing.acceptedOn': body.policies.marketing.accepted ? now : null,
      });
    }

    if (body.lang) updateFields['settings.lang'] = body.lang;
    if (body.timeZone) updateFields['settings.timeZone'] = body.timeZone;
    if (body.location) updateFields['personalInfo.location'] = body.location;

    if (Object.keys(updateFields).length > 0) {
      await this.profileDAO.updateById(profile._id.toString(), { $set: updateFields });
    }

    const user = await this.userDAO.getUserById(userId);
    if (body.newPassword) {
      if (user) {
        user.password = body.newPassword;
        await user.save();
      }
    }

    if (body.policies) {
      await this.userDAO.updateById(userId, {
        $set: {
          'consent.acceptedOn': now,
          'consent.acceptedBy':
            `${profile.personalInfo?.firstName ?? ''} ${profile.personalInfo?.lastName ?? ''}`.trim(),
        },
      });
    }

    await this.userDAO.clearOnboardingFlag(userId, cuid);
    await this.authCache.invalidateCurrentUser(userId, cuid).catch((err) => {
      this.log.warn({ err, cuid }, 'Cache invalidation failed after onboarding');
    });
    if (user) {
      await this.userCache.invalidateUserDetail(cuid, user.uid).catch((err) => {
        this.log.warn({ err, cuid }, 'Cache invalidation failed after onboarding');
      });
    }

    return { success: true, message: t('auth.success.onboardingCompleted'), data: null };
  }

  /**
   * Determine whether a tenant needs to save a payment method during onboarding.
   * Returns a SetupIntent client_secret for electronic-payment leases, or
   * informational data for non-electronic leases.
   */
  async setupPaymentIntent(
    cuid: string,
    currentuser: ICurrentUser,
    returnUrl: string,
    cancelUrl: string,
    paymentMethodType: 'bank' | 'card' = 'bank'
  ): Promise<
    ISuccessReturnData<{
      requiresSetup: boolean;
      url?: string;
      paymentMethod?: string;
      reason?: string;
    }>
  > {
    try {
      if (currentuser.client.role !== 'tenant') {
        throw new BadRequestError({ message: t('auth.errors.tenantOnlyPaymentSetup') });
      }

      const lease = await this.leaseDAO.getActiveLeaseByTenant(cuid, currentuser.sub);
      if (!lease) {
        return { success: true, data: { requiresSetup: false, reason: 'no_active_lease' } };
      }

      const paymentMethod = lease.fees?.acceptedPaymentMethod;
      if (!paymentMethod || !ELECTRONIC_PAYMENT_METHODS.has(paymentMethod)) {
        return {
          success: true,
          data: { requiresSetup: false, paymentMethod: paymentMethod ?? 'unspecified' },
        };
      }

      // ownerType may be absent on legacy documents created before the field was added
      const processor = await this.paymentProcessorDAO.findClientProcessor(cuid);
      if (!processor) {
        throw new NotFoundError({
          message: t('common.errors.operationFailedContact', { action: 'process payment' }),
        });
      }

      // Paystack saves the card when the tenant first pays by card; there's no setup step
      if (processor.provider === 'paystack') {
        return {
          success: true,
          data: { requiresSetup: false, reason: 'card_saved_on_first_payment', paymentMethod },
        };
      }

      const tenantProfile = await this.profileDAO.findFirst({
        user: new Types.ObjectId(currentuser.sub),
      });
      if (!tenantProfile) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Profile' }) });
      }

      let customerId = tenantProfile.tenantInfo?.paymentGatewayCustomers?.get('platform');

      if (!customerId) {
        const customerResult = await this.paymentGatewayService.createCustomer({
          provider: IPaymentGatewayProvider.STRIPE,
          email: currentuser.email,
        });

        if (!customerResult.success || !customerResult.data) {
          throw new BadRequestError({
            message: t('common.errors.operationFailed', { action: 'set up payment' }),
          });
        }

        customerId = customerResult.data.customerId;

        await this.profileDAO.updateById(tenantProfile._id.toString(), {
          $set: {
            ['tenantInfo.paymentGatewayCustomers.platform']: customerId,
          },
        });
        await this.userCache.invalidateUserDetail(cuid, currentuser.uid).catch((err) => {
          this.log.warn({ err, cuid }, 'Cache invalidation failed after Stripe customer mapping');
        });
      }

      const currency = (lease.fees as any)?.currency ?? 'USD';

      let sessionPaymentMethodTypes: string[] | undefined;

      if (paymentMethodType === 'card') {
        // Card setup — always use ['card'] regardless of currency
        sessionPaymentMethodTypes = ['card'];
      } else {
        // Bank setup — map currency to bank debit type, fall back to cards for unsupported currencies
        const BANK_METHOD_BY_CURRENCY: Record<string, string> = {
          CAD: 'acss_debit',
          USD: 'us_bank_account',
          EUR: 'sepa_debit',
          GBP: 'bacs_debit',
        };
        const bankMethod = BANK_METHOD_BY_CURRENCY[currency.toUpperCase()];
        sessionPaymentMethodTypes = bankMethod ? [bankMethod] : undefined;
      }

      const sessionResult = await this.paymentGatewayService.createSetupCheckoutSession(
        IPaymentGatewayProvider.STRIPE,
        {
          customerId,
          successUrl: returnUrl,
          cancelUrl,
          currency: currency.toLowerCase(),
          paymentMethodTypes: sessionPaymentMethodTypes,
          metadata: { tenantId: currentuser.sub, cuid, setupType: paymentMethodType },
        }
      );

      if (!sessionResult.success || !sessionResult.data) {
        throw new BadRequestError({
          message: t('common.errors.operationFailed', { action: 'initiate payment setup' }),
        });
      }

      return {
        success: true,
        data: {
          requiresSetup: true,
          url: sessionResult.data.url,
          paymentMethod,
        },
      };
    } catch (error: any) {
      this.log.error({ error: error.message, cuid }, 'Error creating payment setup session');
      throw error;
    }
  }

  /**
   * A Paystack tenant's saved card, for display only: brand and last 4 digits. The authorization
   * code that can charge it never leaves the API.
   */
  private async getPaystackSavedCard(
    currentuser: ICurrentUser,
    subaccountCode: string
  ): Promise<{
    success: boolean;
    data: {
      hasPaymentMethod: boolean;
      provider: 'paystack';
      card: { hasCard: boolean; brand?: string; last4?: string };
    };
  }> {
    const tenantProfile = await this.profileDAO.findFirst(
      { user: new Types.ObjectId(currentuser.sub) },
      { select: '+tenantInfo.paystackCards' } as any
    );
    const cards = tenantProfile?.tenantInfo?.paystackCards;
    const card = readPaystackSavedCard(cards, subaccountCode);
    if (!card) {
      return {
        success: true,
        data: { hasPaymentMethod: false, provider: 'paystack', card: { hasCard: false } },
      };
    }
    return {
      success: true,
      data: {
        hasPaymentMethod: true,
        provider: 'paystack',
        card: { hasCard: true, brand: card.brand, last4: card.last4 },
      },
    };
  }

  /**
   * Return the tenant's saved payment method details for the PM's connected account.
   * Paystack: the saved card. Stripe: reads the profile's paymentMethods map, then fetches
   * human-readable details from Stripe.
   */
  async getPaymentMethod(
    cuid: string,
    currentuser: ICurrentUser
  ): Promise<{
    success: boolean;
    data: {
      hasPaymentMethod: boolean;
      // Lets the tenant screens show a Paystack saved card as a card, not a bank account
      provider: PaymentProcessorProvider;
      connectedAccountId?: string;
      paymentMethodId?: string;
      type?: string;
      bankName?: string;
      last4?: string;
      accountType?: string;
      card?: {
        hasCard: boolean;
        paymentMethodId?: string;
        brand?: string;
        last4?: string;
      };
    };
  }> {
    if (currentuser.client.role !== 'tenant') {
      throw new BadRequestError({ message: t('auth.errors.tenantOnlyViewPaymentMethods') });
    }

    const processor = await this.paymentProcessorDAO.findClientProcessor(cuid);
    if (!processor) {
      const provider = await this.paymentGatewayService.getProviderForClient(cuid, {
        processor: null,
      });
      return {
        success: true,
        data: {
          hasPaymentMethod: false,
          provider: toProcessorProvider(provider),
          card: { hasCard: false },
        },
      };
    }

    if (processor.provider === 'paystack') {
      return this.getPaystackSavedCard(currentuser, processor.accountId);
    }

    const tenantProfile = await this.profileDAO.findFirst({
      user: new Types.ObjectId(currentuser.sub),
    });
    if (!tenantProfile) {
      return {
        success: true,
        data: { hasPaymentMethod: false, provider: 'stripe', card: { hasCard: false } },
      };
    }

    const paymentMethodId = tenantProfile.tenantInfo?.paymentMethods?.get(processor.accountId);
    const cardPaymentMethodId = tenantProfile.tenantInfo?.cardPaymentMethods?.get(
      processor.accountId
    );

    // Fetch card details if a card is saved
    let cardInfo: { hasCard: boolean; paymentMethodId?: string; brand?: string; last4?: string } = {
      hasCard: false,
    };
    if (cardPaymentMethodId) {
      try {
        const cardResult = await this.paymentGatewayService.retrievePaymentMethod(
          IPaymentGatewayProvider.STRIPE,
          cardPaymentMethodId
        );
        cardInfo = {
          hasCard: true,
          paymentMethodId: cardPaymentMethodId,
          brand: cardResult.data?.bankName,
          last4: cardResult.data?.last4,
        };
      } catch {
        // Card may have been detached on Stripe side — treat as no card
        cardInfo = { hasCard: false };
      }
    }

    if (!paymentMethodId) {
      return {
        success: true,
        data: {
          hasPaymentMethod: false,
          provider: 'stripe',
          connectedAccountId: processor.accountId,
          card: cardInfo,
        },
      };
    }

    const pmResult = await this.paymentGatewayService.retrievePaymentMethod(
      IPaymentGatewayProvider.STRIPE,
      paymentMethodId
    );

    return {
      success: true,
      data: {
        hasPaymentMethod: true,
        provider: 'stripe',
        connectedAccountId: processor.accountId,
        paymentMethodId,
        type: pmResult.data?.type,
        bankName: pmResult.data?.bankName,
        last4: pmResult.data?.last4,
        accountType: pmResult.data?.accountType,
        card: cardInfo,
      },
    };
  }

  /**
   * Remove the tenant's saved payment method for the PM's connected account.
   * Enforces that at least one payment method must remain on file.
   */
  async removePaymentMethod(
    cuid: string,
    currentuser: ICurrentUser
  ): Promise<{ success: boolean; data: null }> {
    if (currentuser.client.role !== 'tenant') {
      throw new BadRequestError({ message: t('auth.errors.tenantOnlyRemovePaymentMethods') });
    }

    const processor = await this.paymentProcessorDAO.findClientProcessor(cuid);
    if (!processor) {
      throw new NotFoundError({
        message: t('common.errors.operationFailedContact', { action: 'process payment' }),
      });
    }
    if (processor.provider === 'paystack') {
      return this.removePaystackSavedCard(cuid, currentuser, processor.accountId);
    }

    const tenantProfile = await this.profileDAO.findFirst({
      user: new Types.ObjectId(currentuser.sub),
    });
    if (!tenantProfile || !tenantProfile.tenantInfo?.paymentMethods) {
      throw new NotFoundError({ message: t('auth.errors.noPaymentMethodOnFile') });
    }

    const paymentMethods = tenantProfile.tenantInfo.paymentMethods;
    if (paymentMethods.size <= 1) {
      throw new BadRequestError({
        message: t('auth.errors.mustKeepOnePaymentMethod'),
      });
    }

    const paymentMethodId = paymentMethods.get(processor.accountId);
    if (!paymentMethodId) {
      throw new NotFoundError({ message: t('auth.errors.noPaymentMethodForManager') });
    }

    // Remove from profile
    await this.profileDAO.update(
      { user: new Types.ObjectId(currentuser.sub) },
      { $unset: { [`tenantInfo.paymentMethods.${processor.accountId}`]: '' } }
    );
    await this.userCache.invalidateUserDetail(cuid, currentuser.uid).catch((err) => {
      this.log.warn({ err, cuid }, 'Cache invalidation failed after payment method removal');
    });

    this.log.info(
      { tenantId: currentuser.sub, cuid, paymentMethodId },
      'Tenant payment method removed'
    );

    return { success: true, data: null };
  }

  /**
   * Removes a Paystack tenant's saved card, which stops automatic payments until they pay by card
   * again (that card is then saved). The card is removed here even if Paystack can't be reached:
   * the app never charges a card it no longer has, and deactivating it at Paystack is cleanup.
   */
  private async removePaystackSavedCard(
    cuid: string,
    currentuser: ICurrentUser,
    subaccountCode: string
  ): Promise<{ success: boolean; data: null }> {
    const tenantProfile = await this.profileDAO.findFirst(
      { user: new Types.ObjectId(currentuser.sub) },
      { select: '+tenantInfo.paystackCards' } as any
    );
    const card = readPaystackSavedCard(tenantProfile?.tenantInfo?.paystackCards, subaccountCode);
    if (!card) {
      throw new NotFoundError({ message: t('auth.errors.noPaymentMethodOnFile') });
    }

    await this.paystackService.deactivateAuthorization(card.authorizationCode).catch((error) => {
      this.log.warn({ error, cuid }, 'Could not deactivate the card at Paystack; removed locally');
    });
    await this.profileDAO.update(
      { user: new Types.ObjectId(currentuser.sub) },
      { $unset: { [`tenantInfo.paystackCards.${subaccountCode}`]: '' } }
    );
    await this.userCache.invalidateUserDetail(cuid, currentuser.uid).catch((err) => {
      this.log.warn({ err, cuid }, 'Cache invalidation failed after saved card removal');
    });

    this.log.info({ tenantId: currentuser.sub, cuid, last4: card.last4 }, 'Saved card removed');
    return { success: true, data: null };
  }

  /**
   * Charge the tenant's first month rent (pro-rated + security deposit) immediately
   * after they complete bank account setup during onboarding.
   * Delegates entirely to createRentPayment which auto-detects isFirstPayment
   * and applies pro-ration + deposit bundling.
   */
  async chargeFirstPayment(
    cuid: string,
    currentUser: ICurrentUser
  ): Promise<
    ISuccessReturnData<{
      skipped: boolean;
      reason?: string;
      pytuid?: string;
      baseAmount?: number;
      currency?: string;
    }>
  > {
    if (currentUser.client.role !== 'tenant') {
      throw new BadRequestError({ message: t('auth.errors.tenantOnlyFirstPayment') });
    }

    const lease = await this.leaseDAO.getActiveLeaseByTenant(cuid, currentUser.sub);
    if (!lease) {
      return { success: true, data: { skipped: true, reason: 'no_active_lease' } };
    }

    // Guard against double-charging: check for any existing payments on this lease
    const existing = await this.paymentService.listPayments(cuid, {
      luid: lease.luid,
      limit: 1,
    });
    if (existing.data && existing.data.items && existing.data.items.length > 0) {
      return { success: true, data: { skipped: true, reason: 'already_charged' } };
    }

    const paymentFormData: IPaymentFormData = {
      paymentType: PaymentRecordType.RENT,
      leaseId: lease.luid,
      tenantId: currentUser.sub,
      dueDate: new Date(lease.duration.startDate),
    };

    const result = await this.paymentService.createRentPayment(cuid, paymentFormData);
    const payment = result.data;

    return {
      success: true,
      data: {
        skipped: false,
        pytuid: payment?.pytuid,
        baseAmount: payment?.baseAmount,
        currency: (lease.fees as any)?.currency ?? 'usd',
      },
    };
  }

  registerEventListeners(): void {
    this.emitterService.on(EventTypes.USER_DISCONNECTED, this.handleUserDisconnected.bind(this));
  }

  private handleUserDisconnected = async (payload: UserDisconnectedPayload): Promise<void> => {
    try {
      const { userId, cuid } = payload;
      await this.authCache.invalidateUserSession(userId, cuid);
      this.log.info({ userId, cuid }, 'Session invalidated for disconnected user');
    } catch (error: any) {
      this.log.error(
        { error: error.message, payload },
        'Failed to invalidate session for disconnected user'
      );
    }
  };
}
