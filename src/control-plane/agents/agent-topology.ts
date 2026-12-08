export type TopologyNode = { id: string; name: string };

export type AgentTopology = {
  nodes: Record<string, TopologyNode>;
  edge_index: [number[], number[]];
};

export type StoredAgentTopology = {
  nodes: Record<string, string | TopologyNode>;
  edge_index: [number[], number[]];
};

export function buildAgentTopology(
  managedNodes: string[],
  aliases: { nodeId: string; name: string }[] = [],
  connections?: { source: string; target: string }[],
  stored?: StoredAgentTopology,
): AgentTopology {
  const names = new Map(aliases.map(({ nodeId, name }) => [nodeId, name]));
  const storedEntries = Object.keys(stored?.nodes ?? {}).map((_, index) => {
    const node = stored?.nodes?.[index];
    return typeof node === 'string' ? { id: node, name: '' } : node;
  });
  const storedNodes = storedEntries.filter(
    (node): node is TopologyNode => typeof node?.id === 'string' && !!node.id,
  );
  const storedIds = new Set(storedNodes.map((node) => node.id));
  const useStored = stored && storedIds.size === storedEntries.length;
  const managed = new Set(managedNodes);
  const orderedNodes = useStored
    ? [
        ...storedNodes.filter(({ id }) => managed.has(id)),
        ...managedNodes
          .filter((id) => !storedIds.has(id))
          .map((id) => ({ id, name: '' })),
      ]
    : managedNodes.map((id) => ({ id, name: '' }));
  const nodes = orderedNodes.map(({ id, name }) => ({
    id,
    name: names.get(id) ?? (typeof name === 'string' ? name : ''),
  }));
  const indexes = new Map(nodes.map(({ id }, index) => [id, index]));
  const edge_index: AgentTopology['edge_index'] = [[], []];
  if (connections) {
    for (const { source, target } of connections) {
      const from = indexes.get(source);
      const to = indexes.get(target);
      if (from === undefined || to === undefined) continue;
      edge_index[0].push(from);
      edge_index[1].push(to);
    }
  } else if (
    useStored &&
    Array.isArray(stored.edge_index?.[0]) &&
    Array.isArray(stored.edge_index?.[1])
  ) {
    for (const [index, oldFrom] of stored.edge_index[0].entries()) {
      const oldTo = stored.edge_index[1][index];
      const source = storedNodes[oldFrom];
      const target = storedNodes[oldTo];
      if (
        !Number.isInteger(oldFrom) ||
        !Number.isInteger(oldTo) ||
        !source ||
        !target
      )
        continue;
      const from = indexes.get(source.id);
      const to = indexes.get(target.id);
      if (from === undefined || to === undefined) continue;
      edge_index[0].push(from);
      edge_index[1].push(to);
    }
  }
  return { nodes: Object.fromEntries(nodes.entries()), edge_index };
}
