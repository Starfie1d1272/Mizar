import { z } from 'zod';
import { playerStatisticsSchema } from './statistics.js';
import { programPayloadSchema } from './program.js';
import { projectionCursorSchema } from './shared.js';

export const productionExitEvidenceSchema = z.object({
  obsExitState: z.enum(['idle', 'pending', 'confirmed', 'unconfirmed']),
});
export type ProductionExitEvidence = z.infer<typeof productionExitEvidenceSchema>;

/** One ordered registry shared by the operator, Program hosts and OBS reconciliation. */
export const PROGRAM_SCENES = [
  { id: 'waiting', title: '赛前等待', path: '/program/waiting', mode: 'full_screen_graphic' },
  { id: 'matchup', title: '对阵', path: '/program/matchup', mode: 'gameplay_overlay' },
  { id: 'bp', title: 'BP', path: '/program/bp', mode: 'full_screen_graphic' },
  { id: 'gameplay', title: '游戏画面', path: '/program', mode: 'gameplay_overlay' },
  { id: 'halftime', title: '半场', path: '/program/halftime', mode: 'full_screen_graphic' },
  { id: 'map_result', title: '单图结果', path: '/program/map-result', mode: 'full_screen_graphic' },
  { id: 'intermap', title: '图间', path: '/program/intermap', mode: 'full_screen_graphic' },
  {
    id: 'match_result',
    title: '整场结果',
    path: '/program/match-result',
    mode: 'full_screen_graphic',
  },
] as const;

export const programSceneIdSchema = z.enum(
  PROGRAM_SCENES.map((scene) => scene.id) as [
    (typeof PROGRAM_SCENES)[number]['id'],
    ...(typeof PROGRAM_SCENES)[number]['id'][],
  ],
);
export type ProgramSceneId = z.infer<typeof programSceneIdSchema>;
export type ProgramScene = (typeof PROGRAM_SCENES)[number];

/** Shared presentation policy; provider names and execution stay in their adapters. */
export type ProgramTransition = {
  readonly kind: 'cut' | 'fade';
  readonly durationMs: number;
};
export function programTransition(
  from: ProgramSceneId,
  to: ProgramSceneId,
  immediate = false,
): ProgramTransition {
  if (immediate || from === to || (from === 'matchup' && to === 'gameplay'))
    return { kind: 'cut', durationMs: 0 };
  return { kind: 'fade', durationMs: to === 'gameplay' ? 150 : 300 };
}

export function programScene(id: ProgramSceneId): ProgramScene {
  return PROGRAM_SCENES.find((scene) => scene.id === id)!;
}

export function programSceneForPath(path: string): ProgramScene | undefined {
  return PROGRAM_SCENES.find((scene) => scene.path === path);
}

export const programPhaseSchema = z.enum([
  'prematch',
  'warmup',
  'gameplay',
  'halftime',
  'overtime_break',
  'intermap',
  'postmatch',
]);
export type ProgramPhase = z.infer<typeof programPhaseSchema>;

export const programSceneStateSchema = z.object({
  schemaVersion: z.literal('mizar.program-scenes.v1'),
  active: programSceneIdSchema,
  observedActive: programSceneIdSchema.nullable().optional(),
  // Read-only lifecycle eligibility for presentation within the selected scene.
  productionActive: z.boolean().optional(),
  bpCompact: z.enum(['off', 'on', 'unknown']).optional(),
  bpCompactTarget: z.enum(['managed', 'external']).optional(),
  revision: z.string().min(1),
  // Opening identity survives unrelated control revisions and leaving its source.
  introRevision: z.string().min(1).optional(),
  preparing: z.object({ target: programSceneIdSchema, revision: z.string().min(1) }).optional(),
  available: z.array(programSceneIdSchema),
  director: z
    .object({
      mode: z.enum(['auto', 'manual', 'blocked', 'preparation']),
      phase: programPhaseSchema.optional(),
      intent: z.enum(['auto', 'manual']).optional(),
      readiness: z.enum(['ready', 'waiting']).optional(),
      temporaryTakeover: z.boolean().optional(),
      // Shared program intent, including the next Take and its condition.
      next: programSceneIdSchema.nullable(),
      nextStatus: z.enum(['predicted', 'awaiting', 'complete']).optional(),
      nextReason: z.string().nullable().optional(),
      // A target admitted by the Director timing gates; manual hold still prevents execution.
      readyToTake: programSceneIdSchema.nullable().optional(),
      reason: z.string().nullable(),
      // Telemetry is unavailable, with no conflicting context or identity.
      blockCause: z.enum(['telemetry']).nullable().optional(),
      warmupScene: z.enum(['waiting', 'gameplay']).optional(),
      introDurationMs: z.number().nonnegative(),
      sceneElapsedMs: z.number().nonnegative(),
      gg: z
        .object({ mapEpoch: z.number().int().nonnegative(), remainingMs: z.number().nonnegative() })
        .nullable()
        .optional(),
    })
    .optional(),
  blocked: z.partialRecord(programSceneIdSchema, z.string()),
});
export type ProgramSceneState = z.infer<typeof programSceneStateSchema>;

/** Presentation is deliberately narrower than the live Program channel. */
const summaryPlayerSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  identityPending: z.literal(true).optional(),
  kills: z.number().nullable(),
  assists: z.number().nullable(),
  deaths: z.number().nullable(),
  statistics: playerStatisticsSchema,
});
export const mapSummarySchema = z.object({
  matchId: z.string(),
  mapOrder: z.number().int().positive(),
  mapName: z.string(),
  cursor: projectionCursorSchema,
  boundary: z.enum(['halftime', 'overtime_break']).optional(),
  score: z.object({ a: z.number().nullable(), b: z.number().nullable() }),
  players: z.object({
    a: z.array(summaryPlayerSchema).max(5),
    b: z.array(summaryPlayerSchema).max(5),
  }),
});
export type MapSummary = z.infer<typeof mapSummarySchema>;
const scheduleCardSchema = z.object({
  matchId: z.string(),
  a: z.string(),
  b: z.string(),
  scheduledAt: z.string().nullable(),
  stage: z.string(),
  format: z.string(),
  score: z.string().nullable(),
});
export const programPresentationSchema = z
  .object({
    schemaVersion: z.literal('mizar.program-presentation.v2'),
    packageId: z.literal('builtin:mizar-default'),
    match: programPayloadSchema.shape.match,
    series: programPayloadSchema.shape.series,
    seriesWinner: z.enum(['a', 'b']).nullable().default(null),
    halftime: mapSummarySchema.nullable(),
    intermap: mapSummarySchema.optional(),
    completed: z.array(mapSummarySchema).max(5),
    eventLogoUrl: z.string().nullable(),
    scheduledAt: z.string().nullable(),
    previous: scheduleCardSchema.nullable(),
    next: scheduleCardSchema.nullable(),
  })
  .strict();
export type ProgramPresentation = z.infer<typeof programPresentationSchema>;

/** Private, read-only production guidance; no canonical match state. */
export interface ProductionGuidance {
  matchId: string | null;
  phase: 'pre_match' | 'live' | 'map_end' | 'match_end';
  task: string;
  nextStep: string;
  currentMap: string | null;
  nextMap: string | null;
  result: string | null;
  interMapReminder: boolean;
  rivalhubUrl: string | null;
  broadcastAssigned: boolean;
  bilibili: 'live' | 'offline' | 'unknown' | 'unconfigured';
}
