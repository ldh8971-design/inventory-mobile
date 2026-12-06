export type InventoryChange = {
  number: string;
  name: string;
  quantity: string;
  location: string;
  note: string;
};

export type ParsedInventoryNumber = {
  display: string;
  compact: string;
  suffix9: string;
  isFull: boolean;
};

export const CONFLICT_MESSAGE = '동일한 제품으로 추정되는 제품이 있으나, 재고번호가 다름. 확인요망';

export function formatCode13(compact13: string): string {
  return `${compact13.slice(0, 4)}-${compact13.slice(4)}`;
}

/**
 * Extract ONLY the 13-character inventory number (formatted as XXXX-XXXXXXXXX, 14 chars with hyphen)
 * from any warehouse QR payload containing stock number, English item name, size, weight, unit, etc.
 */
export function extractQrInventoryNumber(rawValue: string): string {
  const input = rawValue.trim().toUpperCase();
  if (!input) throw new Error('QR코드 내용을 읽지 못했습니다.');

  // 1. Fixed-width defense warehouse QR: 13-char stock number + 7-digit qty + 2-letter unit (+ size/weight)
  const fixedLabel = input.match(/^([A-Z0-9]{13})\d{7}[A-Z]{2}/);
  if (fixedLabel) {
    return formatCode13(fixedLabel[1]);
  }

  // 2. Hyphenated 4-9 format (14 chars including hyphen) anywhere in multi-line/delimited QR payload
  const hyphen49 = input.match(/(?:^|[^A-Z0-9])(\d{4})-([A-Z0-9]{9})(?=$|[^A-Z0-9])/);
  if (hyphen49) {
    return `${hyphen49[1]}-${hyphen49[2]}`;
  }

  // 3. NATO 4-2-3-4 format (16 chars with 3 hyphens, 13 alphanumeric chars) anywhere in QR payload
  const hyphenNato = input.match(/(?:^|[^A-Z0-9])(\d{4})-([A-Z0-9]{2})-([A-Z0-9]{3})-([A-Z0-9]{4})(?=$|[^A-Z0-9])/);
  if (hyphenNato) {
    return `${hyphenNato[1]}-${hyphenNato[2]}${hyphenNato[3]}${hyphenNato[4]}`;
  }

  // 4. Plain 13-char stock number token (4 digits + 9 alphanumerics) separated from English name/size/weight
  const plainToken = input.match(/(?:^|[\s,;/|:=()[\]])(\d{4}[A-Z0-9]{9})(?=$|[\s,;/|:=()[\]])/);
  if (plainToken) {
    return formatCode13(plainToken[1]);
  }

  // 5. Leading 13-char stock number directly followed by English letters or whitespace
  const leadingCode = input.match(/^(\d{4}[A-Z0-9]{9})(?=\s|[A-Z]{2,}|$)/);
  if (leadingCode) {
    return formatCode13(leadingCode[1]);
  }

  throw new Error('QR코드에서 재고번호 13자리를 읽지 못했습니다. 재고번호를 직접 입력해 주세요.');
}

/**
 * Parse a search query on the [재고 검색] tab.
 * Allows any partial inventory number with 4 or more alphanumeric characters (or a warehouse QR label).
 */
export function parseSearchQuery(value: string): { query: string; compact: string } {
  const input = value.trim().toUpperCase();
  if (!input) throw new Error('검색할 재고번호를 입력하세요.');

  if (/\s/.test(input) || /^([A-Z0-9]{13})\d{7}[A-Z]{2}/.test(input)) {
    try {
      const code = extractQrInventoryNumber(input);
      return { query: code, compact: code.replaceAll('-', '') };
    } catch {
      // fall through to normal partial search validation
    }
  }

  const compact = input.replace(/[^A-Z0-9]/g, '');
  if (compact.length < 4) {
    throw new Error('재고번호는 4자리 이상 입력하세요.');
  }
  return { query: input, compact };
}

/**
 * Parse an inventory number on the [재고 수정] tab.
 * Strictly requires at least the last 9 characters (or a 13-character number: 13 digits/alphanum, 14 chars with hyphen).
 */
export function parseInventoryNumber(value: string): ParsedInventoryNumber {
  const input = value.trim().toUpperCase();
  if (!input) throw new Error('재고번호를 입력하세요.');

  // Multi-field / fixed-width warehouse QR payload -> extract only the 13-char stock number
  if (/\s/.test(input) || /^([A-Z0-9]{13})\d{7}[A-Z]{2}/.test(input)) {
    const code = extractQrInventoryNumber(input);
    const compact = code.replaceAll('-', '');
    return {
      display: code,
      compact,
      suffix9: compact.slice(-9),
      isFull: true,
    };
  }

  if (!/^(?:[A-Z0-9]{9}|[A-Z0-9]{13}|[A-Z0-9]+(?:-[A-Z0-9]+)+)$/.test(input)) {
    throw new Error('재고 수정 시 재고번호 13자리(하이픈 포함 14자리) 또는 마지막 9자리를 모두 입력하세요.');
  }
  const compact = input.replaceAll('-', '');
  if (compact.length < 9) {
    throw new Error('재고 수정 시 재고번호 마지막 9자리를 모두 입력하세요.');
  }

  const isFull = compact.length > 9;
  const display = compact.length === 13 ? formatCode13(compact) : input;

  return {
    display,
    compact,
    suffix9: compact.slice(-9),
    isFull,
  };
}

export function inventoryNumber(value: string): string {
  return parseInventoryNumber(value).display;
}

/**
 * Strip scheduled delivery-date strings (e.g. "27/06/20 납품예정", "2027-06-20 납품 예정")
 * while preserving all other note contents.
 */
export function formatDisplayNote(note?: string | null): string {
  const raw = (note ?? '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/\d{2,4}[./-]\d{1,2}[./-]\d{1,2}\s*납품\s*예정(?:일(?:자)?)?/g, '')
    .replace(/납품\s*예정(?:일(?:자)?)?\s*[:：]?\s*\d{2,4}[./-]\d{1,2}[./-]\d{1,2}/g, '')
    .replace(/^[\s/,·-]+|[\s/,·-]+$/g, '')
    .replace(/\s{2,}/g, ' ');
  return cleaned;
}

export function formatLocation(location?: string | null): string {
  const trimmed = (location ?? '').trim();
  return trimmed ? trimmed : '없음';
}

export function validateChange(
  change: InventoryChange,
  mode: 'update' | 'new_item' = 'update',
): InventoryChange {
  const parsed = parseInventoryNumber(change.number);
  const cleaned: InventoryChange = {
    number: parsed.display,
    name: change.name.trim(),
    quantity: change.quantity.trim(),
    location: change.location.trim(),
    note: change.note.trim(),
  };

  if (mode === 'new_item') {
    if (!parsed.isFull || parsed.compact.length !== 13 || !cleaned.name) {
      throw new Error('재고번호 13자리와 품명을 정확히 입력해주세요.');
    }
    const missing: string[] = [];
    if (!cleaned.location) missing.push('완제품 위치');
    if (!cleaned.quantity) missing.push('수량');
    if (missing.length > 0) {
      throw new Error(`신규 등록에는 재고번호 13자리, 품명, ${missing.join(', ')}을(를) 모두 입력해야 합니다.`);
    }
    if (!/^\d+(?:\.\d+)?$/.test(cleaned.quantity)) {
      throw new Error('수량은 +, - 없이 숫자만 입력하세요 (예: 10).');
    }
    return cleaned;
  }

  if (cleaned.quantity && !/^\d+(?:\.\d+)?$/.test(cleaned.quantity)) {
    throw new Error('수량은 +, - 없이 숫자만 입력하세요 (예: 10).');
  }
  if (!cleaned.name && !cleaned.quantity && !cleaned.location && !cleaned.note) {
    throw new Error('수정할 품명, 수량, 위치 또는 비고를 입력하세요.');
  }
  return cleaned;
}
