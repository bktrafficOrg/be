import { lstmBucketMs, lstmModelId } from '../../common/traffic-model.js';
import { AgentStatus, type AgentEntity } from './entities/agent.entity.js';

export function agentHealth(
  agent: AgentEntity,
  now: number,
  {
    signalTimeoutMs,
    nodeSubmissionTimeoutMs,
  }: {
    signalTimeoutMs: number;
    nodeSubmissionTimeoutMs: number;
  },
) {
  const shareNodeData = agent.shareNodeData ?? agent.flMode !== 'PRIVATE';
  const forecastTimeoutMs =
    agent.modelId === lstmModelId ? 1.5 * lstmBucketMs : nodeSubmissionTimeoutMs;
  const monitoringSince = agent.monitoringSince?.getTime();
  const agentStartedAt = monitoringSince ?? agent.createdAt?.getTime() ?? 0;
  const inactive =
    agent.status === AgentStatus.DRAFT ||
    agent.status === AgentStatus.PAUSED ||
    agent.status === AgentStatus.REVOKED ||
    !agent.status;
  const nodes = agent.managedNodes.map((nodeId) => {
    const lastSubmissionAt = agent.lastSubmissions?.[nodeId] ?? null;
    const seen = lastSubmissionAt?.getTime();
    const assignedAt = agent.nodeMonitoringSince?.[nodeId]?.getTime() ?? 0;
    const startedAt = Math.max(agentStartedAt, assignedAt);
    const waiting = now - startedAt <= forecastTimeoutMs;
    const fresh =
      seen !== undefined &&
      seen >= Math.max(monitoringSince ?? 0, assignedAt) &&
      seen >= now - forecastTimeoutMs;
    return {
      nodeId,
      lastSubmissionAt,
      status: inactive
        ? 'INACTIVE'
        : !shareNodeData
          ? 'NOT_SHARED'
          : fresh
            ? 'HEALTHY'
            : waiting && (seen === undefined || seen < startedAt)
              ? 'WAITING'
              : 'NO_SIGNAL',
    } as const;
  });

  const fresh = nodes.filter(({ status }) => status === 'HEALTHY').length;
  const last = nodes.reduce(
    (latest, node) => Math.max(latest, node.lastSubmissionAt?.getTime() ?? 0),
    0,
  );
  const lastSeen = Math.max(agent.lastSeenAt?.getTime() ?? 0, last);
  const signalStatus = inactive
    ? 'INACTIVE'
    : nodes.length === 0
      ? 'UNCONFIGURED'
      : lastSeen > 0 &&
          lastSeen >= Math.max(agentStartedAt, now - signalTimeoutMs)
        ? 'CONNECTED'
        : now - agentStartedAt <= signalTimeoutMs
          ? 'WAITING'
          : 'DISCONNECTED';
  const status = inactive
    ? 'INACTIVE'
    : nodes.length === 0
      ? 'UNCONFIGURED'
      : !shareNodeData
        ? 'NOT_SHARED'
        : fresh === nodes.length
          ? 'HEALTHY'
          : nodes.some((node) => node.status === 'NO_SIGNAL')
            ? fresh > 0
              ? 'DEGRADED'
              : 'DISCONNECTED'
            : 'WAITING';

  return {
    status,
    signalStatus,
    shareNodeData,
    forecastTimeoutMs,
    lastSeenAt: lastSeen > 0 ? new Date(lastSeen) : null,
    lastSubmissionAt: last > 0 ? new Date(last) : null,
    nodes,
  } as const;
}
