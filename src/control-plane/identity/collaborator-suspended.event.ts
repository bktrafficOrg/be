import type { ClientSession } from 'mongoose';

export const COLLABORATOR_SUSPENDED = 'collaborator.suspended';
export type CollaboratorSuspended = {
  ownerId: string;
  actorId: string;
  session: ClientSession;
};
