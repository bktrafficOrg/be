import type { ClientSession } from 'mongoose';

export const USER_SUSPENDED = 'user.suspended';
export type UserSuspended = {
  ownerId: string;
  actorId: string;
  session: ClientSession;
  revokedAgentIds: string[];
};
