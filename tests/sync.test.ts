import test from 'node:test';
import assert from 'node:assert/strict';
import { synchronize, type Receipt, type SyncRepository, type Transport } from '../src/sync.ts';
import type { StoredChange } from '../src/queue.ts';

function setup() {
  const row: StoredChange = { id: '123', number: '123456789', name: '', quantity: '+2', location: '', note: '', createdAt: '2026-01-01', status: 'local' };
  const repository: SyncRepository = {
    async listForSync() { return [{ ...row }]; },
    async markSending(id) { if (row.id !== id || row.status !== 'local') return false; row.status = 'sending'; return true; },
    async markReceipt(_id, receipt) { row.status = receipt.status; },
  };
  return { row, repository };
}

test('a lost response retries the same request and waits for PC confirmation', async () => {
  const { row, repository } = setup(); const ids: string[] = [];
  let attempt = 0;
  const transport: Transport = {
    async submit(change) { ids.push(change.id); if (++attempt === 1) throw new Error('network lost'); return { status: 'accepted' }; },
    async check() { return { status: 'done' }; },
  };
  await synchronize(repository, transport); assert.equal(row.status, 'sending');
  await synchronize(repository, transport); assert.equal(row.status, 'accepted');
  assert.deepEqual(ids, ['123', '123']);
  await synchronize(repository, transport); assert.equal(row.status, 'done');
});

test('a deleted unsent request is not submitted', async () => {
  const { repository } = setup();
  repository.markSending = async () => false;
  let submitted = false;
  const transport: Transport = { async submit() { submitted = true; return { status: 'accepted' }; }, async check() { return { status: 'done' }; } };
  await synchronize(repository, transport); assert.equal(submitted, false);
});

test('a PC rejection is preserved separately from successful delivery', async () => {
  const { row, repository } = setup();
  const rejected: Receipt = { status: 'failed', message: '재고번호 중복' };
  const transport: Transport = { async submit() { return { status: 'accepted' }; }, async check() { return rejected; } };
  await synchronize(repository, transport); assert.equal(row.status, 'accepted');
  await synchronize(repository, transport); assert.equal(row.status, 'failed');
});
