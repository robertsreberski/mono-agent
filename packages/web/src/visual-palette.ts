/**
 * The six chart colours of visual replies: drawn diagrams use them for
 * series, slices and scales, and HTML visuals receive them as `--viz-1` to
 * `--viz-6`.
 *
 * They are the first six usage-analytics colours
 * (`webapp/src/components/usage-analytics/usage-analytics.css`), so a chart in
 * a reply reads like a chart in the console. The same values serve every theme
 * and both schemes: each keeps at least 3:1 against every theme's panel, light
 * and dark.
 *
 * Browser-safe and dependency-free: the webapp imports it relatively, as it
 * imports `message-cost.ts`.
 */
export const VISUAL_PALETTE = [
  "#447dcc",
  "#bd6b21",
  "#2f927d",
  "#a45ec1",
  "#cb5362",
  "#788c21",
] as const;
