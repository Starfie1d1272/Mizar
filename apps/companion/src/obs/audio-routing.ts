import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  obsAudioBindingSchema,
  type ObsAudioBindCommand,
  type ObsAudioRole,
  type ObsAudioRoutingStatus,
} from '@mizar/protocol/obs';
import type { ObsRpc } from './reconcile.js';
import { OBS_COLLECTION, obsObjects as records } from './desired-state.js';
import { AUDIO_KINDS as audioKinds } from './audio.js';
import { commentaryPreferenceSchema, type CommentaryPreference } from './remote-commentary.js';

const roles = ['game', 'remoteCommentary', 'microphone'] as const;
const bindingsSchema = z.object({
  game: obsAudioBindingSchema.nullable(),
  remoteCommentary: obsAudioBindingSchema.nullable(),
  microphone: obsAudioBindingSchema.nullable(),
});
const stateSchema = z.object({
  revision: z.string().uuid(),
  mode: z.enum(['desktop', 'independent']),
  desktop: obsAudioBindingSchema.nullable(),
  desktopMicrophone: obsAudioBindingSchema.nullable(),
  bindings: bindingsSchema,
  commentary: commentaryPreferenceSchema,
});
const legacySchema = stateSchema.omit({ mode: true, commentary: true }).extend({
  desktop: obsAudioBindingSchema.nullable().default(null),
  desktopMicrophone: obsAudioBindingSchema.nullable().default(null),
  lastDesktop: obsAudioBindingSchema.nullable().default(null),
  independentCommentaryDisabled: z.boolean().default(false),
});
export type ObsAudioPreferences = z.infer<typeof stateSchema>;
type State = ObsAudioPreferences;
type Input = { inputUuid: string; inputName: string; inputKind: string };
const videoKinds = new Set(['game_capture', 'window_capture']);

/** Explicit identities are revalidated against OBS; selection tokens expire and contain no PID. */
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
  private selections = new Map<
    string,
    { input: Input; collection: string; endpoint: string; until: number }
  >();
  constructor(
    private readonly path: string,
    private readonly now = Date.now,
  ) {}
  invalidateSelections() {
    this.selections.clear();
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
      const saved = await read(this.path);
      if (saved && typeof saved === 'object' && 'commentary' in saved) {
        const state = stateSchema.parse(saved);
        this.persisted = true;
        return state;
      }
      const legacy = saved === undefined ? undefined : legacySchema.parse(saved);
      const legacyPath = this.path.replace(/\.audio-routing\.json$/, '.commentary.json');
      const commentary = legacyPath === this.path ? undefined : await read(legacyPath);
      const legacyCommentary =
        commentary === undefined
          ? undefined
          : z.object({ preference: commentaryPreferenceSchema }).parse(commentary).preference;
      return stateSchema.parse({
        revision: legacy?.revision ?? randomUUID(),
        mode:
          legacy &&
          !legacy.desktop &&
          (legacy.lastDesktop ||
            legacy.independentCommentaryDisabled ||
            Object.values(legacy.bindings).some(Boolean))
            ? 'independent'
            : 'desktop',
        desktop: legacy?.desktop ?? legacy?.lastDesktop ?? null,
        desktopMicrophone: legacy?.desktopMicrophone ?? null,
        bindings: legacy?.bindings ?? { game: null, remoteCommentary: null, microphone: null },
        commentary: legacyCommentary ?? {
          mode: legacy?.independentCommentaryDisabled ? 'disabled' : 'autoTeamspeak',
        },
      });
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
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
        await rename(temp, this.path);
      } finally {
        await rm(temp, { force: true });
      }
      this.state = next;
      this.persisted = true;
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
    for (const [id, selection] of this.selections)
      if (selection.until <= this.now()) this.selections.delete(id);
    const choices = candidates.map((input) => {
      const selectionId = randomUUID();
      this.selections.set(selectionId, { input, collection, endpoint, until: this.now() + 30_000 });
      return { selectionId, name: input.inputName, kind: input.inputKind, uuid: input.inputUuid };
    });
    while (this.selections.size > 2048)
      this.selections.delete(this.selections.keys().next().value!);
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
  isDesktopSelection(id: string, status: ObsAudioRoutingStatus): boolean {
    const selected = this.selections.get(id);
    return Boolean(
      selected &&
      selected.until > this.now() &&
      selected.endpoint === status.endpoint &&
      selected.collection === status.collection &&
      selected.input.inputKind === 'wasapi_output_capture' &&
      selected.input.inputName === '桌面声音',
    );
  }
  async bind(obs: ObsRpc, command: ObsAudioBindCommand, endpoint: string) {
    const state = await this.preferences();
    const collection = (await obs.call('GetSceneCollectionList')).currentSceneCollectionName;
    if (
      typeof collection !== 'string' ||
      (collection === OBS_COLLECTION && command.role !== 'remoteCommentary')
    )
      throw new Error('audio_managed_roles_required');
    if (state.revision !== command.revision) throw new Error('audio_revision_changed');
    let binding: State['bindings'][ObsAudioRole] = null;
    if (command.selectionId) {
      const selected = this.selections.get(command.selectionId);
      if (!selected || selected.until <= this.now()) throw new Error('audio_selection_expired');
      const current = await this.inputs(obs);
      const input = current.candidates.find(
        (i) => i.inputUuid === selected.input.inputUuid && i.inputKind === selected.input.inputKind,
      );
      if (
        !input ||
        current.collection !== collection ||
        current.collection !== selected.collection ||
        endpoint !== selected.endpoint
      )
        throw new Error('audio_selection_changed');
      if (
        collection === OBS_COLLECTION &&
        ['桌面声音', '游戏声音', '麦克风'].includes(input.inputName)
      )
        throw new Error('audio_binding_duplicate');
      if (
        roles.some(
          (role) =>
            role !== command.role &&
            state.bindings[role]?.inputUuid === input.inputUuid &&
            state.bindings[role]?.collection === current.collection,
        )
      )
        throw new Error('audio_binding_duplicate');
      binding = {
        inputUuid: input.inputUuid,
        inputKind: input.inputKind,
        collection: current.collection,
        endpoint,
      };
    }
    if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== collection)
      throw new Error('audio_selection_changed');
    await this.save(state, {
      ...state,
      mode: collection === OBS_COLLECTION ? state.mode : 'independent',
      bindings: { ...state.bindings, [command.role]: binding },
      commentary:
        command.role !== 'remoteCommentary'
          ? state.commentary
          : binding
            ? {
                mode: 'existingInput',
                binding: {
                  endpoint: binding.endpoint,
                  collection: binding.collection,
                  inputUuid: binding.inputUuid,
                },
              }
            : { mode: 'disabled' },
    });
  }
}
