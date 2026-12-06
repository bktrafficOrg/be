import { parseApplicationConfig } from '../config/application.config.js';
import { classifyLevel } from './traffic-level.js';

describe('classifyLevel', () => {
  const {
    forecast: { levels },
  } = parseApplicationConfig({});

  it.each([
    [null, 'no_data'],
    [0, 'jam'],
    [0.299, 'jam'],
    [0.3, 'congested'],
    [0.499, 'congested'],
    [0.5, 'slow'],
    [0.749, 'slow'],
    [0.75, 'free_flow'],
  ] as const)('classifies %s as %s', (ratio, level) => {
    expect(classifyLevel(ratio, levels)).toBe(level);
  });
});
