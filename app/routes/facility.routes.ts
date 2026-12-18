import { t } from '@shared/languages';
import { asyncWrapper } from '@utils/helpers';
import { ForbiddenError } from '@shared/customErrors';
import { validateRequest } from '@shared/validations';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { ROLE_GROUPS } from '@shared/constants/roles.constants';
import { FacilityController } from '@controllers/FacilityController';
import express, { NextFunction, Response, Request, Router } from 'express';
import { FacilityValidations } from '@shared/validations/FacilityValidation';
import { PermissionResource, PermissionAction } from '@interfaces/utils.interface';
import {
  requireActiveSubscription,
  subscriptionEntitlements,
  requireVerifiedClient,
  requireNotSuspended,
  requireFeatureFlag,
  requirePermission,
  isAuthenticated,
  requireFeature,
  basicLimiter,
  idempotency,
  scanFileNow,
  requireRole,
  diskUpload,
} from '@shared/middlewares';

export const router: Router = express.Router();

// Every facility route: platform flag on + plan includes the facility wallet (Portfolio+)
router.use(
  isAuthenticated,
  requireFeatureFlag(FeatureFlag.FACILITY_WALLET),
  subscriptionEntitlements,
  requireFeature('facilityWallet')
);

// Wallet routes also need the PM's own on/off to be on. Read from the session (refreshed on
// every toggle), so it costs no query. The switch itself and the owner records skip it.
const requireWalletOn = (req: Request, _res: Response, next: NextFunction) => {
  if (req.context?.currentuser?.client?.facilityWalletEnabled === false) {
    return next(new ForbiddenError({ message: t('facility.errors.notAvailable') }));
  }
  next();
};

const resolveController = (req: express.Request) =>
  req.container.resolve<FacilityController>('facilityController');

// Writes also need an active, verified, non-suspended account
const writeGuards = [
  requireNotSuspended,
  requireVerifiedClient,
  requireActiveSubscription,
  idempotency,
];

// ── Property (staff) ────────────────────────────────────────────────────────
// Property views list every unit's balance and tenant name, so tenants are blocked outright
const staffOnly = requireRole([...ROLE_GROUPS.EMPLOYEE_ROLES]);

// Every property's wallet totals plus the units that need attention, for the Facility page
router.get(
  '/:cuid/summary',
  basicLimiter(),
  requireWalletOn,
  staffOnly,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({
    params: FacilityValidations.cuidParams,
    query: FacilityValidations.summaryQuery,
  }),
  asyncWrapper((req, res) => resolveController(req).getClientSummary(req, res))
);

router.get(
  '/:cuid/properties/:pid/summary',
  basicLimiter(),
  requireWalletOn,
  staffOnly,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({
    params: FacilityValidations.propertyParams,
    query: FacilityValidations.summaryQuery,
  }),
  asyncWrapper((req, res) => resolveController(req).getPropertySummary(req, res))
);

router.put(
  '/:cuid/properties/:pid/settings',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.UPDATE),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.propertyParams,
    body: FacilityValidations.propertySettings,
  }),
  asyncWrapper((req, res) => resolveController(req).updatePropertySettings(req, res))
);

// Recent charge rounds, so staff can correct or remove one
router.get(
  '/:cuid/properties/:pid/charges',
  basicLimiter(),
  requireWalletOn,
  staffOnly,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({ params: FacilityValidations.propertyParams }),
  asyncWrapper((req, res) => resolveController(req).listChargeBatches(req, res))
);

// Nudges one tenant or owner to top up; capped so a wallet holder can't be spammed
router.post(
  '/:cuid/properties/:pid/reminders',
  basicLimiter({ max: 10, windowMs: 60 * 60 * 1000 }),
  requireWalletOn,
  staffOnly,
  requirePermission(PermissionResource.FACILITY, PermissionAction.CREATE),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.propertyParams,
    body: FacilityValidations.topUpReminder,
  }),
  asyncWrapper((req, res) => resolveController(req).sendTopUpReminder(req, res))
);

router.post(
  '/:cuid/properties/:pid/charges',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.CREATE),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.propertyParams,
    body: FacilityValidations.unitCharges,
  }),
  asyncWrapper((req, res) => resolveController(req).chargeUnits(req, res))
);

router.put(
  '/:cuid/properties/:pid/charges/:batchId',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.UPDATE),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.batchParams,
    body: FacilityValidations.unitCharges,
  }),
  asyncWrapper((req, res) => resolveController(req).replaceChargeBatch(req, res))
);

router.delete(
  '/:cuid/properties/:pid/charges/:batchId',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.DELETE),
  ...writeGuards,
  validateRequest({ params: FacilityValidations.batchParams }),
  asyncWrapper((req, res) => resolveController(req).deleteChargeBatch(req, res))
);

router.get(
  '/:cuid/properties/:pid/meters',
  basicLimiter(),
  requireWalletOn,
  staffOnly,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({
    params: FacilityValidations.propertyParams,
    query: FacilityValidations.meterSheetQuery,
  }),
  asyncWrapper((req, res) => resolveController(req).getMeterReadingSheet(req, res))
);

router.post(
  '/:cuid/properties/:pid/meter-readings',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.CREATE),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.propertyParams,
    body: FacilityValidations.meterReadings,
  }),
  asyncWrapper((req, res) => resolveController(req).recordMeterReadings(req, res))
);

// AI reads a meter photo and suggests the reading — nothing is charged until staff confirm it
router.post(
  '/:cuid/properties/:pid/meter-readings/scan',
  basicLimiter({ max: 10, windowMs: 60 * 1000 }),
  requireWalletOn,
  staffOnly,
  requirePermission(PermissionResource.FACILITY, PermissionAction.CREATE),
  requireNotSuspended,
  requireVerifiedClient,
  requireActiveSubscription,
  diskUpload(['photo']),
  scanFileNow,
  validateRequest({
    params: FacilityValidations.propertyParams,
    body: FacilityValidations.meterScan,
  }),
  asyncWrapper((req, res) => resolveController(req).scanMeterReading(req, res))
);

// ── Lease (staff + the lease's own tenant) ─────────────────────────────────

router.get(
  '/:cuid/leases/:luid/account',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({
    params: FacilityValidations.leaseParams,
    query: FacilityValidations.accountQuery,
  }),
  asyncWrapper((req, res) => resolveController(req).getLeaseAccount(req, res))
);

router.get(
  '/:cuid/leases/:luid/summary',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({
    params: FacilityValidations.leaseParams,
    query: FacilityValidations.summaryQuery,
  }),
  asyncWrapper((req, res) => resolveController(req).getLeaseSummary(req, res))
);

router.post(
  '/:cuid/leases/:luid/adjustments',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.MANAGE),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.leaseParams,
    body: FacilityValidations.adjustment,
  }),
  asyncWrapper((req, res) => resolveController(req).adjustBalance(req, res))
);

router.post(
  '/:cuid/leases/:luid/settle',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.MANAGE),
  ...writeGuards,
  validateRequest({ params: FacilityValidations.leaseParams }),
  asyncWrapper((req, res) => resolveController(req).settleOnMoveOut(req, res))
);

// ── Account setting (PM's own on/off; reachable while off so it can be switched back on) ──

router.patch(
  '/:cuid/client-setting',
  basicLimiter(),
  requirePermission(PermissionResource.CLIENT, PermissionAction.SETTINGS),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.cuidParams,
    body: FacilityValidations.clientSetting,
  }),
  asyncWrapper((req, res) => resolveController(req).updateClientSetting(req, res))
);

// ── Owner wallets (external unit owners; staff + the unit's own owner) ─────

router.get(
  '/:cuid/owners/mine',
  basicLimiter(),
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({ params: FacilityValidations.cuidParams }),
  asyncWrapper((req, res) => resolveController(req).getMyOwnedUnits(req, res))
);

router.get(
  '/:cuid/owners/:puid/account',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({
    params: FacilityValidations.ownerUnitParams,
    query: FacilityValidations.accountQuery,
  }),
  asyncWrapper((req, res) => resolveController(req).getOwnerAccount(req, res))
);

router.get(
  '/:cuid/owners/:puid/summary',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({
    params: FacilityValidations.ownerUnitParams,
    query: FacilityValidations.summaryQuery,
  }),
  asyncWrapper((req, res) => resolveController(req).getOwnerSummary(req, res))
);

router.post(
  '/:cuid/owners/:puid/adjustments',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.MANAGE),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.ownerUnitParams,
    body: FacilityValidations.adjustment,
  }),
  asyncWrapper((req, res) => resolveController(req).adjustOwnerBalance(req, res))
);

router.post(
  '/:cuid/owners/:puid/settle',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.MANAGE),
  ...writeGuards,
  validateRequest({ params: FacilityValidations.ownerUnitParams }),
  asyncWrapper((req, res) => resolveController(req).settleOwnerAccount(req, res))
);

// The unit's owner and billing settings for the staff unit page (works before billing is on)
router.get(
  '/:cuid/units/:puid/owner',
  basicLimiter(),
  staffOnly,
  requirePermission(PermissionResource.FACILITY, PermissionAction.READ),
  validateRequest({ params: FacilityValidations.ownerUnitParams }),
  asyncWrapper((req, res) => resolveController(req).getUnitOwner(req, res))
);

router.patch(
  '/:cuid/units/:puid/owner-billing',
  basicLimiter(),
  requireWalletOn,
  requirePermission(PermissionResource.FACILITY, PermissionAction.MANAGE),
  ...writeGuards,
  validateRequest({
    params: FacilityValidations.ownerUnitParams,
    body: FacilityValidations.ownerBilling,
  }),
  asyncWrapper((req, res) => resolveController(req).updateOwnerBilling(req, res))
);

export default router;
