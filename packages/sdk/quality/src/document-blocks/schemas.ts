import { z } from 'zod';
import { ChartSourceSchema, MetricChartSchema } from './chart.ts';

/** Shared semantic tone vocabulary across built-in document data blocks. */
export const DataBlockToneSchema = z
  .enum(['accent', 'success', 'warning', 'danger', 'neutral'])
  .default('neutral');
export type DataBlockTone = z.output<typeof DataBlockToneSchema>;

/** Highlighted callout block (`callout`). */
export const CalloutSchema = z.object({
  tone: DataBlockToneSchema,
  title: z.string().optional(),
  body: z.string(),
});
export type Callout = z.output<typeof CalloutSchema>;

/** Single metric tile inside `metrics`. */
export const MetricItemSchema = z.object({
  label: z.string(),
  value: z.string(),
  hint: z.string().optional(),
  tone: DataBlockToneSchema,
  chart: MetricChartSchema.optional(),
});
export type MetricItem = z.output<typeof MetricItemSchema>;

/** Metric strip block (`metrics`). */
export const MetricsSchema = z
  .object({
    items: z.array(MetricItemSchema).min(1).max(12),
    /** Where the numbers come from. Needed where a tile has a chart. */
    source: ChartSourceSchema.optional(),
  })
  .superRefine(({ items, source }, context) => {
    if (source === undefined && items.some(({ chart }) => chart !== undefined))
      context.addIssue({
        code: 'custom',
        path: ['source'],
        message: 'a tile has a chart: say in source where the numbers come from and when',
      });
  });
export type Metrics = z.output<typeof MetricsSchema>;

/** Execution state of one step inside `flow`. */
export const FlowStateSchema = z.enum(['done', 'active', 'wait', 'fail']).default('wait');
export type FlowState = z.output<typeof FlowStateSchema>;

/** One step inside `flow`. */
export const FlowStepSchema = z.object({
  label: z.string(),
  sub: z.string().optional(),
  state: FlowStateSchema,
});
export type FlowStep = z.output<typeof FlowStepSchema>;

/** Sequential step flow block (`flow`). */
export const FlowSchema = z.object({
  steps: z.array(FlowStepSchema).min(2).max(12),
});
export type Flow = z.output<typeof FlowSchema>;

/** Legend key for `timeline`. */
export const TimelineLegendItemSchema = z.object({
  tone: DataBlockToneSchema,
  label: z.string(),
});
export type TimelineLegendItem = z.output<typeof TimelineLegendItemSchema>;

/** Single chronological entry inside `timeline`. */
export const TimelineEventSchema = z.object({
  date: z.string(),
  title: z.string(),
  body: z.string().optional(),
  tone: DataBlockToneSchema,
});
export type TimelineEvent = z.output<typeof TimelineEventSchema>;

/** Chronological timeline block (`timeline`). */
export const TimelineSchema = z.object({
  legend: z.array(TimelineLegendItemSchema).max(8).optional(),
  events: z.array(TimelineEventSchema).min(1).max(24),
});
export type Timeline = z.output<typeof TimelineSchema>;

/** Positioned node inside `graph` (`col`/`row` layout is author-controlled). */
export const GraphNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  sub: z.string().optional(),
  tone: DataBlockToneSchema,
  col: z.number().int().min(0).max(11),
  row: z.number().int().min(0).max(11),
});
export type GraphNode = z.output<typeof GraphNodeSchema>;

/** Directed edge connecting two node IDs inside `graph`. */
export const GraphEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  label: z.string().optional(),
  dashed: z.boolean().default(false),
});
export type GraphEdge = z.output<typeof GraphEdgeSchema>;

/** Grid-positioned node-and-edge graph block (`graph`). */
export const GraphSchema = z.object({
  nodes: z.array(GraphNodeSchema).min(2).max(24),
  edges: z.array(GraphEdgeSchema).default([]),
});
export type Graph = z.output<typeof GraphSchema>;
