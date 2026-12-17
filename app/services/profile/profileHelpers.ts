import { Types } from 'mongoose';
import type { ProfileDAO } from '@dao/profileDAO';

export interface IUserContact {
  phoneNumber: string | null;
  email: string | null;
  uid: string | null;
  fullName: string;
}

/**
 * Name, email and phone of a user (e.g. a property manager) for contact cards.
 * Returns null when the user has no profile.
 */
export const getUserContact = async (
  profileDAO: ProfileDAO,
  userId: Types.ObjectId | string,
  opts: { excludeDeleted?: boolean } = {}
): Promise<IUserContact | null> => {
  const profile = await profileDAO.findFirst(
    opts.excludeDeleted ? { user: userId, deletedAt: null } : { user: userId },
    {
      select: 'personalInfo.firstName personalInfo.lastName personalInfo.phoneNumber user',
      populate: { path: 'user', select: 'email uid' },
    }
  );
  if (!profile) return null;

  const user = profile.user as unknown as { email?: string; uid?: string } | null | undefined;
  return {
    fullName:
      `${profile.personalInfo?.firstName || ''} ${profile.personalInfo?.lastName || ''}`.trim(),
    email: user?.email ?? null,
    phoneNumber: profile.personalInfo?.phoneNumber ?? null,
    uid: user?.uid ?? null,
  };
};
