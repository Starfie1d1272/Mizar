import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { appendFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDocumentDiagnosticEvent } from '@mizar/protocol';
import { diagnosticValue } from './diagnostic-value.js';
export { diagnosticValue } from './diagnostic-value.js';

export const SESSION_LIMITS = {
  segmentBytes: 5 * 1024 * 1024,
  segments: 10,
  pendingBytes: 2 * 1024 * 1024,
};
type Context = {
  requestId: string;
  browserOperationId: string | null;
  taskId?: string | null;
  attemptId?: string | null;
  parentOperationId?: string | null;
  trigger?: 'user' | 'system' | 'unattributed';
};

export class SessionJournal {
  readonly sessionId = randomUUID();
  readonly hostStartupSessionId: string | null;
  private readonly context = new AsyncLocalStorage<Context>();
  private readonly listeners = new Set<(line: string) => void>();
  private writer: Promise<void> = Promise.resolve();
  private name = '';
  private size = 0;
  private sequence = 0;
  private committedSequence = 0;
  private pendingBytes = 0;
  private pendingRecords = 0;
  private dropped = 0;
  private failures = 0;
  private rotatedSegments = 0;
  private writeError: unknown = null;
  private closed = false;
  private closing: Promise<void> | undefined;
  private readonly identity: {
    appVersion: string | null;
    gitSha: string | null;
    artifactSha256: string | null;
  };

  constructor(
    private readonly directory: string,
    identity: {
      appVersion?: string | null;
      gitSha?: string | null;
      artifactSha256?: string | null;
      hostStartupSessionId?: string | null;
    } = {},
  ) {
    this.hostStartupSessionId =
      identity.hostStartupSessionId ?? process.env.MIZAR_STARTUP_SESSION_ID ?? null;
    this.identity = {
      appVersion: identity.appVersion ?? process.env.MIZAR_APP_VERSION ?? null,
      gitSha: identity.gitSha ?? null,
      artifactSha256: identity.artifactSha256 ?? null,
    };
    this.writer = this.initialize();
    this.record('session_start', { limits: SESSION_LIMITS });
  }
  withRequest<T>(context: Context, run: () => T): T {
    return this.context.run(context, run);
  }
  withSystem<T>(run: () => T): T {
    return this.context.exit(run);
  }
  subscribe(listener: (line: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  record(stage: string, evidence: unknown): void {
    void this.enqueue(stage, evidence).catch(() => undefined);
  }
  recordCommitted(stage: string, evidence: unknown): Promise<number> {
    return this.enqueue(stage, evidence);
  }
  async recordDocumentCommitted(value: unknown): Promise<string> {
    if (!isDocumentDiagnosticEvent(value) || Buffer.byteLength(JSON.stringify(value)) > 32768)
      throw new Error('document_event_invalid');
    await this.enqueue(value.kind, value.evidence, value);
    return value.eventId;
  }
  private enqueue(stage: string, evidence: unknown, document?: object): Promise<number> {
    if (this.closed) return Promise.reject(new Error('session_journal_closed'));
    const sequence = ++this.sequence;
    const time = new Date().toISOString();
    let line: string;
    try {
      line =
        JSON.stringify({
          schema: 'mizar-diagnostic-event/2',
          eventId: `${this.sessionId}:${sequence}`,
          producerKind: 'companion',
          producerRunId: this.sessionId,
          sequence,
          kind: stage,
          stage,
          time,
          observedAt: time,
          recordedAt: time,
          startupSessionId: this.sessionId,
          hostStartupSessionId: this.hostStartupSessionId,
          ...this.identity,
          ...this.context.getStore(),
          evidence: diagnosticValue(evidence),
          ...(document ? (diagnosticValue(document) as object) : {}),
        }) + '\n';
    } catch (error) {
      return Promise.reject(error);
    }
    const bytes = Buffer.byteLength(line);
    if (
      bytes > SESSION_LIMITS.segmentBytes ||
      this.pendingBytes + bytes > SESSION_LIMITS.pendingBytes
    ) {
      this.dropped++;
      return Promise.reject(new Error('session_journal_pending_budget'));
    }
    this.pendingBytes += bytes;
    this.pendingRecords++;
    const operation = this.writer.then(async () => {
      if (!this.name || this.size + bytes > SESSION_LIMITS.segmentBytes) await this.rotate();
      const segmentLine =
        this.size === 0
          ? JSON.stringify({
              ...JSON.parse(line),
              journalRetention: {
                rotatedSegments: this.rotatedSegments,
                writeFailures: this.failures,
                dropped: this.dropped,
              },
            }) + '\n'
          : line;
      await appendFile(join(this.directory, this.name), segmentLine, { mode: 0o600 });
      this.size += Buffer.byteLength(segmentLine);
      this.committedSequence = sequence;
      this.writeError = null;
      for (const listener of this.listeners) {
        try {
          listener(line);
        } catch {
          /* Observers do not own the journal. */
        }
      }
      return sequence;
    });
    this.writer = operation
      .then(
        () => undefined,
        (error: unknown) => {
          this.failures++;
          this.writeError = diagnosticValue(error);
        },
      )
      .finally(() => {
        this.pendingBytes -= bytes;
        this.pendingRecords--;
      });
    return operation;
  }
  private async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    for (const entry of await readdir(this.directory)) {
      if (
        /^retention-.*\.json$/.test(entry) ||
        [
          'session-retention.json',
          'incident-pins.json',
          'host-pins',
          'diagnostic-outbox',
          'performance-pending',
        ].includes(entry)
      )
        await rm(join(this.directory, entry), { recursive: true, force: true }).catch(
          (error: unknown) => {
            this.writeError = diagnosticValue(error);
          },
        );
    }
    await this.prune(SESSION_LIMITS.segments).catch(() => undefined);
  }
  /** Returns the bytes still on disk; one undeletable old file never stops the rest. */
  private async prune(keep: number): Promise<number> {
    const files = (
      await Promise.all(
        (await readdir(this.directory))
          .filter((name) => /^session-.*\.ndjson$/.test(name))
          .map(async (name) => ({
            name,
            info: await stat(join(this.directory, name)).catch(() => undefined),
          })),
      )
    ).filter((file): file is { name: string; info: Stats } => file.info !== undefined);
    files.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
    let retained = 0;
    let remaining = 0;
    for (const file of files) {
      if (
        file.info.isFile() &&
        file.info.size <= SESSION_LIMITS.segmentBytes &&
        retained++ < keep
      ) {
        remaining += file.info.size;
        continue;
      }
      try {
        await rm(join(this.directory, file.name), { force: true });
        this.rotatedSegments++;
      } catch (error) {
        remaining += file.info.size;
        this.writeError = diagnosticValue(error);
      }
    }
    return remaining;
  }
  private async rotate(): Promise<void> {
    const remaining = await this.prune(SESSION_LIMITS.segments - 1);
    // Over budget (for example an undeletable old file): skip this write, keep running.
    if (
      remaining + SESSION_LIMITS.segmentBytes >
      SESSION_LIMITS.segments * SESSION_LIMITS.segmentBytes
    )
      throw new Error('session_journal_disk_budget');
    this.name = `session-${Date.now()}-${randomUUID().slice(0, 8)}.ndjson`;
    this.size = 0;
  }
  write(line: string): void {
    try {
      this.record('service_log', JSON.parse(line));
    } catch {
      this.record('service_log', { text: line });
    }
  }
  async flush(): Promise<void> {
    await this.writer;
  }
  health() {
    return {
      sessionId: this.sessionId,
      sequence: this.sequence,
      committedSequence: this.committedSequence,
      pendingRecords: this.pendingRecords,
      pendingBytes: this.pendingBytes,
      dropped: this.dropped,
      rotatedSegments: this.rotatedSegments,
      writeFailures: this.failures,
      writeError: this.writeError,
      closed: this.closed,
    };
  }
  close(): Promise<void> {
    if (!this.closing) {
      this.record('session_end', this.health());
      this.closed = true;
      this.closing = this.flush();
    }
    return this.closing;
  }
}
