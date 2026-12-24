import { state } from '../state.js';
import { cents } from '../finance.js';
import { invoiceSummary, splitInvoiceItem, removeInvoiceSplit } from '../invoice-model.js';
import { snapshotCurrent, persistData } from '../persist.js';
import { fmt } from '../utils.js';
import { openModal, closeModal } from './modal.js';
import { renderSections } from './sections.js';
import { recalc } from './recalc.js';

let editing = null;
const form = document.getElementById('invoiceSplitForm');
const category = document.getElementById('invoiceSplitCategory');
const amount = document.getElementById('invoiceSplitAmount');
const error = document.getElementById('invoiceSplitError');
const removeButton = document.getElementById('invoiceSplitRemove');
const saveButton = document.getElementById('invoiceSplitSave');

function sourceRow(itemId) {
  const rows = state.sections.flatMap(section => section.items.map(item => ({ section, item })));
  const selected = rows.find(row => row.item.id === itemId);
  if (!selected) return null;
  const sourceId = selected.item.invoiceSplitOf ?? itemId;
  const source = rows.find(row => row.item.id === sourceId && row.item.invoicePosition != null);
  if (!source || source.item.invoiceId !== selected.item.invoiceId || Number(source.item.originalAmountCents) <= 1) return null;
  const allocation = rows.find(row => row.item.invoiceSplitOf === sourceId && row.item.invoiceId === source.item.invoiceId);
  return { source, allocation };
}

function updateRemaining() {
  if (!editing) return;
  const original = Number(editing.source.item.originalAmountCents);
  if (!amount.value) {
    document.getElementById('invoiceSplitRemaining').textContent = fmt(original / 100);
    return;
  }
  try {
    const part = cents(amount.value);
    document.getElementById('invoiceSplitRemaining').textContent = part > 0 && part < original
      ? fmt((original - part) / 100) : '—';
  } catch { document.getElementById('invoiceSplitRemaining').textContent = '—'; }
}

window.openInvoiceSplit = function (itemId) {
  if (state.busy || state.loading) return;
  editing = sourceRow(itemId);
  if (!editing) return;
  const { source, allocation } = editing;
  const choices = state.sections.filter(section => section.id !== source.section.id && section.id !== 'nbcat_carryover');
  if (!choices.length) {
    window.showToast('Crie outra categoria antes de dividir esta compra.', 'info');
    editing = null;
    return;
  }
  category.replaceChildren(...choices.map(section => new Option(section.title, section.id)));
  const preferred = allocation?.section.id
    ?? choices.find(section => section.title === (source.section.title === 'PAULA' ? 'GERAL (ANDRÉ) - À VISTA' : 'PAULA'))?.id
    ?? choices[0].id;
  category.value = preferred;
  category.dispatchEvent(new Event('select:sync'));
  document.getElementById('invoiceSplitItem').textContent = source.item.label;
  document.getElementById('invoiceSplitOriginal').textContent = fmt(Number(source.item.originalAmountCents) / 100);
  document.getElementById('invoiceSplitSourceCategory').textContent = source.section.title;
  amount.value = allocation ? (cents(allocation.item.val) / 100).toFixed(2) : '';
  amount.max = ((Number(source.item.originalAmountCents) - 1) / 100).toFixed(2);
  removeButton.hidden = !allocation;
  error.textContent = '';
  updateRemaining();
  openModal('invoiceSplitModal', '#invoiceSplitAmount');
};

window.closeInvoiceSplit = () => {
  closeModal('invoiceSplitModal');
  editing = null;
};

amount.addEventListener('input', updateRemaining);

async function saveSplit(change, message) {
  if (state.busy || !editing) return;
  state.busy = true;
  saveButton.disabled = true;
  removeButton.disabled = true;
  try {
    const before = snapshotCurrent();
    const invoice = state.invoiceImports?.find(row => row.id === editing.source.item.invoiceId && row.status === 'applied');
    if (!invoice) throw Error('Fatura indisponível. Recarregue o mês.');
    const next = change(before, invoice.id, editing.source.item.id);
    const oldSummary = invoiceSummary(before.sections, invoice);
    const newSummary = invoiceSummary(next.sections, invoice);
    if (newSummary.totalCents !== oldSummary.totalCents ||
        newSummary.transactions.length !== oldSummary.transactions.length ||
        (oldSummary.reconciled && !newSummary.reconciled))
      throw Error('A divisão não confere com a fatura. Recarregue o mês.');
    state.sections = next.sections;
    renderSections();
    recalc(false);
    await persistData();
    window.closeInvoiceSplit();
    window.showToast(message);
  } catch (cause) {
    error.textContent = cause.message || 'Não foi possível salvar a divisão. Tente novamente.';
  } finally {
    state.busy = false;
    saveButton.disabled = false;
    removeButton.disabled = false;
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  saveSplit((data, invoiceId, itemId) => splitInvoiceItem(data, invoiceId, itemId, category.value, amount.value),
    'Compra dividida entre as categorias.');
});
removeButton.addEventListener('click', () => {
  saveSplit((data, invoiceId, itemId) => removeInvoiceSplit(data, invoiceId, itemId), 'Divisão removida.');
});
