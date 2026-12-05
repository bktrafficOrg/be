import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const HASH_PREFIX = 'sha256:';

export function generateApiKey(agentId: string) {
  return `bktraffic_agent_${agentId}.${randomBytes(32).toString('base64url')}`;
}

export function hashApiKey(key: string) {
  return HASH_PREFIX + createHash('sha256').update(key).digest('hex');
}

export function matchesApiKeyHash(candidateHash: string, storedHash: string) {
  const candidate = Buffer.from(candidateHash);
  const stored = Buffer.from(storedHash);
  return (
    candidate.length === stored.length && timingSafeEqual(candidate, stored)
  );
}
