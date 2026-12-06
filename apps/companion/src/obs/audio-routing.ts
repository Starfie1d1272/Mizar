import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  obsAudioBindingSchema,
  type ObsAudioRole,
  type ObsAudioRoutingStatus,
} from '@mizar/protocol/obs';
import type { ObsRpc } from './reconcile.js';
import { renameObsJournal } from './atomic-rename.js';
import { OBS_COLLECTION, obsObjects as records } from './desired-state.js';
import { AUDIO_KINDS as audioKinds } from './audio.js';
import {
  commentaryPreferenceSchema,
  legacyCommentaryPreferenceSchema,
  type CommentaryPreference,
} from './remote-commentary.js';

const roles = ['game', 'remoteCommentary', 'microphone'] as const;
const bindingsSchema = z.object({
  game: obsAudioBindingSchema.nullable(),
  remoteCommentary: obsAudioBindingSchema.nullable(),
  microphone: obsAudioBindingSchema.nullable(),
});
const stateSchema = z.object({
  schemaVersion: z.literal(2),
  revision: z.string().uuid(),
  mode: z.enum(['desktop', 'independent']),
  desktop: obsAudioBindingSchema.nullable(),
  desktopMicrophone: obsAudioBindingSchema.nullable(),
  bindings: bindingsSchema,
  commentary: commentaryPreferenceSchema,
  preferredMicrophone: z.string().min(1).nullable().default(null),
});
const legacySchema = stateSchema
  .omit({ schemaVersion: true, mode: true, commentary: true, preferredMicrophone: true })
  .extend({
    desktop: obsAudioBindingSchema.nullable().default(null),
    desktopMicrophone: obsAudioBindingSchema.nullable().default(null),
    lastDesktop: obsAudioBindingSchema.nullable().default(null),
    independentCommentaryDisabled: z.boolean().default(false),
  });
export type ObsAudioPreferences = z.infer<typeof stateSchema>;
type State = ObsAudioPreferences;
type Input = { inputUuid: string; inputName: string; inputKind: string };
const videoKinds = new Set(['game_capture', 'window_capture']);

/** Explicit input identities are revalidated against the current OBS collection. */
export class ObsAudioRouting {
  private listeners = new Set<() => void>();
  onChanged(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private state: State | undefined;
  private persisted = false;
  private writes: Promise<unknown> = Promise.resolve();
  private loading: Promise<State> | undefined;
  private readonly path: string;
  private readonly oldCommentaryPath: string;
  private confirmed = false;

  constructor(private readonly legacyPath: string) {
    this.path = legacyPath.replace(/\.json$/, '.v2.json');
    this.oldCommentaryPath = legacyPath.replace(/\.audio-routing\.json$/, '.commentary.json');
  }

  async confirmStartup() {
    this.confirmed = true;
    await this.preferences();
    await this.retireLegacy();
  }

  private async retireLegacy() {
    if (!this.confirmed || !this.persisted) return;
    await rm(this.legacyPath, { force: true });
    if (this.oldCommentaryPath !== this.legacyPath)
      await rm(this.oldCommentaryPath, { force: true });
  }

  private async persist(next: State) {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(next)}\n`, { mode: 0o600, flag: 'wx', flush: true });
      await renameObsJournal(temp, this.path);
      this.persisted = true;
    } finally {
      await rm(temp, { force: true });
    }
  }
  preferences(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.readPreferences().then((state) => (this.state = state));
    return this.loading;
  }
  private async readPreferences(): Promise<State> {
    const read = async (path: string): Promise<unknown> => {
      try {
        return JSON.parse(await readFile(path, 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    };
    try {
      const current = await read(this.path);
      if (current !== undefined) {
        const state = stateSchema.parse(current);
        this.persisted = true;
        return state;
      }
      const saved = await read(this.legacyPath);
      const legacyCommentary =
        this.oldCommentaryPath === this.legacyPath ? undefined : await read(this.oldCommentaryPath);
      const legacy = saved === undefined ? undefined : legacySchema.parse(saved);
      const modern =
        saved && typeof saved === 'object' && 'commentary' in saved
          ? stateSchema
              .omit({ schemaVersion: true })
              .extend({ commentary: legacyCommentaryPreferenceSchema })
              .parse(saved)
          : undefined;
      const managed = (binding: State['desktop']) =>
        binding?.collection === OBS_COLLECTION ? binding : null;
      const previousBindings = modern?.bindings ?? legacy?.bindings;
      const state = stateSchema.parse({
        schemaVersion: 2,
        revision: legacy?.revision ?? randomUUID(),
        mode:
          modern?.mode ??
          (legacy &&
          !legacy.desktop &&
          (legacy.lastDesktop ||
            legacy.independentCommentaryDisabled ||
            Object.values(legacy.bindings).some(Boolean))
            ? 'independent'
            : 'desktop'),
        desktop: managed(legacy?.desktop ?? legacy?.lastDesktop ?? null),
        desktopMicrophone: managed(legacy?.desktopMicrophone ?? null),
        bindings: {
          game: managed(previousBindings?.game ?? null),
          remoteCommentary: null,
          microphone: managed(previousBindings?.microphone ?? null),
        },
        commentary:
          modern?.commentary ??
          (legacyCommentary === undefined
            ? { mode: legacy?.independentCommentaryDisabled ? 'disabled' : 'autoTeamspeak' }
            : z.object({ preference: legacyCommentaryPreferenceSchema }).parse(legacyCommentary)
                .preference),
      });
      if (saved !== undefined || legacyCommentary !== undefined) {
        await this.persist(state);
        await this.retireLegacy();
      }
      return state;
    } catch (error) {
      throw new Error('audio_routing_storage_invalid', { cause: error });
    }
  }
  async enabled() {
    return Object.values((await this.preferences()).bindings).some(Boolean);
  }
  async gameBinding() {
    const state = await this.preferences();
    return {
      revision: state.revision,
      binding: state.mode === 'independent' ? state.bindings.game : null,
    };
  }
  async setCommentary(commentary: CommentaryPreference, revision: string) {
    const current = await this.preferences();
    if (current.revision !== revision) throw new Error('commentary_revision_changed');
    const next = await this.save(current, { ...current, commentary });
    return { revision: next.revision, preference: next.commentary };
  }
  save(current: State, target: State): Promise<State> {
    const task = this.writes.then(async () => {
      if (this.state !== current) throw new Error('audio_revision_changed');
      if (JSON.stringify(current) === JSON.stringify(target) && this.persisted) return current;
      const next = stateSchema.parse({ ...target, revision: randomUUID() });
      await this.persist(next);
      await this.retireLegacy();
      this.state = next;
      for (const listener of this.listeners) listener();
      return next;
    });
    this.writes = task.catch(() => undefined);
    return task;
  }

  private async inputs(obs: ObsRpc) {
    const version = await obs.call('GetVersion');
    const requests = version.availableRequests;
    if (
      !Array.isArray(requests) ||
      ![
        'GetInputList',
        'GetInputSettings',
        'GetSceneCollectionList',
        'GetSpecialInputs',
        'GetSceneList',
        'GetSceneItemList',
      ].every((name) => requests.includes(name))
    )
      throw new Error('audio_obs_capability_missing');
    const collection = (await obs.call('GetSceneCollectionList')).currentSceneCollectionName;
    if (typeof collection !== 'string' || !collection) throw new Error('audio_collection_unknown');
    const raw = (await obs.call('GetInputList')).inputs;
    if (!Array.isArray(raw)) throw new Error('audio_inputs_unknown');
    const inputs = records(raw).filter(
      (i): i is Input =>
        typeof i?.inputUuid === 'string' &&
        typeof i?.inputName === 'string' &&
        typeof i?.inputKind === 'string',
    );
    if (new Set(inputs.map((input) => input.inputUuid)).size !== inputs.length)
      throw new Error('audio_input_identity_ambiguous');
    const candidates: Input[] = [];
    for (const input of inputs) {
      if (audioKinds.has(input.inputKind)) candidates.push(input);
      else if (videoKinds.has(input.inputKind)) {
        const settings = (await obs.call('GetInputSettings', { inputUuid: input.inputUuid }))
          .inputSettings as Record<string, unknown>;
        if (settings?.capture_audio === true) candidates.push(input);
      }
    }
    return { collection, inputs, candidates };
  }
  async invalidBindings(obs: ObsRpc, endpoint: string): Promise<ObsAudioRole[]> {
    const state = await this.preferences();
    const { collection, candidates, inputs } = await this.inputs(obs);
    return roles.filter((role) => {
      const binding = state.bindings[role];
      return (
        binding !== null &&
        (binding.endpoint !== endpoint ||
          binding.collection !== collection ||
          ![...candidates, ...inputs.filter((input) => videoKinds.has(input.inputKind))].some(
            (input) =>
              input.inputUuid === binding.inputUuid && input.inputKind === binding.inputKind,
          ))
      );
    });
  }
  async read(obs: ObsRpc, endpoint: string): Promise<ObsAudioRoutingStatus> {
    const state = await this.preferences();
    const { collection, candidates, inputs } = await this.inputs(obs);
    const choices = candidates.map(({ inputName, inputKind, inputUuid }) => ({
      name: inputName,
      kind: inputKind,
      uuid: inputUuid,
    }));
    const bindings = Object.fromEntries(
      roles.map((role) => {
        const binding = state.bindings[role];
        if (!binding) return [role, null];
        const found = inputs.find(
          (i) =>
            i.inputUuid === binding.inputUuid &&
            i.inputKind === binding.inputKind &&
            collection === binding.collection &&
            endpoint === binding.endpoint,
        );
        return [role, { ...binding, valid: Boolean(found), name: found?.inputName ?? null }];
      }),
    ) as ObsAudioRoutingStatus['bindings'];
    const findings: string[] = [];
    return {
      revision: state.revision,
      endpoint,
      collection,
      mode: state.mode,
      desktop: state.mode === 'desktop' ? state.desktop : null,
      desktopMicrophone: state.desktopMicrophone
        ? {
            ...state.desktopMicrophone,
            valid:
              state.desktopMicrophone.endpoint === endpoint &&
              state.desktopMicrophone.collection === collection &&
              candidates.some(
                (input) =>
                  input.inputUuid === state.desktopMicrophone!.inputUuid &&
                  input.inputKind === state.desktopMicrophone!.inputKind,
              ),
            name:
              candidates.find(
                (input) =>
                  input.inputUuid === state.desktopMicrophone!.inputUuid &&
                  input.inputKind === state.desktopMicrophone!.inputKind,
              )?.inputName ?? null,
          }
        : null,
      independentCommentaryDisabled: state.commentary.mode === 'disabled',
      bindings,
      candidates: choices,
      findings,
    };
  }
}
