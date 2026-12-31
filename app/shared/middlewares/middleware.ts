import bunyan from 'bunyan';
import { container } from '@di/index';
import { t } from '@shared/languages';
import { UAParser } from 'ua-parser-js';
import ProfileDAO from '@dao/profileDAO';
import { LeaseDAO } from '@dao/leaseDAO';
import { PropertyDAO } from '@dao/propertyDAO';
import { AuthCache } from '@caching/auth.cache';
import { ClamScannerService, envVariables } from '@shared/config';
export { preventTenantConflict } from '@utils/helpers';
import { NextFunction, Response, Request } from 'express';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { subscriptionPlanConfig } from '@services/subscription';
import { LanguageService } from '@shared/languages/language.service';
import { ITenantFeatureSettings } from '@interfaces/client.interface';
import { ROLE_GROUPS, ROLES } from '@shared/constants/roles.constants';
import { getStaffGrantSet } from '@services/permission/permissionGrants';
import { PermissionService } from '@services/permission/permission.service';
import {
  extractMulterFiles,
  generateShortUID,
  JWT_KEY_NAMES,
  createLogger,
  getClientIp,
} from '@utils/index';
import {
  RateLimitOptions,
  IPermissionCheck,
  RequestSource,
  AppRequest,
  TokenType,
} from '@interfaces/utils.interface';
import {
  EventEmitterService,
  SubscriptionService,
  FeatureFlagService,
  AuthTokenService,
  DiskStorage,
} from '@services/index';
import {
  ServiceUnavailableError,
  InvalidRequestError,
  UnauthorizedError,
  BadRequestError,
  ForbiddenError,
} from '@shared/customErrors';
import {
  ISubscriptionEntitlements,
  ISubscriptionStatus,
  PermissionResource,
  PermissionAction,
  PermissionScope,
  ICurrentUser,
  EventTypes,
} from '@interfaces/index';

import { rateLimiterFactory } from './rateLimiterFactory';

interface DIServices {
  subscriptionService: SubscriptionService;
  permissionService: PermissionService;
  emitterService: EventEmitterService;
  tokenService: AuthTokenService;
  profileDAO: ProfileDAO;
  authCache: AuthCache;
}

interface PermissionCheck {
  resource: PermissionResource | string;
  action: PermissionAction | string;
}
const logger = createLogger('MiddlewareLogger');

export const scopedMiddleware = (req: Request, res: Response, next: NextFunction) => {
  const scope = container.createScope();
  req.container = scope;

  // clean up on request finish
  res.on('finish', () => {
    if (req.container && typeof req.container.dispose === 'function') {
      req.container.dispose();
    }
  });
  // cleanup on error
  res.on('error', () => {
    if (req.container && typeof req.container.dispose === 'function') {
      req.container.dispose();
    }
  });

  next();
};

export const isAuthenticated = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { tokenService, profileDAO, authCache, permissionService }: DIServices =
      req.container.cradle;
    const token = tokenService.extractTokenFromRequest(req);

    if (!token) {
      return next(new UnauthorizedError({ message: 'Invalid authentication token' }));
    }

    const payload = await tokenService.verifyJwtToken(
      JWT_KEY_NAMES.ACCESS_TOKEN as TokenType,
      token as string
    );
    if (!payload.success || !payload.data?.sub) {
      return next(new UnauthorizedError({ message: 'Invalid authentication token' }));
    }

    const currentUserResp = await authCache.getCurrentUser(
      payload.data?.sub as string,
      payload.data.cuid
    );
    if (!currentUserResp.success) {
      logger.error('User not found in cache, fetching from database...');
      const _currentuser = await profileDAO.generateCurrentUserInfo(
        payload.data?.sub as string,
        payload.data.cuid
      );
      if (_currentuser) {
        if (_currentuser.client?.cuid !== payload.data.cuid) {
          return next(new UnauthorizedError({ message: 'Session context mismatch.' }));
        }
        if (_currentuser.subscription?.plan?.name) {
          const planConfig = subscriptionPlanConfig.getConfig(_currentuser.subscription.plan.name);
          if (planConfig) _currentuser.subscription.entitlements = planConfig.features;
        }
        await authCache.saveCurrentUser(_currentuser);
        req.context.currentuser = _currentuser;
      }
    }

    if (currentUserResp.success && !req.context.currentuser) {
      req.context.currentuser = currentUserResp.data as ICurrentUser;
    }

    if (req.context.currentuser) {
      const activeConnection = req.context.currentuser.clients.find(
        (c: any) => c.cuid === req.context.currentuser!.client.cuid
      );

      if (!activeConnection || !activeConnection.isConnected) {
        const isVendor = activeConnection?.roles?.includes('vendor');
        const isVendorPayoutRoute = /\/vendor[s]?\/[^/]+\/payout/.test(req.path);
        const isCurrentUserRoute = /\/auth\/[^/]+\/me$/.test(req.path);
        if (isVendor && (isVendorPayoutRoute || isCurrentUserRoute)) {
          // Disconnected vendors retain access to payout routes and their own user context
        } else {
          return next(new UnauthorizedError({ message: 'User connection inactive' }));
        }
      }

      if (permissionService) {
        req.context.currentuser = await permissionService.populateUserPermissions(
          req.context.currentuser
        );
      }

      // When a client account has been closed (suspension.isActive), block all requests
      // except identity/exit routes so the frontend can display the "account closed" screen
      // and allow the user to switch accounts or log out.
      if (req.context.currentuser?.client?.suspension?.isActive) {
        const path = req.originalUrl.split('?')[0];
        const isIdentityOrExitRoute =
          path.endsWith('/me') ||
          path.endsWith('/logout') ||
          path.endsWith('/switch_client_account') ||
          /\/notifications(\/|$)/.test(path);
        if (!isIdentityOrExitRoute) {
          return next(
            new ForbiddenError({
              message:
                'This account has been closed. Please contact support or switch to another account.',
            })
          );
        }
      }

      // When a PM disables the tenant portal, ALL access is blocked — this is a hard suspension,
      // not read-only mode. Disconnected/former tenants (isConnected === false) are handled
      // separately in requireActiveTenant() and retain read-only access to their history.
      // Exception: /me and /logout are always allowed so the frontend can load the user's
      // identity, display the "portal suspended" screen, and let the tenant log out cleanly.
      const portalRole = req.context.currentuser?.client?.role;
      if (portalRole === ROLES.TENANT || portalRole === ROLES.OWNER) {
        const tenantFeatures = req.context.currentuser.client?.tenantFeatures;
        const isPortalSuspended = tenantFeatures?.tenantPortalActive === false;
        const isIdentityOrExitRoute =
          req.originalUrl.endsWith('/me') ||
          req.originalUrl.includes('/logout') ||
          req.originalUrl.includes('/notifications');
        if (isPortalSuspended && !isIdentityOrExitRoute) {
          return next(
            new ForbiddenError({
              message: 'Tenant portal access has been disabled by your property manager.',
            })
          );
        }
      }
    }

    // contextbuilder is called here so params and query are available in the context
    contextBuilder(req, res, next);
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      if (req.originalUrl === '/api/v1/auth/refresh_token') {
        return next();
      }
      return next(new UnauthorizedError({ message: 'Session expired.' }));
    }
    logger.error(error);
    return next(new UnauthorizedError());
  }
};

export const diskUpload =
  (fieldNames: string[]) => async (req: Request, res: Response, next: NextFunction) => {
    const { diskStorage }: { diskStorage: DiskStorage } = req.container.cradle;

    // Safety net: once the response is done, remove this request's files from uploads/.
    // Handlers that use them (S3 upload, CSV import) already delete them and every handler
    // awaits its file work before responding, so this only catches files nobody consumed —
    // e.g. a request that succeeded without needing them.
    res.once('close', () => {
      if (!req.files) return;
      const leftoverPaths = extractMulterFiles(req.files).map((file) => file.path);
      diskStorage.deleteFiles(leftoverPaths).catch((error) => {
        logger.warn({ error }, 'Could not remove leftover uploaded files');
      });
    });

    const uploadMiddleware = diskStorage.uploadMiddleware(fieldNames);
    uploadMiddleware(req, res, (err: any) => {
      if (err) {
        logger.error('❌ [ERROR] diskUpload middleware failed:', err);
        return next(err);
      }
      diskStorage.validateMagicBytes()(req, res, next);
    });
  };

/**
 * Collects the request's uploaded files into req.scannedFiles. These files go on to S3 (or, for
 * CSV imports, to the worker), and the worker virus-scans them there in the background when
 * ClamAV is on (see MediaUploadService / withCsvFile), so the request never waits on a scan.
 */
export const scanFile = async (req: Request, _res: Response, next: NextFunction) => {
  const files = req.files;
  if (!files) {
    return next();
  }
  if (!req.context.currentuser) {
    return next(new UnauthorizedError({ message: 'Unauthorized action.' }));
  }

  (req as AppRequest).scannedFiles = extractMulterFiles(files, req.context.currentuser.sub);
  return next();
};

/**
 * Scans uploads before the handler runs, for files that never reach S3 or the worker (AI receipt
 * and invoice scans, the property-unit CSV import). With ClamAV on, a scanner that can't be
 * reached gets a 503 — the file is never let through unscanned.
 */
export const scanFileNow = async (req: Request, _res: Response, next: NextFunction) => {
  const logger = createLogger('ScanFileMiddleware');
  const { emitterService }: { emitterService: EventEmitterService } = req.container.cradle;

  const files = req.files;
  if (!files) {
    return next();
  }

  const _files = extractMulterFiles(files, req.context.currentuser?.sub);
  if (!req.context.currentuser) {
    return next(new UnauthorizedError({ message: 'Unauthorized action.' }));
  }
  const deleteUploadedFiles = () =>
    emitterService.emit(
      EventTypes.DELETE_LOCAL_ASSET,
      _files.map((file) => file.filename)
    );

  const clamScanner: ClamScannerService = req.container.resolve('clamScanner');
  if (!(await clamScanner.ensureReady())) {
    logger.error(
      { userId: req.context.currentuser.sub, fileCount: _files.length },
      'ClamAV scanner unavailable - upload refused'
    );
    deleteUploadedFiles();
    return next(new ServiceUnavailableError({ message: t('fileUpload.errors.scanUnavailable') }));
  }

  try {
    const foundViruses: { fileName: string; viruses: string[]; createdAt: string }[] = [];
    const validFiles = [];

    for (const file of _files) {
      const { isInfected, viruses } = await clamScanner.scanFile(file.path);
      if (isInfected) {
        foundViruses.push({
          viruses,
          fileName: file.filename,
          createdAt: new Date().toISOString(),
        });
      } else {
        validFiles.push(file);
      }
    }

    if (foundViruses.length > 0) {
      deleteUploadedFiles();
      logger.error({ viruses: foundViruses }, 'File upload rejected: Viruses detected');
      return next(new InvalidRequestError({ message: 'Error processing uploaded files.' }));
    }

    (req as AppRequest).scannedFiles = validFiles;
    return next();
  } catch (error) {
    logger.error({ error }, 'Error during file virus scanning');
    deleteUploadedFiles();
    next(new InvalidRequestError({ message: 'Error processing uploaded files.' }));
  }
};

/**
 * rate limiter middleware - blocks requests after max limit is reached
 * @param options - rate limiting options
 */
export const createRateLimit = (options: Partial<RateLimitOptions> = {}) => {
  return rateLimiterFactory.getRateLimiter(options);
};

/**
 * speed limiter middleware - adds delays after threshold is reached
 * @param options - speed limiting options
 */
export const createSpeedLimit = (options: Partial<RateLimitOptions> = {}) => {
  return rateLimiterFactory.getSpeedLimiter(options);
};

export const basicLimiter = (options: Partial<RateLimitOptions> = {}) => {
  return rateLimiterFactory.getBasicLimiter(options);
};

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/**
 * Stops bots on public forms (signup, resend activation, forgot password) with Cloudflare
 * Turnstile. The browser sends its token in the `x-captcha-token` header.
 * Off when no secret is configured. If Cloudflare itself can't be reached the request is let
 * through and logged, so an outage on their side never blocks real signups.
 */
export const verifyCaptcha = async (req: Request, _res: Response, next: NextFunction) => {
  const secret = envVariables.CAPTCHA.TURNSTILE_SECRET_KEY;
  if (!secret) return next();

  const token = req.get('x-captcha-token');
  if (!token) {
    return next(new BadRequestError({ message: t('auth.errors.captchaFailed') }));
  }

  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      body: new URLSearchParams({ secret, response: token, remoteip: getClientIp(req) }),
      signal: AbortSignal.timeout(5000),
    });
    const result = (await response.json()) as { success: boolean };
    if (!result.success) {
      return next(new BadRequestError({ message: t('auth.errors.captchaFailed') }));
    }
    return next();
  } catch (error) {
    logger.warn({ error, url: req.originalUrl }, 'Captcha check unavailable, request allowed');
    return next();
  }
};

export const requestLogger =
  (logger: bunyan) => (req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime();

    res.on('finish', () => {
      const [s, ns] = process.hrtime(start);
      const timestamp = new Date().toISOString();
      const duration = (s * 1000 + ns / 1e6).toFixed(2);
      const clientInfo = {
        ip: getClientIp(req),
        userAgent: req.get('user-agent'),
        referer: req.get('referer') || '-',
      };
      const responseObject = {
        requestId: (req as any).context?.requestId,
        method: req.method,
        url: req.originalUrl,
        statusCode: res.statusCode,
        duration: `${duration}ms`,
        timestamp,
        ...clientInfo,
      };
      if (res.statusCode >= 400) {
        logger.error(
          responseObject,
          `${req.method} --> ${req.originalUrl} --> ${res.statusCode} --> ${duration}ms`
        );
      } else if (res.statusCode >= 300) {
        logger.warn(
          // responseObject,
          `${req.method} --> ${req.originalUrl} --> ${res.statusCode} --> ${duration}ms`
        );
      } else if (res.statusCode >= 200) {
        logger.trace(
          // responseObject,
          `${req.method} --> ${req.originalUrl} --> ${res.statusCode} --> ${duration}ms`
        );
      } else {
        logger.debug(
          responseObject,
          `${req.method} --> ${req.originalUrl} --> ${res.statusCode} --> ${duration}ms`
        );
      }
    });

    next();
  };

/**
 * Middleware to detect and set language based on request headers or query params
 */
export const detectLanguage = async (req: Request, _res: Response, next: NextFunction) => {
  const { languageService }: { languageService: LanguageService } = req.container.cradle;

  const language =
    (req.query.lang as string) ||
    req.headers['accept-language']?.split(',')[0]?.split('-')[0] ||
    'en';

  const supportedLanguages = languageService.getAvailableLanguages();
  const selectedLanguage = supportedLanguages.includes(language) ? language : 'en';

  await languageService.setLanguage(selectedLanguage);

  req.context.langSetting = {
    lang: selectedLanguage,
    t: (key: string, params?: Record<string, string | number>) => {
      return languageService.t(key, params);
    },
  };

  next();
};

/**
 * set language from user preferences (after authentication)
 * order of choice: user.preferences.lang > client.settings.lang > profile.settings.lang > request.lang > default
 * Automatically skips if no authenticated user (for public routes)
 */
export const setUserLanguage = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const { languageService }: { languageService: LanguageService } = req.container.cradle;
    const currentUser = req.context?.currentuser;

    if (!currentUser) {
      return next();
    }

    let userLanguage = req.context?.langSetting?.lang || 'en';

    if (currentUser.preferences?.lang) {
      userLanguage = currentUser.preferences.lang;
    }

    const supportedLanguages = languageService.getAvailableLanguages();
    const selectedLanguage = supportedLanguages.includes(userLanguage) ? userLanguage : 'en';

    await languageService.setLanguage(selectedLanguage);

    req.context.langSetting = {
      lang: selectedLanguage,
      t: (key: string, params?: Record<string, string | number>) => {
        return languageService.t(key, params);
      },
    };

    next();
  } catch (error) {
    logger.error('Error in setUserLanguage middleware:', error);
    next();
  }
};

/**
 * Attach lightweight subscription access control to request context
 * Runs after isAuthenticated, provides feature flags and payment status
 * All users (owner, staff, vendors, tenants) get the client's subscription
 */
async function loadEntitlements(req: Request): Promise<void> {
  if (req.context?.entitlements) return;

  const currentUser = req.context?.currentuser;
  if (!currentUser || !currentUser.client?.cuid) return;

  const { subscriptionService }: DIServices = req.container.cradle;
  if (!subscriptionService) return;

  const cuid = currentUser.client.cuid;
  const userRole = currentUser.client.role;
  const result = await subscriptionService.getSubscriptionEntitlements(cuid, userRole);
  if (result.success && result.data) {
    req.context.entitlements = result.data;
  }
}

export const subscriptionEntitlements = async (
  req: Request,
  _res: Response,
  next: NextFunction
) => {
  try {
    await loadEntitlements(req);
    next();
  } catch (error) {
    logger.error('Error in subscriptionEntitlements middleware:', error);
    next(
      new ServiceUnavailableError({
        message: 'Subscription service is temporarily unavailable. Please try again.',
      })
    );
  }
};

export const contextBuilder = (req: Request, res: Response, next: NextFunction) => {
  try {
    const sourceHeader = req.header('X-Request-Source') || RequestSource.UNKNOWN;
    const source = Object.values(RequestSource).includes(sourceHeader as RequestSource)
      ? (sourceHeader as RequestSource)
      : RequestSource.UNKNOWN;

    const rawRequestId = req.headers['x-request-id'];
    const requestId =
      (Array.isArray(rawRequestId) ? rawRequestId[0] : rawRequestId) || generateShortUID(12);
    res.setHeader('X-Request-ID', requestId);

    const uaParser = new UAParser(req.headers['user-agent'] as string);
    const uaResult = uaParser.getResult();
    req.context = {
      timestamp: new Date(),
      requestId,
      source,
      ip: getClientIp(req),
      userAgent: {
        raw: (req.headers['user-agent'] as string) || '',
        browser: uaResult.browser.name,
        version: uaResult.browser.version,
        os: uaResult.os.name,
        isMobile: /mobile|android|iphone/i.test((req.headers['user-agent'] as string) || ''),
        isBot: /bot|crawler|spider|scraper/i.test((req.headers['user-agent'] as string) || ''),
      },
      request: {
        path: req.path,
        method: req.method,
        get params() {
          return req.params;
        },
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        set params(_value: Record<string, any>) {
          // no-op: getter always returns the live req.params
        },
        url: req.originalUrl,
        query: req.query as Record<string, any>,
      },
      currentuser: req.context?.currentuser || null,
      timing: {
        startTime: Date.now(),
      },
      langSetting: req.context?.langSetting || {
        lang: 'en',
        t: undefined,
      },
      service: {
        env: process.env.NODE_ENV || 'development',
      },
    };
    next();
  } catch (error) {
    logger.error('Error in context middleware:', error);
    next(error);
  }
};

/**
 * Common validation helper - checks user auth and connection status
 * Returns validated user or throws error
 */
const validateUserAndConnection = (req: Request, next: NextFunction): ICurrentUser | null => {
  const { currentuser } = req.context;

  if (!currentuser) {
    next(new UnauthorizedError({ message: t('common.errors.unauthorized') }));
    return null;
  }

  // Check if user's connection to active client is still active
  const activeConnection = currentuser.clients.find((c: any) => c.cuid === currentuser.client.cuid);
  if (!activeConnection?.isConnected) {
    next(new UnauthorizedError({ message: t('auth.errors.connectionInactive') }));
    return null;
  }

  return currentuser;
};

/**
 * Checks whether the role holds \`<action>:mine\` on the resource. Used as an opt-in fallback
 * for roles that only hold the \`:mine\` grant (e.g. manager on property create) — there is no
 * existing record to check ownership against yet, so holding the grant is enough.
 */
async function hasMineScopeGrant(
  currentuser: ICurrentUser,
  resource: PermissionResource | string,
  action: PermissionAction | string,
  permissionService: PermissionService
) {
  return permissionService.checkPermission({
    role: currentuser.client.role,
    resource: resource as PermissionResource,
    action: action as string,
    scope: PermissionScope.MINE,
    department: currentuser.employeeInfo?.department,
    context: { clientId: currentuser.client.cuid, userId: currentuser.sub },
  });
}

export const requirePermission = (
  resource: PermissionResource | string,
  action: PermissionAction | string,
  allowMineFallback?: boolean
) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const currentuser = validateUserAndConnection(req, next);
      if (!currentuser) return;

      // Check client context for client-specific resources
      const clientId = req.params.clientId || req.params.cuid;
      if (clientId && currentuser.client.cuid !== clientId) {
        logger.error('Client ID mismatch: ', { clientId, userClientId: currentuser.client.cuid });
        return next(new ForbiddenError({ message: t('auth.errors.clientAccessDenied') }));
      }

      // For CLIENT resource actions, ensure user has appropriate role
      if (resource === PermissionResource.CLIENT) {
        const restrictedRoles = ROLE_GROUPS.EXTERNAL_ROLES;
        if (restrictedRoles.includes(currentuser.client.role as any)) {
          logger.error('Insufficient role for CLIENT resource:', {
            role: currentuser.client.role,
            resource,
            action,
          });
          return next(new ForbiddenError({ message: t('auth.errors.insufficientRole') }));
        }
      }

      const { permissionService }: { permissionService: PermissionService } = req.container.cradle;
      let hasPermission = await permissionService.checkUserPermission(
        currentuser,
        resource as PermissionResource,
        action as string
      );

      if (!hasPermission.granted && allowMineFallback) {
        hasPermission = await hasMineScopeGrant(currentuser, resource, action, permissionService);
      }

      if (!hasPermission.granted) {
        logger.warn('Permission denied:', {
          userId: currentuser.sub,
          resource,
          action,
          reason: hasPermission.reason,
        });
        return next(
          new ForbiddenError({
            message: t('common.errors.insufficientPermissions', {
              resource,
              action,
              reason: hasPermission.reason || '',
            }),
          })
        );
      }

      next();
    } catch (error) {
      logger.error('Error in requirePermission middleware:', error);
      return next(new ForbiddenError({ message: t('auth.errors.permissionCheckFailed') }));
    }
  };
};

/**
 * Restrict access to primary vendor users. With `matchParam`, the route param must also be the
 * caller's own vuid (resolved server-side), so a primary vendor can't act on another vendor's records.
 */
export const requirePrimaryVendor = ({ matchParam }: { matchParam?: 'vuid' } = {}) => {
  return (req: Request, _res: Response, next: NextFunction) => {
    const vendorInfo = req.context?.currentuser?.vendorInfo;
    let reason: string | undefined;
    if (!vendorInfo?.isPrimaryVendor) {
      reason = 'Only primary vendor account holders can manage payout settings';
    } else if (matchParam && (!vendorInfo.vuid || vendorInfo.vuid !== req.params[matchParam])) {
      reason = t('vendor.errors.notOwnPayoutAccount');
    }
    if (reason) {
      return next(
        new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            resource: 'payout',
            action: 'manage',
            reason,
          }),
        })
      );
    }
    next();
  };
};

/**
 * Check if the current user's subscription entitles them to a specific feature.
 * Requires `subscriptionEntitlements` middleware to have run first.
 */
export const requireFeature = (featureName: keyof ISubscriptionEntitlements['entitlements']) => {
  return (req: Request, _res: Response, next: NextFunction) => {
    const entitlements = req.context?.entitlements?.entitlements;
    if (!entitlements) {
      return next(new ForbiddenError({ message: t('auth.errors.entitlementsUnavailable') }));
    }
    if (!entitlements[featureName]) {
      return next(new ForbiddenError({ message: t('auth.errors.featureNotEntitled') }));
    }
    next();
  };
};

/**
 * Blocks requests when the client's subscription is not in an active state.
 * Requires `subscriptionEntitlements` middleware to have run first.
 * Fails open (allows request) when entitlements could not be loaded, so a
 * subscription service outage does not break the application.
 */
export const requireActiveSubscription = async (
  req: Request,
  _res: Response,
  next: NextFunction
) => {
  // Tenants, owners and vendors are not gated by PM subscription status — they have
  // their own access controlled by lease/connection status, not the PM's SaaS bill.
  const role = req.context?.currentuser?.client?.role;
  if (ROLE_GROUPS.EXTERNAL_ROLES.includes(role as any)) {
    return next();
  }

  // Load entitlements if not already set by subscriptionEntitlements middleware
  await loadEntitlements(req);

  const entitlements = req.context?.entitlements;
  if (!entitlements) {
    return next(
      new ServiceUnavailableError({
        message: 'Unable to verify subscription status. Please try again.',
      })
    );
  }
  const { status } = entitlements.plan;
  if (status === ISubscriptionStatus.PENDING_PAYMENT) {
    return next(
      new ForbiddenError({
        message: 'Complete your payment to activate your subscription and access this feature.',
      })
    );
  }
  if (status === ISubscriptionStatus.INACTIVE) {
    return next(new ForbiddenError({ message: t('auth.errors.subscriptionInactive') }));
  }
  // PAST_DUE is allowed through — grace period is active, banner shown on frontend
  next();
};

/**
 * Blocks access when the client account is suspended.
 * Must run after isAuthenticated. Do NOT apply to auth routes.
 */
export const requireNotSuspended = (req: Request, _res: Response, next: NextFunction) => {
  const currentuser = validateUserAndConnection(req, next);
  if (!currentuser) return;

  if (currentuser.client.suspension?.isActive) {
    return next(
      new ForbiddenError({ message: 'This account has been suspended. Please contact support.' })
    );
  }

  next();
};

/**
 * Ensures the client account is verified before allowing business-critical actions.
 * Must run after isAuthenticated.
 */
export const requireVerifiedClient = (req: Request, _res: Response, next: NextFunction) => {
  const currentuser = validateUserAndConnection(req, next);
  if (!currentuser) return;

  if (!currentuser.client.isVerified) {
    return next(new ForbiddenError({ message: t('auth.errors.clientNotVerified') }));
  }

  next();
};

/**
 * this check if user has any of the specified permissions (OR logic)
 */
export const requireAnyPermission = (permissions: PermissionCheck[]) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const currentuser = validateUserAndConnection(req, next);
      if (!currentuser) return; // Error already handled

      const { permissionService }: { permissionService: PermissionService } = req.container.cradle;

      // Check if user has any of the specified permissions
      for (const permission of permissions) {
        const result = await permissionService.checkUserPermission(
          currentuser,
          permission.resource as PermissionResource,
          permission.action as string
        );
        if (result.granted) {
          return next(); // Found a valid permission, allow access
        }
      }

      // No valid permissions found
      return next(new ForbiddenError({ message: t('common.errors.insufficientPermissions') }));
    } catch (error) {
      logger.error('Error in requireAnyPermission middleware:', error);
      return next(new ForbiddenError({ message: t('auth.errors.permissionCheckFailed') }));
    }
  };
};

/**
 * this check if user has all specified permissions (AND logic)
 */
export const requireAllPermissions = (permissions: PermissionCheck[]) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const currentuser = validateUserAndConnection(req, next);
      if (!currentuser) return; // Error already handled

      const { permissionService }: { permissionService: PermissionService } = req.container.cradle;

      // Check that user has ALL specified permissions
      for (const permission of permissions) {
        const result = await permissionService.checkUserPermission(
          currentuser,
          permission.resource as PermissionResource,
          permission.action as string
        );
        if (!result.granted) {
          return next(
            new ForbiddenError({
              message: t('common.errors.insufficientPermissions', {
                resource: permission.resource,
                action: permission.action,
              }),
            })
          );
        }
      }

      next();
    } catch (error) {
      logger.error('Error in requireAllPermissions middleware:', error);
      return next(new ForbiddenError({ message: t('auth.errors.permissionCheckFailed') }));
    }
  };
};

/**
 * this check if user can manage other users (admin or manager with appropriate permissions)
 */
export const requireUserManagement = () => {
  return requireAnyPermission([
    { resource: PermissionResource.USER, action: PermissionAction.ASSIGN_ROLES },
    { resource: PermissionResource.CLIENT, action: PermissionAction.MANAGE_USERS },
  ]);
};

interface IResourceContext {
  assignedUsers?: string[];
  resourceId?: string;
  ownerId?: string;
}

/**
 * Enhanced permission middleware with resource context validation.
 * Ownership (ownerId/assignedUsers) must come from the server — the URL or a database lookup —
 * never from the request body, or any caller could claim ownership and pass a MINE check.
 */
export const requirePermissionWithContext = (
  resource: PermissionResource | string,
  action: PermissionAction | string,
  contextExtractor?: (req: Request) => IResourceContext | Promise<IResourceContext>
) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const currentuser = validateUserAndConnection(req, next);
      if (!currentuser) return;

      // Check client context for client-specific resources
      const clientId = req.params.clientId || req.params.cuid;
      if (clientId && currentuser.client.cuid !== clientId) {
        return next(new ForbiddenError({ message: t('auth.errors.clientAccessDenied') }));
      }

      // Extract resource context if provided
      let context: Record<string, any> = {};
      let scope: PermissionScope | undefined;
      if (contextExtractor) {
        try {
          const extractedContext = await contextExtractor(req);
          // Auto-determine scope: if ownerId matches the current user, use MINE scope
          const ownerId = extractedContext?.ownerId;
          const isOwner = ownerId
            ? ownerId === currentuser.uid || ownerId === currentuser.sub
            : false;
          if (ownerId) {
            scope = isOwner ? PermissionScope.MINE : PermissionScope.ANY;
          }
          context = {
            clientId: currentuser.client.cuid,
            userId: currentuser.sub,
            // When ownership is confirmed via uid or sub, normalize resourceOwnerId to sub
            // so validateMineScope's resourceOwnerId === userId comparison always works
            // regardless of which identifier type (uid hash vs ObjectId) was in the URL param.
            resourceOwnerId: isOwner ? currentuser.sub : extractedContext?.ownerId,
            ...extractedContext,
          };
        } catch (error) {
          logger.warn('Error extracting resource context:', error);
        }
      }

      const { permissionService }: { permissionService: PermissionService } = req.container.cradle;

      // No ownership to go on: staff are checked against the scope their department holds
      // (maintenance holds :assigned). Writes only fall back when the record's assignees are known.
      if (!scope) {
        scope = permissionService.resolveStaffScope(currentuser, resource, action, {
          assignmentVerifiable:
            Array.isArray(context.assignedUsers) && context.assignedUsers.length > 0,
        });
      }

      // Use enhanced permission check with context
      const permissionCheck: { department?: string } & IPermissionCheck = {
        role: currentuser.client.role,
        department: currentuser.employeeInfo?.department,
        resource: resource as PermissionResource,
        action: action as string,
        scope: scope ?? PermissionScope.ANY,
        context: {
          clientId: currentuser.client.cuid,
          userId: currentuser.sub,
          ...context,
        } as any,
      };

      const hasPermission = await permissionService.checkPermission(permissionCheck);

      if (!hasPermission.granted) {
        return next(
          new ForbiddenError({
            message: t('common.errors.insufficientPermissions', {
              resource,
              action,
              reason: hasPermission.reason || '',
            }),
          })
        );
      }

      next();
    } catch (error) {
      logger.error('Error in requirePermissionWithContext middleware:', error);
      return next(new ForbiddenError({ message: t('auth.errors.permissionCheckFailed') }));
    }
  };
};

/**
 * Property-specific middleware. Ownership comes from the stored property (scoped to the
 * client in the URL): the property's manager owns it, so a manager with `create:mine`
 * can add units to the properties they manage and nowhere else.
 */
export const requirePropertyPermission = (action: PermissionAction | string) => {
  return requirePermissionWithContext(PermissionResource.PROPERTY, action, async (req: Request) => {
    const pid = req.params.propertyId || req.params.pid;
    const cuid = req.params.cuid;
    if (!pid || !cuid) return { resourceId: pid };

    const { propertyDAO, permissionService } = (req as AppRequest).container.cradle as {
      permissionService: PermissionService;
      propertyDAO: PropertyDAO;
    };
    const currentuser = (req as AppRequest).context.currentuser!;
    // :any covers every property, so the ownership/assignment lookup can't change the outcome
    const { granted: holdsAnyScope } = await permissionService.checkPermission({
      role: currentuser.client.role,
      department: currentuser.employeeInfo?.department,
      resource: PermissionResource.PROPERTY,
      action: action as string,
      scope: PermissionScope.ANY,
      context: { clientId: currentuser.client.cuid, userId: currentuser.sub },
    });
    if (holdsAnyScope) return { resourceId: pid };

    const property = await propertyDAO.findFirst(
      { pid, cuid, deletedAt: null },
      { projection: { managedBy: 1, assignedStaff: 1 } }
    );
    const managedBy = property?.managedBy?.toString();
    const assignedUsers = (property?.assignedStaff ?? []).map((staffId) => staffId.toString());

    // Staff grants are scoped by assignment (:assigned), and the staff member managing the
    // property counts as assigned. An ownerId here would force a :mine/:any check instead.
    if (currentuser.client.role === ROLES.STAFF) {
      return {
        resourceId: pid,
        assignedUsers: managedBy ? [...assignedUsers, managedBy] : assignedUsers,
      };
    }
    return { resourceId: pid, ownerId: managedBy, assignedUsers };
  });
};

/**
 * Lease writes (update, delete, lifecycle). Staff hold lease grants as :assigned, so they may
 * only act on leases under their control: they manage the lease's property, are assigned to
 * it, or created the lease. Roles holding :any skip the lookup.
 */
export const requireLeasePermission = (action: PermissionAction | string) => {
  return requirePermissionWithContext(PermissionResource.LEASE, action, async (req: Request) => {
    const { luid, cuid } = req.params;
    if (!luid || !cuid) return {};

    const { leaseDAO, propertyDAO, permissionService } = (req as AppRequest).container.cradle as {
      permissionService: PermissionService;
      propertyDAO: PropertyDAO;
      leaseDAO: LeaseDAO;
    };
    const currentuser = (req as AppRequest).context.currentuser!;
    const { granted: holdsAnyScope } = await permissionService.checkPermission({
      role: currentuser.client.role,
      department: currentuser.employeeInfo?.department,
      resource: PermissionResource.LEASE,
      action: action as string,
      scope: PermissionScope.ANY,
      context: { clientId: currentuser.client.cuid, userId: currentuser.sub },
    });
    // Only staff can fall back to :assigned. Any other role gets no assignees, so the check
    // below runs at :any scope and denies them unless they hold it.
    if (holdsAnyScope || currentuser.client.role !== ROLES.STAFF) return {};

    const lease = await leaseDAO.findFirst(
      { luid, cuid, deletedAt: null },
      { projection: { property: 1, createdBy: 1 } }
    );
    if (!lease) return {};

    const property = lease.property?.id
      ? await propertyDAO.findFirst(
          { _id: lease.property.id, cuid, deletedAt: null },
          { projection: { managedBy: 1, assignedStaff: 1 } }
        )
      : null;

    const assignedUsers = [
      ...(property?.assignedStaff ?? []).map((staffId) => staffId.toString()),
      property?.managedBy?.toString(),
      lease.createdBy?.toString(),
    ].filter((userId): userId is string => !!userId);

    return { assignedUsers };
  });
};

/**
 * User-specific middleware - validates user management permissions
 */
/**
 * Tenant directory routes (tenant list and tenant detail). Staff whose department holds tenant
 * read/list only on :assigned (maintenance, security) get in with tenantDirectoryScope set, and
 * the service then limits results to tenants on their assigned properties. Everyone else goes
 * through the usual USER permission check, unchanged.
 */
export const requireTenantDirectoryPermission = (
  action: PermissionAction.LIST | PermissionAction.READ
) => {
  const userPermissionCheck = requirePermission(PermissionResource.USER, action);
  return (req: Request, res: Response, next: NextFunction) => {
    const currentuser = (req as AppRequest).context?.currentuser;
    if (currentuser?.client?.role === ROLES.STAFF) {
      const grants = getStaffGrantSet(currentuser.employeeInfo?.department);
      const hasFullUserAccess = (grants.user ?? []).includes(`${action}:any`);
      const hasAssignedTenantAccess = (grants.tenant ?? []).includes(`${action}:assigned`);
      if (!hasFullUserAccess && hasAssignedTenantAccess) {
        const clientId = req.params.cuid;
        if (clientId && currentuser.client.cuid !== clientId) {
          return next(new ForbiddenError({ message: t('auth.errors.clientAccessDenied') }));
        }
        (req as AppRequest).context.tenantDirectoryScope = 'assigned';
        return next();
      }
    }
    return userPermissionCheck(req, res, next);
  };
};

export const requireUserPermission = (action: PermissionAction | string) => {
  return requirePermissionWithContext(PermissionResource.USER, action, (req: Request) => ({
    resourceId: req.params.userId || req.params.uid,
    ownerId: req.params.userId || req.params.uid, // For "mine" scope validation
  }));
};

/**
 * Context extractor for routes that external roles (tenant, owner, vendor) access via MINE scope.
 * Returns { ownerId } for external roles so the permission check resolves to MINE scope.
 * Admins/managers/staff return {} → defaults to ANY scope.
 */
export const roleBasedContext = (req: AppRequest) => {
  const role = req.context?.currentuser?.client?.role;
  if (ROLE_GROUPS.EXTERNAL_ROLES.includes(role as any)) {
    return { ownerId: req.context?.currentuser?.sub ?? '' };
  }
  return {};
};

/**
 * Guard for tenant-role users: blocks write actions for former (disconnected) tenants
 * and optionally gates a specific PM-controlled feature toggle.
 * Fails open when tenantFeatures is absent to protect existing sessions.
 */
export const requireActiveTenant = (tenantFeature?: keyof ITenantFeatureSettings) => {
  return (req: Request, _res: Response, next: NextFunction) => {
    const currentUser = req.context?.currentuser;
    if (!currentUser) {
      return next(new UnauthorizedError({ message: t('common.errors.unauthorized') }));
    }

    // Only applies to tenant-portal users (tenants and owners); all other roles pass through
    const role = currentUser.client?.role;
    if (role !== ROLES.TENANT && role !== ROLES.OWNER) {
      return next();
    }

    // Block former (disconnected) tenants from write-like actions
    const activeConnection = currentUser.clients?.find(
      (c: any) => c.cuid === currentUser.client.cuid
    );
    if (!activeConnection?.isConnected) {
      return next(
        new ForbiddenError({
          message: t('auth.errors.connectionInactive'),
        })
      );
    }

    // Restrict tenants with pending deactivation to read-only + inspection actions
    if (activeConnection?.pendingDeactivation) {
      const method = req.method.toUpperCase();
      const path = req.originalUrl.split('?')[0].toLowerCase();

      // Allow all GET requests (read-only access)
      if (method === 'GET') {
        return next();
      }

      // Allow inspection acknowledge and dispute actions only
      const isInspectionAction =
        path.includes('/inspections/') &&
        (path.endsWith('/acknowledge') || path.endsWith('/dispute'));

      if (isInspectionAction) {
        return next();
      }

      // Block all other write operations
      return next(
        new ForbiddenError({
          message:
            'Your lease has expired. You can only view your account and respond to inspections.',
        })
      );
    }

    // Optionally gate a PM-controlled feature toggle
    if (tenantFeature) {
      const tenantFeatures = currentUser.client?.tenantFeatures;
      // Fails open if tenantFeatures is absent (protects existing sessions)
      if (tenantFeatures && tenantFeatures[tenantFeature] === false) {
        return next(
          new ForbiddenError({
            message: 'This feature has been disabled by your property manager.',
          })
        );
      }
    }

    next();
  };
};

/**
 * Sync middleware that blocks requests when a platform-level feature flag is disabled.
 * Reads env-var-based flags via FeatureFlagService; known flags default to enabled
 * (disabled only when the corresponding FEATURE_* env var is explicitly set to 'false').
 * Unknown/unregistered flags throw — add a case to FeatureFlagService before using.
 */
export const requireFeatureFlag = (flag: FeatureFlag) => {
  return (req: Request, _res: Response, next: NextFunction) => {
    const { featureFlagService }: { featureFlagService: FeatureFlagService } = req.container.cradle;

    if (!featureFlagService.isEnabled(flag)) {
      return next(
        new ForbiddenError({
          message: 'This feature is currently unavailable.',
        })
      );
    }

    next();
  };
};

/**
 * Restricts a route to users whose active client role is in the allowed list.
 * Non-tenant roles only — this does not apply to tenant-scoped checks (use requireActiveTenant for those).
 */
export const requireRole = (roles: string[]) => {
  return (req: Request, _res: Response, next: NextFunction) => {
    const role = (req as AppRequest).context?.currentuser?.client?.role;
    if (!role || !roles.includes(role)) {
      return next(new ForbiddenError({ message: t('auth.errors.forbidden') }));
    }
    return next();
  };
};

/**
 * Restricts payout routes to super admins and staff in the accounting department.
 * Payout data (balances, history, schedules) is sensitive financial information
 * that should not be accessible to general staff or maintenance departments.
 */
export const requirePayoutAccess = (req: Request, _res: Response, next: NextFunction) => {
  const appReq = req as AppRequest;
  const role = appReq.context?.currentuser?.client?.role;
  const department = appReq.context?.currentuser?.employeeInfo?.department;

  const isSuperAdmin = role === ROLES.SUPER_ADMIN || role === ROLES.ROOT_ADMIN;
  const isAccountingStaff = role === ROLES.STAFF && department === 'accounting';

  if (!isSuperAdmin && !isAccountingStaff) {
    return next(
      new ForbiddenError({ message: 'Payout access requires super admin or accounting role.' })
    );
  }

  return next();
};
