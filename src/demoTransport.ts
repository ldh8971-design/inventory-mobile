import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import type { Receipt, Transport } from './sync';
import type { StoredChange } from './queue';

export type Connection = { url: string; code: string };

export type InventoryItem = {
  number: string;
  name: string;
  quantity: string | number | null;
  location: string | null;
  semi_location?: string | null;
  note?: string | null;
  date?: string | null;
};

export type CandidateItem = {
  row?: number;
  number: string;
  name: string;
};

export type LookupResult =
  | { status: 'found'; item: InventoryItem }
  | { status: 'conflict'; message: string; candidates?: CandidateItem[] }
  | { status: 'ambiguous'; message: string; candidates?: CandidateItem[] }
  | { status: 'new_item'; message: string; parsed?: { display: string; is_full: boolean } };

export type SearchResult = {
  status: 'ok';
  query: string;
  count: number;
  items: InventoryItem[];
};

const configKey = 'inventory_connection_v2';
const legacyConfigKey = 'inventory_demo_connection_v1';

export function isAppsScriptUrl(url: string): boolean {
  return /^https:\/\/script\.google\.com\/macros\//i.test(url.trim());
}

export function validateConnection(url: string, code: string): Connection {
  const address = url.trim().replace(/\/+$/, '');
  const trimmedCode = code.trim();

  if (trimmedCode.length < 8) {
    throw new Error('연결 코드(8자리 이상)를 입력하세요.');
  }

  // Google Apps Script or Cloud Relay over HTTPS
  if (/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[^\s]*)?$/i.test(address)) {
    return { url: address, code: trimmedCode };
  }

  // Local / LAN test server over private HTTP
  const match = /^http:\/\/([a-z0-9.]+)(?::(\d{1,5}))?$/i.exec(address);
  if (!match) {
    throw new Error('구글 Apps Script는 https://script.google.com/... 주소, 로컬 테스트는 http://192.168.x.x:8765 형식으로 입력하세요.');
  }
  const host = match[1].toLowerCase();
  const privateAddress =
    /^10(?:\.\d{1,3}){3}$/.test(host) ||
    /^192\.168(?:\.\d{1,3}){2}$/.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/.test(host) ||
    host === 'localhost';
  if (
    !privateAddress ||
    (host !== 'localhost' && host.split('.').some(part => Number(part) > 255)) ||
    (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))
  ) {
    throw new Error('외부 인터넷(모바일 데이터) 연결은 반드시 https:// 주소만 사용할 수 있습니다.');
  }
  return { url: `http://${host}${match[2] ? ':' + match[2] : ''}`, code: trimmedCode };
}

export async function loadConnection(): Promise<Connection | null> {
  const raw =
    Platform.OS === 'web'
      ? (typeof window !== 'undefined' ? window.localStorage.getItem(configKey) : null)
      : (await SecureStore.getItemAsync(configKey)) ?? (await SecureStore.getItemAsync(legacyConfigKey));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return validateConnection(parsed.url, parsed.code);
  } catch {
    return null;
  }
}

export async function saveConnection(connection: Connection): Promise<void> {
  const serialized = JSON.stringify(connection);
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined') window.localStorage.setItem(configKey, serialized);
    return;
  }
  await SecureStore.setItemAsync(configKey, serialized);
}

async function appsScriptCall<T>(connection: Connection, action: string, extra: Record<string, unknown> = {}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    // Use text/plain so browsers send a CORS simple request without OPTIONS preflight!
    const response = await fetch(connection.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, token: connection.code, ...extra }),
      redirect: 'follow',
      signal: controller.signal,
    });
    const textBody = await response.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(textBody);
    } catch {
      throw new Error('구글 Apps Script 응답을 읽지 못했습니다. 배포 권한(모든 사용자)을 확인하세요.');
    }
    if (!response.ok || typeof payload.error === 'string') {
      throw new Error(typeof payload.error === 'string' ? payload.error : '구글 Apps Script 연결을 확인하세요.');
    }
    return payload as T;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.message === 'Network request failed')) {
      throw new Error('서버에 연결하지 못했습니다. 네트워크 상태와 웹 앱 주소를 확인하세요.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function restCall<T>(connection: Connection, path: string, body?: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), body ? 60_000 : 25_000);
  try {
    const response = await fetch(connection.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${connection.code}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(typeof payload?.error === 'string' ? payload.error : '서버 연결을 확인하세요.');
    }
    return payload as T;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.message === 'Network request failed')) {
      throw new Error('서버에 연결하지 못했습니다. 네트워크 상태와 PC 프로그램 실행 여부를 확인하세요.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyConnection(connection: Connection): Promise<{ mode: string }> {
  const result = isAppsScriptUrl(connection.url)
    ? await appsScriptCall<{ mode: string }>(connection, 'verify')
    : await restCall<{ mode: string }>(connection, '/verify');
  if (!['google-apps-script', 'cloud-relay', 'local-direct', 'virtual-demo'].includes(result.mode)) {
    throw new Error('올바른 재고관리 연동 서버가 아닙니다.');
  }
  return result;
}

export async function findItem(connection: Connection, number: string): Promise<LookupResult> {
  if (isAppsScriptUrl(connection.url)) {
    return appsScriptCall<LookupResult>(connection, 'item', { number });
  }
  return restCall<LookupResult>(connection, '/item?number=' + encodeURIComponent(number));
}

export async function searchItems(connection: Connection, query: string): Promise<SearchResult> {
  if (isAppsScriptUrl(connection.url)) {
    return appsScriptCall<SearchResult>(connection, 'search', { query });
  }
  return restCall<SearchResult>(connection, '/search?query=' + encodeURIComponent(query));
}

export function makeTransport(connection: Connection): Transport {
  function receipt(value: Receipt): Receipt {
    if (!value || !['accepted', 'done', 'failed'].includes(value.status)) {
      throw new Error('PC 처리 상태가 올바르지 않습니다.');
    }
    return value;
  }
  if (isAppsScriptUrl(connection.url)) {
    return {
      async submit(change: StoredChange) {
        return receipt(await appsScriptCall<Receipt>(connection, 'submit', { change }));
      },
      async check(id: string) {
        return receipt(await appsScriptCall<Receipt>(connection, 'check', { id }));
      },
    };
  }
  return {
    async submit(change: StoredChange) {
      return receipt(await restCall<Receipt>(connection, '/changes', change));
    },
    async check(id: string) {
      return receipt(await restCall<Receipt>(connection, '/changes/' + encodeURIComponent(id)));
    },
  };
}
