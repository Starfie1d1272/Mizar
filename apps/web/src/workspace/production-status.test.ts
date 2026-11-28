import { expect, it } from 'vitest';
import { resolveProductionStreamNotice } from './ProductionStatus';

it('distinguishes streaming+recording, recording+assigned, and recording-only', () => {
  // Streaming active + recording active -> no "本地录像中" or idle reminder
  expect(
    resolveProductionStreamNotice({
      broadcastAssigned: true,
      isLiveProduction: true,
      connected: true,
      streamPhase: 'active',
      recording: true,
    }),
  ).toEqual({ text: null, isReminder: false });

  // Recording only + broadcast assigned -> dual-state reminder
  expect(
    resolveProductionStreamNotice({
      broadcastAssigned: true,
      isLiveProduction: true,
      connected: true,
      streamPhase: 'idle',
      recording: true,
    }),
  ).toEqual({ text: '本地录像中 · OBS 未推流，请核对是否需要开播', isReminder: true });

  // Recording only + no broadcast assigned -> neutral recording state
  expect(
    resolveProductionStreamNotice({
      broadcastAssigned: false,
      isLiveProduction: true,
      connected: true,
      streamPhase: 'idle',
      recording: true,
    }),
  ).toEqual({ text: '本地录像中', isReminder: false });
});
