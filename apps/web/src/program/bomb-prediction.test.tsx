// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getBuiltinResolvedPreset } from '@mizar/hud-config';
import { PlayerRail } from '@mizar/hud-view';
import type { ProgramSnapshot } from '@mizar/protocol/program';
import { realProgramFixtures } from './fixtures/real-program-fixtures.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function makeSnapshot(options: {
  seq: number;
  bombState: 'planted' | 'exploded';
  roundPhase: 'live' | 'over';
  clockPhase: 'bomb' | 'over';
  remainingSeconds: number | null;
}): ProgramSnapshot {
  const base = structuredClone(realProgramFixtures['real-live-rich'].snapshot);
  const ctPlayer = base.payload.players.find((p) => p.side === 'CT');
  if (!ctPlayer) throw new Error('Expected CT player in live-round fixture');
  if (ctPlayer.state) ctPlayer.state.health = 100;

  return {
    ...base,
    cursor: { ...base.cursor, runtimeSeq: options.seq, programReceiveSequence: options.seq },
    payload: {
      ...base.payload,
      status: { ...base.payload.status, telemetry: 'fresh', identity: 'matched' },
      round: {
        phase: options.roundPhase,
        winnerSide: options.roundPhase === 'over' ? 'T' : 'unknown',
      },
      clock: { phase: options.clockPhase, endsInSeconds: options.remainingSeconds },
      bomb: {
        state: options.bombState,
        sourcePlayerId: null,
        explosion:
          options.remainingSeconds === null
            ? null
            : {
                remainingSeconds: options.remainingSeconds,
                durationSeconds: 40,
              },
        action: null,
      },
      bombDamage:
        options.bombState === 'planted'
          ? {
              status: 'available',
              reason: null,
              players: [
                {
                  sourcePlayerId: ctPlayer.sourcePlayerId,
                  status: 'predicted',
                  damage: 65,
                  hpAfter: 35,
                  lethal: false,
                },
              ],
            }
          : { status: 'unavailable', reason: 'inactive', players: [] },
    },
  };
}

describe('PlayerRail bomb prediction', () => {
  it('shows C4 preview during round-over save phase and preserves explosion handoff', () => {
    const preset = getBuiltinResolvedPreset();
    const settings = preset.widgets['team-ct-rail'];
    const placement = preset.layout.widgets['team-ct-rail'];
    const box = { left: 0, top: 0, width: 440, height: 478 };

    act(() => {
      root.render(
        <PlayerRail
          design="current"
          resolvedPreset={preset}
          widgetId="team-ct-rail"
          placement={placement}
          box={box}
          settings={settings}
          snapshot={makeSnapshot({
            seq: 100,
            bombState: 'planted',
            roundPhase: 'over',
            clockPhase: 'over',
            remainingSeconds: 4.5,
          })}
        />,
      );
    });

    const bar = container.querySelector('.player-rail__bomb-prediction');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('aria-label')).toBe('C4 HP preview: 65 damage, 35 HP remaining');

    act(() => {
      root.render(
        <PlayerRail
          design="current"
          resolvedPreset={preset}
          widgetId="team-ct-rail"
          placement={placement}
          box={box}
          settings={settings}
          snapshot={makeSnapshot({
            seq: 101,
            bombState: 'exploded',
            roundPhase: 'over',
            clockPhase: 'over',
            remainingSeconds: null,
          })}
        />,
      );
    });

    const echo = container.querySelector('[data-bomb-estimate-echo]');
    expect(echo).not.toBeNull();
    expect(echo?.getAttribute('data-bomb-estimate-echo')).toBe('surviving');
  });
});
