import { MapController } from './map.controller.js';
import type { MapService } from './map.service.js';

describe('MapController', () => {
  it('preserves an explicit epoch timestamp and uses now for an omitted timestamp', async () => {
    const getTrafficForecast = vi.fn();
    const controller = new MapController({
      getTrafficForecast,
    } as unknown as MapService);
    const current = vi.spyOn(Date, 'now').mockReturnValue(20_000);
    try {
      await controller.getForecast(0);
      await controller.getForecast();
      expect(getTrafficForecast.mock.calls).toEqual([[0], [20_000]]);
    } finally {
      current.mockRestore();
    }
  });
});
