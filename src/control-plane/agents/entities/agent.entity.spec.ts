import { Mongoose } from 'mongoose';
import { AgentEntity, AgentSchema, AgentStatus } from './agent.entity.js';
import {
  NodeEntity,
  NodeSchema,
} from '../../../topology/entities/node.entity.js';

describe('Topology schemas', () => {
  const mongoose = new Mongoose();
  const agents = mongoose.model(AgentEntity.name, AgentSchema);
  const nodes = mongoose.model(NodeEntity.name, NodeSchema);

  it('stores agents and nodes separately with string IDs and H3 cells', () => {
    const node = new nodes({
      _id: '41db432f-2ec8-452b-ae26-42160ef6ae9c',
      coordinates: [
        [10.77, 106.65],
        [10.78, 106.66],
      ],
      h3Cells: ['8c65b56a0a733ff'],
    });
    const agent = new agents({
      _id: '4d923644-1710-4ec8-8330-b185ed92dfe8',
      managedNodes: [node._id],
      ownerId: node._id,
      apiKeyHash: 'test-hash',
    });

    expect(node.validateSync()).toBeUndefined();
    expect(agent.validateSync()).toBeUndefined();
    expect(node.toObject()).toEqual({
      _id: node._id,
      freeFlowVersion: 1,
      h3Cells: ['8c65b56a0a733ff'],
      coordinates: node.coordinates,
    });
    expect(agent.status).toBe(AgentStatus.OFFLINE);
    expect(agent.toObject().managedNodes).toEqual([node._id]);
    expect(nodes.collection.name).toBe('nodes');
    expect(agents.collection.name).toBe('agents');
    expect(nodes.schema.indexes()).toEqual([[{ h3Cells: 1 }, {}]]);
    expect(agents.schema.indexes()).toEqual([
      [{ managedNodes: 1 }, {}],
      [{ ownerId: 1, status: 1 }, {}],
    ]);
  });
});
