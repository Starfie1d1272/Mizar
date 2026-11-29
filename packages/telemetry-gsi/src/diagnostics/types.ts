export { MAX_GSI_DIAGNOSTICS as MAX_DIAGNOSTICS_PER_FRAME } from '@cs2-toolkit/gsi';

export type GsiDiagnosticCode =
  'INVALID_ROOT' | 'UNEXPECTED_BLOCK_SHAPE' | 'INVALID_FIELD' | 'UNKNOWN_GSI_ENUM';

export type GsiDiagnosticSeverity = 'warning' | 'error' | 'fatal';

export interface GsiDiagnostic {
  readonly code: GsiDiagnosticCode;
  readonly severity: GsiDiagnosticSeverity;
  readonly path: string;
}

export interface GsiDiagnosticBatch {
  readonly entries: readonly GsiDiagnostic[];
  readonly suppressedCount: number;
}
