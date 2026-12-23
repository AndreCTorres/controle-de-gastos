import { MONTHS } from '../constants.js';
import { loadMonthData } from '../db.js';
import {
  hasInstallmentHistoryCandidate, installmentCategoryChanges, installmentRowKey, previousPeriod,
} from '../installment-history.js';
import { state } from '../state.js';

let history = null;
let nextNoticeId = 0;

export function resetInstallmentHistory() {
  history = null;
}

function scopeKey() {
  return JSON.stringify([state.userId, state.currentYear, state.currentMonth]);
}

export function getInstallmentNotices() {
  if (!history?.sections || history.scope !== scopeKey()) return new Map();
  return installmentCategoryChanges(state.sections, history.sections, state.currentYear, state.currentMonth);
}

export function installmentNoticeText(notice) {
  const period = `${MONTHS[notice.previous.month].toLocaleLowerCase('pt-BR')} de ${notice.previous.year}`;
  const when = notice.invoice ? `Na fatura de ${period}` : `Em ${period}`;
  return `${when}, a parcela ${notice.number}/${notice.total} ficou na categoria “${notice.category}”.`;
}

function renderInstallmentNotices() {
  const notices = getInstallmentNotices();
  for (const row of document.querySelectorAll('.item-row[data-iid]')) {
    const notice = notices.get(installmentRowKey(row.dataset.sid, row.dataset.iid));
    const currentButton = row.querySelector('.installment-note');
    const currentText = row.querySelector('.installment-note-text');
    if (!notice) {
      currentButton?.remove();
      currentText?.remove();
      continue;
    }

    const text = installmentNoticeText(notice);
    if (currentText?.textContent === text) continue;
    currentButton?.remove();
    currentText?.remove();

    const body = document.createElement('p');
    body.className = 'installment-note-text';
    body.id = `installment-note-${++nextNoticeId}`;
    body.textContent = text;
    body.hidden = true;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'installment-note';
    button.textContent = '!';
    button.title = text;
    button.setAttribute('aria-label', `Categoria diferente no mês anterior. ${text}`);
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', body.id);
    button.addEventListener('click', () => {
      body.hidden = !body.hidden;
      button.setAttribute('aria-expanded', String(!body.hidden));
    });
    row.querySelector('.item-label').append(button);
    row.append(body);
  }
}

export function updateInstallmentNotices() {
  const { userId, currentYear: year, currentMonth: month, sections } = state;
  const scope = scopeKey();
  if (userId && history?.scope !== scope && hasInstallmentHistoryCandidate(sections, year, month)) {
    const request = { scope, sections: null };
    history = request;
    const previous = previousPeriod(year, month);
    loadMonthData(previous.month, previous.year).then(data => {
      if (history !== request || scopeKey() !== scope) return;
      request.sections = data?.sections ?? [];
      renderInstallmentNotices();
    }).catch(() => {
      // History is optional. The current month remains usable without it.
    });
  }
  renderInstallmentNotices();
}
