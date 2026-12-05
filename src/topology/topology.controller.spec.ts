import { TopologyController } from './topology.controller.js';
import type { TopologyService } from './topology.service.js';
import type { TomtomService } from '../tomtom/tomtom.service.js';

describe('TopologyController', () => {
  it('forwards the submitted paths to the registration service', async () => {
    const register = vi.fn();
    const controller = new TopologyController(
      { register } as unknown as TopologyService,
      {} as TomtomService,
    );

    const payload = {
      paths: [
        [
          { lat: 10.771, lng: 106.657 },
          { lat: 10.772, lng: 106.657 },
        ],
      ],
    };
    const agentId = '4d923644-1710-4ec8-8330-b185ed92dfe8';
    const apiKeyHash = 'a'.repeat(64);
    await controller.registerTopology(payload, { agentId, apiKeyHash });
    expect(register).toHaveBeenCalledWith(agentId, payload, apiKeyHash);
  });
});
