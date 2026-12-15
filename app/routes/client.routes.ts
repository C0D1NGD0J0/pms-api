import { Router } from 'express';
import { asyncWrapper } from '@utils/index';
import { ROLES } from '@shared/constants/roles.constants';
import { ClientController } from '@controllers/ClientController';
import { ClientValidations, validateRequest } from '@shared/validations';
import { PermissionResource, PermissionAction } from '@interfaces/utils.interface';
import {
  requireUserManagement,
  requirePermission,
  isAuthenticated,
  basicLimiter,
  requireRole,
  idempotency,
} from '@shared/middlewares';

const router = Router();
router.use(isAuthenticated);

router.get(
  '/:cuid',
  basicLimiter(),
  requirePermission(PermissionResource.CLIENT, PermissionAction.READ),
  validateRequest({
    params: ClientValidations.clientIdParam,
  }),
  asyncWrapper((req, res) => {
    const clientController = req.container.resolve<ClientController>('clientController');
    return clientController.getClient(req, res);
  })
);

// Super-admin-only fields are enforced in ClientService.updateClientDetails. The role check keeps
// the management department's client:settings grant (meant for /settings/tenant-features) out.
router.patch(
  '/:cuid',
  basicLimiter(),
  requirePermission(PermissionResource.CLIENT, PermissionAction.SETTINGS),
  requireRole([ROLES.ROOT_ADMIN, ROLES.SUPER_ADMIN, ROLES.ADMIN]),
  idempotency,
  validateRequest({
    params: ClientValidations.clientIdParam,
    body: ClientValidations.updateClientDetails,
  }),
  asyncWrapper((req, res) => {
    const clientController = req.container.resolve<ClientController>('clientController');
    return clientController.updateClientProfile(req, res);
  })
);

router.post(
  '/:cuid/users/:uid/disconnect',
  basicLimiter(),
  requireUserManagement(),
  idempotency,
  validateRequest({
    params: ClientValidations.userIdParam,
  }),
  asyncWrapper((req, res) => {
    const clientController = req.container.resolve<ClientController>('clientController');
    return clientController.disconnectUser(req, res);
  })
);

router.post(
  '/:cuid/users/:uid/reconnect',
  basicLimiter(),
  requireUserManagement(),
  idempotency,
  validateRequest({
    params: ClientValidations.userIdParam,
  }),
  asyncWrapper((req, res) => {
    const clientController = req.container.resolve<ClientController>('clientController');
    return clientController.reconnectUser(req, res);
  })
);

router.patch(
  '/:cuid/users/:uid/department',
  basicLimiter(),
  requirePermission(PermissionResource.USER, PermissionAction.UPDATE),
  // A department replaces a staff member's permission grants — admins and the owner only
  requireRole([ROLES.ROOT_ADMIN, ROLES.SUPER_ADMIN, ROLES.ADMIN]),
  idempotency,
  validateRequest({
    params: ClientValidations.userIdParam,
    body: ClientValidations.assignDepartment,
  }),
  asyncWrapper((req, res) => {
    const clientController = req.container.resolve<ClientController>('clientController');
    return clientController.assignDepartment(req, res);
  })
);

// Manual override for platform support only. Customers are verified by Stripe Identity or by
// adding their payout bank account — a client's own admin must never be able to self-verify.
router.post(
  '/:cuid/verify-account',
  basicLimiter(),
  requireRole([ROLES.ROOT_ADMIN]),
  requirePermission(PermissionResource.CLIENT, PermissionAction.UPDATE),
  idempotency,
  validateRequest({
    params: ClientValidations.clientIdParam,
  }),
  asyncWrapper((req, res) => {
    const clientController = req.container.resolve<ClientController>('clientController');
    return clientController.verifyAccount(req, res);
  })
);

router.post(
  '/:cuid/identity_verification/session',
  // Each call opens a new Stripe Identity session; a handful an hour covers real retries
  basicLimiter({ max: 5, windowMs: 60 * 60 * 1000 }),
  requirePermission(PermissionResource.CLIENT, PermissionAction.UPDATE),
  idempotency,
  validateRequest({
    params: ClientValidations.clientIdParam,
  }),
  asyncWrapper((req, res) => {
    const clientController = req.container.resolve<ClientController>('clientController');
    return clientController.initiateIdentityVerification(req, res);
  })
);

router.patch(
  '/:cuid/settings/tenant-features',
  basicLimiter(),
  requirePermission(PermissionResource.CLIENT, PermissionAction.SETTINGS),
  idempotency,
  validateRequest({
    params: ClientValidations.clientIdParam,
    body: ClientValidations.updateTenantFeatures,
  }),
  asyncWrapper((req, res) => {
    const clientController = req.container.resolve<ClientController>('clientController');
    return clientController.updateTenantFeatures(req, res);
  })
);

export default router;
