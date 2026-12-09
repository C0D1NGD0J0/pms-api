import express, { Router } from 'express';
import { asyncWrapper } from '@utils/helpers';
import { PropertyController } from '@controllers/index';
import { validateRequest } from '@shared/validations/setup';
import { PropertyValidations } from '@shared/validations/PropertyValidation';
import { PermissionResource, PermissionAction } from '@interfaces/utils.interface';
import {
  requireActiveSubscription,
  requirePropertyPermission,
  subscriptionEntitlements,
  requireNotSuspended,
  requireVerification,
  requirePermission,
  isAuthenticated,
  basicLimiter,
  idempotency,
  diskUpload,
  scanFile,
} from '@shared/middlewares';

import propertyUnitRoutes from './propertyUnit.routes';

export const router: Router = express.Router();

router.use(isAuthenticated);

router.get(
  '/property_form_metadata',
  basicLimiter(),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getPropertyFormMetadata(req, res);
  })
);

router.post(
  '/:cuid',
  basicLimiter(),
  requireNotSuspended,
  requireVerification,
  requirePermission(PermissionResource.PROPERTY, PermissionAction.CREATE, true),
  idempotency,
  subscriptionEntitlements,
  requireActiveSubscription,
  diskUpload(['documents[*].file', 'images[*].file']),
  scanFile,
  validateRequest({
    params: PropertyValidations.validatecuid,
    body: PropertyValidations.create,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.create(req, res);
  })
);

router.get(
  '/:cuid/csv/template',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.CREATE, true),
  requireNotSuspended,
  requireVerification,
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getCsvTemplate(req, res);
  })
);

router.get(
  '/:cuid/csv/import-fields',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.CREATE, true),
  requireNotSuspended,
  requireVerification,
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getCsvImportFields(req, res);
  })
);

router.post(
  '/:cuid/csv/validate',
  basicLimiter({ max: 10, windowMs: 15 * 60 * 1000 }),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.CREATE, true),
  requireNotSuspended,
  requireVerification,
  diskUpload(['csv_file']),
  scanFile,
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.validateCsv(req, res);
  })
);

router.post(
  '/:cuid/csv/import',
  basicLimiter({ max: 5, windowMs: 15 * 60 * 1000 }),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.CREATE, true),
  requireNotSuspended,
  requireVerification,
  idempotency,
  subscriptionEntitlements,
  requireActiveSubscription,
  diskUpload(['csv_file']),
  scanFile,
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.createPropertiesFromCsv(req, res);
  })
);

router.get(
  '/:cuid',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.LIST),
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getClientProperties(req, res);
  })
);

// Literal 2-segment GET routes must come BEFORE the /:cuid/:pid catch-all
router.get(
  '/:cuid/leaseable',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.READ),
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getLeaseableProperties(req, res);
  })
);

router.get(
  '/:cuid/pending-verifications',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.READ),
  validateRequest({ params: PropertyValidations.validatecuid }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getPendingVerifications(req, res);
  })
);

// Jurisdiction compliance by province (form-driven; no saved property needed).
// Literal 2-segment route — must be registered before the /:cuid/:pid catch-all.
router.get(
  '/:cuid/compliance',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.READ),
  validateRequest({ params: PropertyValidations.validatecuid }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getComplianceByState(req, res);
  })
);

router.get(
  '/:cuid/:pid/compliance',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.READ),
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getPropertyCompliance(req, res);
  })
);

router.get(
  '/:cuid/:pid',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.READ),
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getProperty(req, res);
  })
);

router.get(
  '/:cuid/properties/pending',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getPendingApprovals(req, res);
  })
);

router.post(
  '/:cuid/properties/:pid/approve',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  idempotency,
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.approveProperty(req, res);
  })
);

router.post(
  '/:cuid/properties/:pid/reject',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  idempotency,
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.rejectProperty(req, res);
  })
);

router.post(
  '/:cuid/properties/bulk-approve',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  idempotency,
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.bulkApproveProperties(req, res);
  })
);

router.post(
  '/:cuid/properties/bulk-reject',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  idempotency,
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.bulkRejectProperties(req, res);
  })
);

// ── Verification routes (GET /:cuid/pending-verifications is registered above /:cuid/:pid) ──

router.patch(
  '/:cuid/properties/:pid/verify',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  idempotency,
  validateRequest({ params: PropertyValidations.validatePropertyAndClientIds }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.verifyProperty(req, res);
  })
);

router.patch(
  '/:cuid/properties/:pid/reject-verification',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  idempotency,
  validateRequest({ params: PropertyValidations.validatePropertyAndClientIds }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.rejectVerification(req, res);
  })
);

router.patch(
  '/:cuid/properties/:pid/verification-grace-period',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  idempotency,
  validateRequest({ params: PropertyValidations.validatePropertyAndClientIds }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.grantVerificationGracePeriod(req, res);
  })
);

router.get(
  '/:cuid/properties/my-requests',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.READ),
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.getMyPropertyRequests(req, res);
  })
);

router.post(
  '/:cuid/:pid/staff',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  subscriptionEntitlements,
  requireActiveSubscription,
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
    body: PropertyValidations.assignStaff,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.assignStaff(req, res);
  })
);

router.post(
  '/:cuid/:pid/staff/remove',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  subscriptionEntitlements,
  requireActiveSubscription,
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
    body: PropertyValidations.unassignStaff,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.unassignStaff(req, res);
  })
);

// Literal 2-segment PATCH routes must come BEFORE the /:cuid/:pid catch-all
router.patch(
  '/:cuid/batch-archive',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.DELETE, true),
  requireActiveSubscription,
  idempotency,
  validateRequest({
    params: PropertyValidations.validatecuid,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.batchArchiveProperties(req, res);
  })
);

// Staff edit too (management any property, operations their assigned ones); their changes to
// anything beyond descriptive fields wait for a manager's approval (property.service)
router.patch(
  '/:cuid/:pid',
  basicLimiter(),
  requirePropertyPermission(PermissionAction.UPDATE),
  requireActiveSubscription,
  idempotency,
  diskUpload(['documents[*].file', 'images[*].file']),
  scanFile,
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
    body: PropertyValidations.updateProperty,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.updateClientProperty(req, res);
  })
);

router.patch(
  '/:cuid/:pid/media/remove',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.UPDATE),
  idempotency,
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.deleteMediaFromProperty(req, res);
  })
);

router.patch(
  '/:cuid/:pid/archive',
  basicLimiter(),
  requirePermission(PermissionResource.PROPERTY, PermissionAction.DELETE, true),
  requireActiveSubscription,
  idempotency,
  validateRequest({
    params: PropertyValidations.validatePropertyAndClientIds,
  }),
  asyncWrapper((req, res) => {
    const propertyController = req.container.resolve<PropertyController>('propertyController');
    return propertyController.archiveProperty(req, res);
  })
);

// Mount unit routes for properties
router.use('/:cuid/:pid/units', propertyUnitRoutes);

export default router;
