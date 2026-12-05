import type { InventoryChange } from './inventory';
import type { Receipt, SyncRepository } from './sync';

export type StoredChange = InventoryChange & {
  id: string;
  createdAt: string;
  status: string;
  message?: string;
};

const WEB_STORAGE_KEY = 'inventory_changes_web_v1';

function generateId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = (Math.random() * 16) | 0;
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function readWebRows(): StoredChange[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(WEB_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeWebRows(rows: StoredChange[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  window.localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(rows));
}

export async function saveChange(change: InventoryChange): Promise<void> {
  const rows = readWebRows();
  rows.push({
    id: generateId(),
    createdAt: new Date().toISOString(),
    number: change.number,
    name: change.name,
    quantity: change.quantity,
    location: change.location,
    note: change.note,
    status: 'local',
    message: '',
  });
  writeWebRows(rows);
}

export async function listChanges(): Promise<StoredChange[]> {
  return [...readWebRows()].reverse();
}

export const syncRepository: SyncRepository = {
  async listForSync() {
    return readWebRows().filter(r => r.status === 'local' || r.status === 'sending' || r.status === 'accepted');
  },
  async markSending(id) {
    const rows = readWebRows();
    const target = rows.find(r => r.id === id && r.status === 'local');
    if (!target) return false;
    target.status = 'sending';
    writeWebRows(rows);
    return true;
  },
  async markReceipt(id: string, receipt: Receipt) {
    if (!['accepted', 'done', 'failed'].includes(receipt.status)) {
      throw new Error('처리 상태를 확인할 수 없습니다.');
    }
    const rows = readWebRows();
    const target = rows.find(r => r.id === id && (r.status === 'sending' || r.status === 'accepted'));
    if (target) {
      target.status = receipt.status;
      target.message = receipt.message ?? '';
      writeWebRows(rows);
    }
  },
};

export async function discardLocalChange(id: string): Promise<boolean> {
  const rows = readWebRows();
  const next = rows.filter(r => !(r.id === id && r.status === 'local'));
  if (next.length === rows.length) return false;
  writeWebRows(next);
  return true;
}
