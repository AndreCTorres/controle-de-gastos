import { cents } from './finance.js';
import { invoiceNameKey } from './invoice-names.js';

export function previousPeriod(year, month) {
  return month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 };
}

function identity(item, year, month) {
  const invoice = Boolean(item.invoiceId && item.invoicePosition != null);
  if (!invoice && !item.parcel) return null;

  const legacy = !invoice && /^(.*?)\s*\((\d+)\/(\d+)\)\s*$/.exec(item.label ?? '');
  const number = item.parcelNumber ?? (legacy ? Number(legacy[2]) : null);
  const total = item.parcelCount ?? (legacy ? Number(legacy[3]) : null);
  if (!Number.isInteger(number) || !Number.isInteger(total) || total < 2 || number < 1 || number > total) return null;
  const firstPeriod = year * 12 + month - number + 1;

  if (invoice) {
    const key = invoiceNameKey(item, year, month, 'purchase');
    return key ? { key: 'invoice:' + key, number, total, invoice } : null;
  }
  if (item.purchaseId) {
    return { key: JSON.stringify(['manual', item.purchaseId, total, firstPeriod]), number, total, invoice };
  }

  // Older manual installments have distinct row IDs and only store the sequence in the label.
  const label = legacy?.[1]?.trim().toLocaleLowerCase('pt-BR');
  if (!label) return null;
  let value;
  try { value = cents(item.val); } catch { return null; }
  if (value <= 0) return null;
  return { key: JSON.stringify(['legacy', label, value, total, firstPeriod]), number, total, invoice };
}

export function hasInstallmentHistoryCandidate(sections, year, month) {
  return sections.some(section => (section.items ?? []).some(item => (identity(item, year, month)?.number ?? 0) > 1));
}

function indexInstallments(sections, year, month) {
  const byPurchase = new Map();
  for (const section of sections) {
    for (const item of section.items ?? []) {
      const installment = identity(item, year, month);
      if (!installment) continue;
      const { key } = installment;
      byPurchase.set(key, byPurchase.has(key) ? null : { ...installment, section, item });
    }
  }
  return byPurchase;
}

export const installmentRowKey = (sectionId, itemId) => JSON.stringify([String(sectionId), String(itemId)]);
const categoryName = section => String(section.title ?? '').trim().toLocaleLowerCase('pt-BR');

export function installmentCategoryChanges(currentSections, previousSections, year, month) {
  const previous = previousPeriod(year, month);
  const history = indexInstallments(previousSections, previous.year, previous.month);
  const current = indexInstallments(currentSections, year, month);
  const changes = new Map();

  for (const [key, next] of current) {
    const before = history.get(key);
    if (!next || !before || before.number + 1 !== next.number) continue;
    if (!categoryName(before.section) || String(before.section.id) === String(next.section.id)
      || categoryName(before.section) === categoryName(next.section)) continue;

    changes.set(installmentRowKey(next.section.id, next.item.id), {
      previous,
      category: before.section.title,
      number: before.number,
      total: before.total,
      invoice: before.invoice,
    });
  }
  return changes;
}
