import test from 'node:test';
import assert from 'node:assert/strict';
import { hasInstallmentHistoryCandidate, installmentCategoryChanges, installmentRowKey } from '../src/js/installment-history.js';

const section = (id, title, ...items) => ({ id, title, items });
const invoice = (number, fields = {}) => ({
  id: 'invoice-item-' + number,
  label: `Compra (${number}/10)`,
  invoiceId: 'invoice-' + number, invoicePosition: 1,
  merchantKey: 'LOJA', sourceCardLast4: '1111', originalAmountCents: 1814,
  parcel: true, parcelNumber: number, parcelCount: 10, ...fields,
});
const manual = (number, fields = {}) => ({
  id: 'manual-item-' + number,
  label: `Compra manual (${number}/10)`,
  parcel: true, purchaseId: 'manual-purchase', parcelNumber: number, parcelCount: 10,
  val: '18.14', ...fields,
});

test('uses the invoice purchase identity across December and January even when its display name changes', () => {
  const before = [section('paula', 'Paula', invoice(7))];
  const current = [section('andre', 'Geral André', invoice(8, { label: 'Outro nome (8/10)' }))];
  assert.deepEqual(installmentCategoryChanges(current, before, 2027, 0).get(installmentRowKey('andre', 'invoice-item-8')), {
    previous: { year: 2026, month: 11 }, category: 'Paula', number: 7, total: 10, invoice: true,
  });
});

test('compares manual installments by purchase ID even when the description and value were edited', () => {
  const before = [section('paula', 'Paula', manual(7))];
  const moved = [section('andre', 'Geral André', manual(8, { label: 'Descrição editada', val: '18.13' }))];
  assert.equal(installmentCategoryChanges(moved, before, 2026, 5).size, 1);
  const same = [section('paula', 'Paula', manual(8))];
  assert.equal(installmentCategoryChanges(same, before, 2026, 5).size, 0);
});

test('skips unrelated cards, nonconsecutive payments, duplicate purchases, and same-named categories', () => {
  const before = [section('paula', 'Paula', invoice(7))];
  const same = installmentCategoryChanges([section('different-id', 'PAULA', invoice(8))], before, 2026, 5);
  const otherCard = installmentCategoryChanges([section('andre', 'Geral André', invoice(8, { sourceCardLast4: '2222' }))], before, 2026, 5);
  const skippedNumber = installmentCategoryChanges([section('andre', 'Geral André', invoice(9))], before, 2026, 5);
  const repeats = [section('andre', 'Geral André', invoice(8), invoice(8, { id: 'other-purchase' }))];
  const duplicatesBefore = [section('paula', 'Paula', invoice(7), invoice(7, { id: 'other-past-purchase' }))];
  assert.deepEqual([same.size, otherCard.size, skippedNumber.size,
    installmentCategoryChanges(repeats, before, 2026, 5).size,
    installmentCategoryChanges([section('andre', 'Geral André', invoice(8))], duplicatesBefore, 2026, 5).size,
  ], [0, 0, 0, 0, 0]);
});

test('uses the sequence and amount on older manual rows and skips months without a continuing installment', () => {
  const before = [section('paula', 'Paula', { id: 'older', label: 'TV (7/10)', parcel: true, val: '89.90' })];
  const current = [section('andre', 'Geral André', { id: 'newer', label: 'TV (8/10)', parcel: true, val: '89,90' })];
  assert.equal(installmentCategoryChanges(current, before, 2026, 5).size, 1);
  assert.equal(hasInstallmentHistoryCandidate([section('andre', 'Geral André', manual(1))], 2026, 5), false);
  assert.equal(hasInstallmentHistoryCandidate([section('andre', 'Geral André', { id: 'regular', label: 'TV (8/10)' })], 2026, 5), false);
});
