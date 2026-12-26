import { SerialCommitQueue } from '../infrastructure/serial-commit.js';

/**
 * Shared by configuration commits and resource providers. A provider must check
 * usages and mark the exact version unavailable inside the same operation;
 * physical cleanup may run after it returns.
 */
export class BroadcastReferenceQueue {
  private readonly queue = new SerialCommitQueue();

  run<T>(operation: () => Promise<T>): Promise<T> {
    return this.queue.run(operation);
  }
}
