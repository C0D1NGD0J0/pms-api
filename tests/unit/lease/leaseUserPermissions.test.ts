import { LeaseStatus } from '@interfaces/lease.interface';
import { getUserPermissions } from '@services/lease/leaseHelpers';

const lease = (status: LeaseStatus) => ({ status }) as any;
const user = (role: string, department?: string) => ({
  client: { role },
  employeeInfo: department ? { department } : undefined,
});

describe('getUserPermissions — lease edit and delete', () => {
  it('lets managers and admins edit any open lease and delete draft or cancelled ones', () => {
    for (const role of ['manager', 'admin', 'super-admin']) {
      expect(getUserPermissions(lease(LeaseStatus.DRAFT), user(role))).toMatchObject({
        canEdit: true,
        canDelete: true,
      });
      expect(getUserPermissions(lease(LeaseStatus.ACTIVE), user(role))).toMatchObject({
        canDelete: false,
      });
    }
  });

  it('lets management staff edit and delete only leases under their control', () => {
    const managementStaff = user('staff', 'management');

    expect(
      getUserPermissions(lease(LeaseStatus.DRAFT), managementStaff, { isUnderUserControl: true })
    ).toMatchObject({ canEdit: true, canDelete: true });
    expect(getUserPermissions(lease(LeaseStatus.DRAFT), managementStaff)).toMatchObject({
      canEdit: false,
      canDelete: false,
    });
  });

  it('never lets other staff departments edit or delete, even on their own properties', () => {
    for (const department of ['security', 'maintenance', 'accounting', 'operations']) {
      expect(
        getUserPermissions(lease(LeaseStatus.DRAFT), user('staff', department), {
          isUnderUserControl: true,
        })
      ).toMatchObject({ canEdit: false, canDelete: false, canManageSignatures: false });
    }
  });
});
