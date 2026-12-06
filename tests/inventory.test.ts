import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractQrInventoryNumber,
  formatDisplayNote,
  formatLocation,
  inventoryNumber,
  parseInventoryNumber,
  parseSearchQuery,
  validateChange,
} from '../src/inventory.ts';

test('search query allows 4+ chars and QR labels while rejecting fewer than 4 chars', () => {
  assert.deepEqual(parseSearchQuery('0196'), { query: '0196', compact: '0196' });
  assert.deepEqual(parseSearchQuery('3020-0196'), { query: '3020-0196', compact: '30200196' });
  assert.deepEqual(parseSearchQuery('28150097281060000001EA82'), {
    query: '2815-009728106',
    compact: '2815009728106',
  });
  assert.throws(() => parseSearchQuery('123'));
  assert.throws(() => parseSearchQuery('  '));
});

test('edit inventory numbers strictly require last 9 chars or 13-char number/QR', () => {
  assert.equal(inventoryNumber('2540-37a124086'), '2540-37A124086');
  assert.equal(inventoryNumber('37a124086'), '37A124086');
  assert.equal(inventoryNumber('28150097281060000001EA82             18.5'), '2815-009728106');
  assert.equal(inventoryNumber('2815009728106'), '2815-009728106');

  const parsedQr = parseInventoryNumber('28150097281060000001EA82');
  assert.equal(parsedQr.isFull, true);
  assert.equal(parsedQr.compact, '2815009728106');
  assert.equal(parsedQr.suffix9, '009728106');

  const parsedShort = parseInventoryNumber('009728106');
  assert.equal(parsedShort.isFull, false);
  assert.equal(parsedShort.suffix9, '009728106');

  assert.throws(() => inventoryNumber('https://example.test/2540-37A124086'));
  assert.throws(() => inventoryNumber('12345678'));
  assert.throws(() => inventoryNumber('0196'));
});

test('existing item update accepts unsigned numbers only (no + or -)', () => {
  const initial = { number: '37A124086', name: '', quantity: '', location: '', note: '' };
  for (const value of ['0', '5', '57', '1.5']) {
    assert.equal(validateChange({ ...initial, quantity: value }, 'update').quantity, value);
  }
  assert.throws(() => validateChange({ ...initial, quantity: '+5' }, 'update'));
  assert.throws(() => validateChange({ ...initial, quantity: '-5' }, 'update'));
  assert.throws(() => validateChange({ ...initial, quantity: '5개' }, 'update'));
  assert.equal(validateChange({ ...initial, location: ' A1 ' }, 'update').name, '');
  assert.throws(() => validateChange(initial, 'update'));
});

test('new_item strictly requires 13-char number, name, location, and unsigned quantity', () => {
  assert.throws(() =>
    validateChange({ number: '009728106', name: '초도품A', quantity: '10', location: 'A1-1', note: '' }, 'new_item'),
  );
  assert.throws(() =>
    validateChange({ number: '2815-009728106', name: '초도품A', quantity: '10', location: '', note: '' }, 'new_item'),
  );
  assert.throws(() =>
    validateChange({ number: '2815-009728106', name: '', quantity: '10', location: 'A1-1', note: '' }, 'new_item'),
  );
  assert.throws(() =>
    validateChange({ number: '2815-009728106', name: '초도품A', quantity: '+10', location: 'A1-1', note: '' }, 'new_item'),
  );
  const ok = validateChange(
    { number: '2815-009728106', name: '초도품 기어', quantity: '12', location: 'B2-3-1', note: '신규입고' },
    'new_item',
  );
  assert.equal(ok.number, '2815-009728106');
  assert.equal(ok.name, '초도품 기어');
  assert.equal(ok.quantity, '12');
  assert.equal(ok.location, 'B2-3-1');
});

test('13-char inventory numbers handle 14-char hyphenated, 13-char plain, and NATO multi-hyphen without error', () => {
  for (const raw of ['7777-123456789', '7777123456789', '7777-12-345-6789']) {
    const parsed = parseInventoryNumber(raw);
    assert.equal(parsed.compact, '7777123456789');
    assert.equal(parsed.compact.length, 13);
    assert.equal(parsed.display, '7777-123456789'); // 14 chars including hyphen
    assert.equal(parsed.isFull, true);
    const validated = validateChange(
      { number: raw, name: '신규품목', quantity: '10', location: 'A1-1', note: '' },
      'new_item',
    );
    assert.equal(validated.number, '7777-123456789');
  }
});

test('QR scanner extracts ONLY the 13-char stock number from payloads with English name, size, and weight', () => {
  assert.equal(extractQrInventoryNumber('28150097281060000001EA82             18.5'), '2815-009728106');
  assert.equal(extractQrInventoryNumber('3020-019670372\nSPROCKET,REMOTE CONTROL\n120x80x30 18.5kg'), '3020-019670372');
  assert.equal(extractQrInventoryNumber('2815009728106 SPROCKET,DRIVE 120X80X30 18.5'), '2815-009728106');
  assert.equal(extractQrInventoryNumber('2815-00-972-8106 GEAR,BEVEL 50*40*20 3.2'), '2815-009728106');
  assert.equal(extractQrInventoryNumber('NSN:2815009728106/NAME:VALVE/SIZE:100X50/WT:12.5'), '2815-009728106');
  assert.equal(extractQrInventoryNumber('2540-37A124086 CAM,LOADER 50x30 2.4'), '2540-37A124086');
  assert.throws(() => extractQrInventoryNumber('https://example.test/invalid'));
});

test('display helpers strip delivery dates while keeping notes and showing 없음 for empty locations', () => {
  assert.equal(formatDisplayNote('27/06/20 납품예정'), '');
  assert.equal(formatDisplayNote('2027-06-20 납품 예정일'), '');
  assert.equal(formatDisplayNote('견본 1EA 보관'), '견본 1EA 보관');
  assert.equal(formatDisplayNote('27/06/20 납품예정 / 포장대기'), '포장대기');
  assert.equal(formatLocation(''), '없음');
  assert.equal(formatLocation(null), '없음');
  assert.equal(formatLocation(' A2-1-1-4 '), 'A2-1-1-4');
});
