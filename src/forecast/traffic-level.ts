export type TrafficThresholds = {
  free_flow: number;
  slow: number;
  congested: number;
};

export function classifyLevel(
  ratio: number | null,
  thresholds: TrafficThresholds,
) {
  if (ratio === null) return 'no_data';
  if (ratio >= thresholds.free_flow) return 'free_flow';
  if (ratio >= thresholds.slow) return 'slow';
  if (ratio >= thresholds.congested) return 'congested';
  return 'jam';
}
