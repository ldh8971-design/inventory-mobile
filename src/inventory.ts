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

export function parseInventoryNumber(value: string): ParsedInventoryNumber {
  const input = value.trim().toUpperCase();
  if (!input) throw new Error('재고번호를 입력하세요.');

  // Existing warehouse QR labels: 13-character stock number followed by 7-digit quantity and 2-letter unit.
  const label = input.match(/^([A-Z0-9]{13})\d{7}[A-Z]{2}/);
  if (label) {
    const code13 = label[1];
    return {
      display: `${code13.slice(0, 4)}-${code13.slice(4)}`,
      compact: code13,
      suffix9: code13.slice(-9),
      isFull: true,
    };
  }

  if (!/^(?:[A-Z0-9]{9}|[A-Z0-9]{13}|[A-Z0-9]+(?:-[A-Z0-9]+)+)$/.test(input)) {
    throw new Error('재고번호 끝 9자리 또는 하이픈이 포함된 전체(Full) 재고번호를 입력하세요.');
  }
  const compact = input.replaceAll('-', '');
  if (compact.length < 9) throw new Error('재고번호가 너무 짧습니다.');

  const isFull = compact.length > 9;
  const display = isFull && !input.includes('-') && compact.length === 13
    ? `${compact.slice(0, 4)}-${compact.slice(4)}`
    : input;

  return {
    display,
    compact,
    suffix9: compact.slice(-9),
    isFull,
  };
}

// Preserves Full number when provided (so PC can detect Full mismatch vs last-9 conflict and register 초도품).
export function inventoryNumber(value: string): string {
  return parseInventoryNumber(value).display;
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
    if (!parsed.isFull) {
      throw new Error('초도품은 전체(Full) 재고번호를 입력해야 등록할 수 있습니다.');
    }
    const missing: string[] = [];
    if (!cleaned.name) missing.push('품명');
    if (!cleaned.location) missing.push('위치');
    if (!cleaned.quantity) missing.push('수량');
    if (missing.length > 0) {
      throw new Error(`초도품 등록에는 Full 재고번호와 정확한 ${missing.join(', ')}을(를) 모두 입력해야 합니다.`);
    }
    if (!/^\d+(?:\.\d+)?$/.test(cleaned.quantity)) {
      throw new Error('초도품 등록 시 수량은 +, - 부호 없는 숫자로 입력하세요 (예: 10).');
    }
    return cleaned;
  }

  if (cleaned.quantity && !/^[+-]?\d+(?:\.\d+)?$/.test(cleaned.quantity)) {
    throw new Error('수량은 숫자 또는 +2, -5 형태로 입력하세요.');
  }
  if (!cleaned.name && !cleaned.quantity && !cleaned.location && !cleaned.note) {
    throw new Error('수정할 품명, 수량, 위치 또는 비고를 입력하세요.');
  }
  return cleaned;
}
