import { Platform } from 'react-native';
import * as SQLite from 'expo-sqlite';
import * as Crypto from 'expo-crypto';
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
  if (typeof Crypto.randomUUID === 'function') return Crypto.randomUUID();
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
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

let database: Promise<SQLite.SQLiteDatabase> | undefined;

async function openDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (!database) {
    database = SQLite.openDatabaseAsync('inventory_changes.db')
      .then(async db => {
        await db.execAsync(`PRAGMA journal_mode = WAL;
          CREATE TABLE IF NOT EXISTS inventory_changes (
            id TEXT PRIMARY KEY NOT NULL,
            created_at TEXT NOT NULL,
            number TEXT NOT NULL,
            name TEXT NOT NULL,
            quantity TEXT NOT NULL,
            location TEXT NOT NULL,
            note TEXT NOT NULL,
            status TEXT NOT NULL,
            message TEXT NOT NULL DEFAULT ''
          );`);
        const columns = await db.getAllAsync<{ name: string }>('PRAGMA table_info(inventory_changes)');
        if (!columns.some(column => column.name === 'message')) {
          await db.execAsync("ALTER TABLE inventory_changes ADD COLUMN message TEXT NOT NULL DEFAULT ''");
        }
        return db;
      })
      .catch(error => {
        database = undefined;
        throw error;
      });
  }
  return database;
}

export async function saveChange(change: InventoryChange): Promise<void> {
  const row: StoredChange = {
    id: generateId(),
    createdAt: new Date().toISOString(),
    number: change.number,
    name: change.name,
    quantity: change.quantity,
    location: change.location,
    note: change.note,
    status: 'local',
    message: '',
  };
  if (Platform.OS === 'web') {
    const rows = readWebRows();
    rows.push(row);
    writeWebRows(rows);
    return;
  }
  const db = await openDatabase();
  await db.runAsync(
    `INSERT INTO inventory_changes
      (id,created_at,number,name,quantity,location,note,status) VALUES (?,?,?,?,?,?,?,?)`,
    row.id,
    row.createdAt,
    row.number,
    row.name,
    row.quantity,
    row.location,
    row.note,
    'local',
  );
}

export async function listChanges(): Promise<StoredChange[]> {
  if (Platform.OS === 'web') {
    return [...readWebRows()].reverse();
  }
  const db = await openDatabase();
  return db.getAllAsync<StoredChange>(
    `SELECT id,created_at AS createdAt,number,name,quantity,location,note,status,message
     FROM inventory_changes ORDER BY rowid DESC`,
  );
}

export const syncRepository: SyncRepository = {
  async listForSync() {
    if (Platform.OS === 'web') {
      return readWebRows().filter(r => r.status === 'local' || r.status === 'sending' || r.status === 'accepted');
    }
    const db = await openDatabase();
    return db.getAllAsync<StoredChange>(
      `SELECT id,created_at AS createdAt,number,name,quantity,location,note,status,message
       FROM inventory_changes WHERE status IN ('local','sending','accepted') ORDER BY rowid ASC`,
    );
  },
  async markSending(id) {
    if (Platform.OS === 'web') {
      const rows = readWebRows();
      const target = rows.find(r => r.id === id && r.status === 'local');
      if (!target) return false;
      target.status = 'sending';
      writeWebRows(rows);
      return true;
    }
    const db = await openDatabase();
    const result = await db.runAsync("UPDATE inventory_changes SET status='sending' WHERE id=? AND status='local'", id);
    return result.changes === 1;
  },
  async markReceipt(id: string, receipt: Receipt) {
    if (!['accepted', 'done', 'failed'].includes(receipt.status)) {
      throw new Error('처리 상태를 확인할 수 없습니다.');
    }
    if (Platform.OS === 'web') {
      const rows = readWebRows();
      const target = rows.find(r => r.id === id && (r.status === 'sending' || r.status === 'accepted'));
      if (target) {
        target.status = receipt.status;
        target.message = receipt.message ?? '';
        writeWebRows(rows);
      }
      return;
    }
    const db = await openDatabase();
    await db.runAsync(
      "UPDATE inventory_changes SET status=?, message=? WHERE id=? AND status IN ('sending','accepted')",
      receipt.status,
      receipt.message ?? '',
      id,
    );
  },
};

export async function discardLocalChange(id: string): Promise<boolean> {
  if (Platform.OS === 'web') {
    const rows = readWebRows();
    const next = rows.filter(r => !(r.id === id && r.status === 'local'));
    if (next.length === rows.length) return false;
    writeWebRows(next);
    return true;
  }
  const db = await openDatabase();
  const result = await db.runAsync("DELETE FROM inventory_changes WHERE id = ? AND status = 'local'", id);
  return result.changes === 1;
}
