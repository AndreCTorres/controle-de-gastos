import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const personal = '33333333-3333-4333-8333-333333333333';
const settings = {
  cards: { '1111': 'Pessoa A', '2222': 'Pessoa B' },
  categories: { 'CONTA DE A': 'Pessoa A', 'CONTA DE B': 'Pessoa B' },
};
let db;

function entry(position, merchant, card, fields = {}) {
  return { position, merchant, card_last4: card, amount_cents: 1814, ...fields };
}

async function classify(user, month, entries) {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
  const { rows: [{ result }] } = await db.query(
    'select public.classify_nubank_entries($1::jsonb) as result',
    [{ month, year: 2026, entries }],
  );
  return result;
}

function assertPending(result) {
  assert.equal(result.category_title, 'A conferir (Nubank)');
  assert.equal(result.classification, 'owner_conflict');
  assert.equal(result.needs_review, true);
  assert.equal(result.amount_cents, 1814);
  assert.equal(result.classification_card, '2222');
}

before(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('${owner}'), ('${other}'), ('${personal}');
    create function auth.uid() returns uuid language sql stable as
    $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
    create table public.months (user_id uuid, year integer, month integer, data jsonb);
    alter table public.months enable row level security;
    create policy owner on public.months to authenticated using (user_id = auth.uid());
    grant select,insert,update on public.months to authenticated;
  `);
  for (const file of ['invoices-schema.sql', 'invoices-classification.sql']) {
    await db.exec(await readFile(new URL(`../supabase/${file}`, import.meta.url), 'utf8'));
  }
  await db.exec(await readFile(new URL('../supabase/migrations/20261223210551_invoice_category_owner_review.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../supabase/invoices-classification.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../supabase/invoices-triggers.sql', import.meta.url), 'utf8'));
  await db.query('insert into public.invoice_settings(user_id,card_owners,category_owners) values ($1,$3,$4),($2,$3,$5)',
    [owner, other, settings.cards, settings.categories, {}]);
  await db.query(`insert into public.invoice_settings(user_id,card_owners,category_owners,owner_routing_enabled)
    values ($1,$2,$3,true)`, [personal,
    { '5649': 'Paula', '2642': 'André', '4475': 'André' },
    { PAULA: 'Paula', 'UBER/99 (PAULA)': 'Paula', 'UBER/99 (ANDRÉ)': 'André',
      'GERAL (ANDRÉ) - À VISTA': 'André', 'GERAL (ANDRÉ) - PARCELADO': 'André' }]);

  const section = (title, labels) => ({
    title, items: labels.map((label, id) => ({ id: String(id), label, val: '18.14' })),
  });
  const october = {
    sections: [
      section('Conta de A', ['Bilheteria', 'Mercado', 'Compra (1/2)', 'Exceção', 'Mesmo lojista']),
      section('Gastos compartilhados', ['Jantar']),
    ],
  };
  await db.query('insert into public.months values ($1,2026,9,$3),($2,2026,9,$3)', [owner, other, october]);
  await db.query('insert into public.months values ($1,2026,10,$2)', [owner, {
    sections: [{ title: 'A conferir (Nubank)', items: [
      { id: 'pendente', label: 'Mesmo lojista', val: '18.14', categoryOrigin: 'owner_conflict', needsReview: true },
    ] }],
  }]);
  await db.query('insert into public.months values ($1,2026,9,$2)', [personal, {
    sections: [
      section('GERAL (ANDRÉ) - À VISTA', ['Transferencia']),
      section('MENSAIS', ['Google Youtube']),
    ],
  }]);
  await db.query(`insert into public.invoice_category_rules(user_id,merchant_key,card_last4,category_title,color,bg)
    values ($1,public.nubank_merchant_key('Exceção'),'2222','Conta de A','#295343','#E8F5EE')`, [owner]);
  await db.query(`insert into public.invoice_category_rules(user_id,merchant_key,card_last4,category_title)
    values ($1,public.nubank_merchant_key('Exceção pessoal'),'5649','GERAL (ANDRÉ) - À VISTA')`, [personal]);
  await db.exec('set role authenticated');
});

after(async () => db?.close());

test('routes conflicting historical categories and installments to review for the configured account', async () => {
  const results = await classify(owner, 10, [
    entry(1, 'Bilheteria', '2222'),
    entry(2, 'Compra', '2222', { installment_number: 2, installment_count: 2 }),
  ]);
  results.forEach(assertPending);
});

test('keeps confirmed exceptions ahead of the history and distinguishes the mapped cards', async () => {
  const [exception, otherCard, sameOwner, shared, unattributed] = await classify(owner, 10, [
    entry(1, 'Exceção', '2222'),
    entry(2, 'Exceção', '1111'),
    entry(3, 'Mercado', '1111'),
    entry(4, 'Jantar', '2222'),
    entry(5, 'Bilheteria', null),
  ]);
  assert.equal(exception.category_title, 'Conta de A');
  assert.equal(exception.classification, 'confirmed_rule');
  assert.equal(exception.needs_review, false);
  assert.equal(otherCard.classification, 'history');
  assert.equal(sameOwner.category_title, 'Conta de A');
  assert.equal(shared.category_title, 'Gastos compartilhados');
  assert.equal(unattributed.classification, 'history');
});

test('keeps the existing classification for accounts without an owner mapping for categories', async () => {
  const [result] = await classify(other, 10, [entry(1, 'Bilheteria', '2222')]);
  assert.equal(result.category_title, 'Conta de A');
  assert.equal(result.classification, 'history');
  assert.equal(result.needs_review, false);
});

test('does not treat an unresolved review as the next month’s category history', async () => {
  const [result] = await classify(owner, 11, [entry(1, 'Mesmo lojista', '2222')]);
  assertPending(result);
});

test('routes the configured account by card while keeping monthly categories and explicit exceptions', async () => {
  const results = await classify(personal, 10, [
    entry(1, 'Compra nova', '5649'),
    entry(2, 'Compra própria', '2642'),
    entry(3, 'Compra parcelada', '4475', { installment_number: 1, installment_count: 2 }),
    entry(4, '99*', '5649'),
    entry(5, '99food', '5649'),
    entry(6, 'Google Youtube', '2642'),
    entry(7, 'Exceção pessoal', '5649'),
    entry(8, 'Compra temporária', '6000'),
  ]);
  assert.deepEqual(results.map(row => row.category_title), [
    'PAULA', 'GERAL (ANDRÉ) - À VISTA', 'GERAL (ANDRÉ) - PARCELADO',
    'UBER/99 (PAULA)', 'PAULA', 'MENSAIS', 'GERAL (ANDRÉ) - À VISTA', 'A conferir (Nubank)',
  ]);
  assert.deepEqual(results.map(row => row.needs_review), [false, false, false, false, false, false, false, true]);
  assert.equal(results[6].classification, 'confirmed_rule');
});

test('places a history and card owner mismatch in the owner category for review', async () => {
  const [conflict] = await classify(personal, 10, [entry(1, 'Transferencia', '5649')]);
  assert.equal(conflict.category_title, 'PAULA');
  assert.equal(conflict.classification, 'owner_conflict');
  assert.equal(conflict.needs_review, true);
});

test('only a confirmed manual change teaches a new merchant rule', async () => {
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [personal]);
  const item = { id: 'new-charge', label: 'New merchant', val: '18.14', source: 'nubank',
    invoiceId: 'example', invoicePosition: 1, merchantKey: 'NEWMERCHANT',
    cardLast4: '5649', categoryOrigin: 'unclassified', needsReview: true };
  const data = title => ({ sections: [{ title, items: [item] }] });
  await db.query('insert into public.months values ($1,2026,10,$2)', [personal, data('A conferir (Nubank)')]);
  await db.query('update public.months set data=$2 where user_id=$1 and year=2026 and month=10',
    [personal, data('PAULA')]);
  const count = async () => (await db.query(
    "select count(*)::int as n from public.invoice_category_rules where user_id=$1 and merchant_key='NEWMERCHANT'",
    [personal])).rows[0].n;
  assert.equal(await count(), 0);
  const confirmed = { sections: [{ title: 'PAULA', items: [{ ...item,
    categoryConfirmed: true, needsReview: false, categoryOrigin: 'manual' }] }] };
  await db.query('update public.months set data=$2 where user_id=$1 and year=2026 and month=10',
    [personal, confirmed]);
  assert.equal(await count(), 1);
});
