import { Buffer } from 'node:buffer';
export interface BoundedZipPolicy {
  archiveBytes: number;
  files: number;
  totalBytes: number;
  entryBytes(name: string): number;
  path(name: string): void;
  error: string;
  canonical?: boolean;
  allowDirectory?: boolean;
}
export function readBoundedZip(archive: Buffer, policy: BoundedZipPolicy): Map<string, Buffer>;
