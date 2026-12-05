import test from 'node:test';
import assert from 'node:assert/strict';
import { inventoryNumber, parseInventoryNumber, validateChange } from '../src/inventory.ts';

test('manual and QR numbers preserve Full numbers while allowing 9-char lookup', () => {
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
  assert.throws(() => inventoryNumber('123'));
});

test('existing item update keeps absolute and signed quantity rules', () => {
  const initial = { number: '37A124086', name: '', quantity: '', location: '', note: '' };
  for (const value of ['5', '+5', '-5', '1.5']) {
    assert.equal(validateChange({ ...initial, quantity: value }, 'update').quantity, value);
  }
  assert.equal(validateChange({ ...initial, location: ' A1 ' }, 'update').name, '');
  assert.throws(() => validateChange({ ...initial, quantity: '5개' }, 'update'));
  assert.throws(() => validateChange(initial, 'update'));
});

test('new_item (초도품) strictly requires Full number, name, location, and unsigned quantity', () => {
  // Missing Full number (only 9 chars)
  assert.throws(() =>
    validateChange({ number: '009728106', name: '초도품A', quantity: '10', location: 'A1-1', note: '' }, 'new_item'),
  );
  // Missing location
  assert.throws(() =>
    validateChange({ number: '2815-009728106', name: '초도품A', quantity: '10', location: '', note: '' }, 'new_item'),
  );
  // Missing name
  assert.throws(() =>
    validateChange({ number: '2815-009728106', name: '', quantity: '10', location: 'A1-1', note: '' }, 'new_item'),
  );
  // Signed quantity forbidden for new item
  assert.throws(() =>
    validateChange({ number: '2815-009728106', name: '초도품A', quantity: '+10', location: 'A1-1', note: '' }, 'new_item'),
  );
  // All 4 required fields valid
  const ok = validateChange(
    { number: '2815-009728106', name: '초도품 기어', quantity: '12', location: 'B2-3-1', note: '신규입고' },
    'new_item',
  );
  assert.equal(ok.number, '2815-009728106');
  assert.equal(ok.name, '초도품 기어');
  assert.equal(ok.quantity, '12');
  assert.equal(ok.location, 'B2-3-1');
});
