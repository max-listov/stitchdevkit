import { z } from 'zod';

/** Shared semantic tone vocabulary across built-in document data blocks. */
export const DataBlockToneSchema = z
  .enum(['accent', 'success', 'warning', 'danger', 'neutral'])
  .default('neutral');
export type DataBlockTone = z.output<typeof DataBlockToneSchema>;

/** Highlighted callout block (`base-callout`). */
export const CalloutSchema = z.object({
  tone: DataBlockToneSchema,
  title: z.string().optional(),
  body: z.string(),
});
export type Callout = z.output<typeof CalloutSchema>;

/** Single metric tile inside `base-metrics`. */
export const MetricItemSchema = z.object({
  label: z.string(),
  value: z.string(),
  hint: z.string().optional(),
  tone: DataBlockToneSchema,
});
export type MetricItem = z.output<typeof MetricItemSchema>;

/** Metric strip block (`base-metrics`). */
export const MetricsSchema = z.object({
  items: z.array(MetricItemSchema).min(1).max(12),
});
export type Metrics = z.output<typeof MetricsSchema>;

/** Execution state of one step inside `base-flow`. */
export const FlowStateSchema = z.enum(['done', 'active', 'wait', 'fail']).default('wait');
export type FlowState = z.output<typeof FlowStateSchema>;

/** One step inside `base-flow`. */
export const FlowStepSchema = z.object({
  label: z.string(),
  sub: z.string().optional(),
  state: FlowStateSchema,
});
export type FlowStep = z.output<typeof FlowStepSchema>;

/** Sequential step flow block (`base-flow`). */
export const FlowSchema = z.object({
  steps: z.array(FlowStepSchema).min(2).max(12),
});
export type Flow = z.output<typeof FlowSchema>;

/** Legend key for `base-timeline`. */
export const TimelineLegendItemSchema = z.object({
  tone: DataBlockToneSchema,
  label: z.string(),
});
export type TimelineLegendItem = z.output<typeof TimelineLegendItemSchema>;

/** Single chronological entry inside `base-timeline`. */
export const TimelineEventSchema = z.object({
  date: z.string(),
  title: z.string(),
  body: z.string().optional(),
  tone: DataBlockToneSchema,
});
export type TimelineEvent = z.output<typeof TimelineEventSchema>;

/** Chronological timeline block (`base-timeline`). */
export const TimelineSchema = z.object({
  legend: z.array(TimelineLegendItemSchema).max(8).optional(),
  events: z.array(TimelineEventSchema).min(1).max(24),
});
export type Timeline = z.output<typeof TimelineSchema>;

/** Positioned node inside `base-graph` (`col`/`row` layout is author-controlled). */
export const GraphNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  sub: z.string().optional(),
  tone: DataBlockToneSchema,
  col: z.number().int().min(0).max(11),
  row: z.number().int().min(0).max(11),
});
export type GraphNode = z.output<typeof GraphNodeSchema>;

/** Directed edge connecting two node IDs inside `base-graph`. */
export const GraphEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  label: z.string().optional(),
  dashed: z.boolean().default(false),
});
export type GraphEdge = z.output<typeof GraphEdgeSchema>;

/** Grid-positioned node-and-edge graph block (`base-graph`). */
export const GraphSchema = z.object({
  nodes: z.array(GraphNodeSchema).min(2).max(24),
  edges: z.array(GraphEdgeSchema).default([]),
});
export type Graph = z.output<typeof GraphSchema>;
