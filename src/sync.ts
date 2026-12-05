import type { StoredChange } from './queue';

export type RemoteStatus = 'accepted' | 'done' | 'failed';
export type Receipt = { status: RemoteStatus; message?: string };

// The transport must deduplicate submissions by the supplied request ID.
export interface Transport {
  submit(change: StoredChange): Promise<Receipt>;
  check(id: string): Promise<Receipt>;
}

export interface SyncRepository {
  listForSync(): Promise<StoredChange[]>;
  markSending(id: string): Promise<boolean>;
  markReceipt(id: string, receipt: Receipt): Promise<void>;
}

// A lost response leaves the same ID in "sending" so a later retry cannot
// create a second logical request. A server receipt is not an Excel receipt.
export async function synchronize(repository: SyncRepository, transport: Transport): Promise<void> {
  for (const change of await repository.listForSync()) {
    try {
      if (change.status === 'local') {
        if (!await repository.markSending(change.id)) continue;
        await repository.markReceipt(change.id, await transport.submit({ ...change, status: 'sending' }));
      } else if (change.status === 'sending') {
        await repository.markReceipt(change.id, await transport.submit(change));
      } else if (change.status === 'accepted') {
        await repository.markReceipt(change.id, await transport.check(change.id));
      }
    } catch {
      // Leave the durable state unchanged so a later connection can retry.
    }
  }
}
