import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const owner = '11111111-1111-4111-8111-111111111111';
const message = '1a2497ec645bcde9';
const filename = 'Nubank_2026-12-13.pdf';
const statement = `Olá. Esta é sua fatura.\nR$ 121,50\nData de vencimento: 14 DEZ 2026\n${'Resumo da fatura. '.repeat(20)}
Fatura anterior R$ 5,00\nPagamento recebido −R$ 0,00\nTRANSAÇÕES DE 06 NOV A 06 DEZ
06 NOV •••• 1111 Loja - Parcela 2/3 R$ 61,00
06 NOV •••• 1111 Loja - Parcela 2/3 R$ 61,00
07 NOV Estorno de "Loja" −R$ 5,50
Pagamentos e Financiamentos\n09 NOV Pagamento em 09 NOV −R$ 100,00`;
let db;

before(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('${owner}');
    create function auth.uid() returns uuid language sql stable as
      $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
    create table public.months (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references auth.users(id),
      month smallint not null, year smallint not null,
      data jsonb not null default '{}', updated_at timestamptz not null default now(),
      unique(user_id,month,year)
    );
    alter table public.months enable row level security;
    create policy owner on public.months to authenticated
      using (user_id=auth.uid()) with check (user_id=auth.uid());
    grant select,insert,update on public.months to authenticated;
  `);
  for (const file of ['invoices-schema.sql', 'invoices-classification.sql', 'invoices-import.sql', 'invoices-text-import.sql']) {
    await db.exec(await readFile(new URL(`../supabase/${file}`, import.meta.url), 'utf8'));
  }
  await db.exec(await readFile(new URL('../supabase/migrations/20261223210551_invoice_category_owner_review.sql', import.meta.url), 'utf8'));
  await db.exec('set role authenticated');
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [owner]);
});

after(async () => db?.close());

test('the PDF date determines the billing month while the original filename stays attached', async () => {
  const { rows: [{ invoice }] } = await db.query(
    'select public.preview_nubank_text($1,$2) as invoice', [statement, filename]);
  assert.equal(invoice.due_date, '2026-12-14');
  assert.equal(invoice.month, 11);
  assert.equal(invoice.source_filename, filename);
  assert.equal(invoice.total_cents, 12150);
  assert.equal(invoice.entries.length, 3);

  const query = 'select public.import_nubank_text($1,$2,$3,$4,null) as result';
  const args = [statement, filename, message, owner];
  const { rows: [{ result }] } = await db.query(query, args);
  assert.equal(result.status, 'imported');
  assert.equal(result.entries, 3);
  assert.equal((await db.query(query, args)).rows[0].result.status, 'already_imported');

  const { rows: [saved] } = await db.query(
    'select due_date,source_filename,entry_count,total_cents from public.invoice_imports where user_id=$1', [owner]);
  assert.equal(saved.due_date.toISOString().slice(0, 10), '2026-12-14');
  assert.equal(saved.source_filename, filename);
  assert.equal(saved.entry_count, 3);
  assert.equal(Number(saved.total_cents), 12150);
});

test('the importer rejects unrelated filenames', async () => {
  await assert.rejects(db.query('select public.preview_nubank_text($1,$2)', [statement, 'other.pdf']),
    /Nome de arquivo da fatura Nubank inválido/);
});

test('several transactions classified as Mãe share one section', async () => {
  const merchants = ['Loja A', 'Loja B', 'Loja C', 'Loja D'];
  for (const merchant of merchants) {
    await db.query(`insert into public.invoice_category_rules(user_id,merchant_key,card_last4,category_title)
      values ($1,public.nubank_merchant_key($2),'4475','Mãe')`, [owner, merchant]);
  }
  const entries = merchants.map((merchant, index) => ({
    position: index + 1, date: '2027-01-05', card_last4: '4475',
    description: merchant, merchant, amount_cents: 100,
    installment_number: null, installment_count: null, kind: 'purchase',
  }));
  const invoice = {
    bank: 'nubank', year: 2027, month: 0, due_date: '2027-01-14',
    source_filename: 'Nubank_2027-01-13.pdf', total_cents: 400,
    transactions_cents: 400, previous_balance_cents: 0,
    previous_payment_cents: 0, carryover_cents: 0, rounding_cents: 0, entries,
  };
  const { rows: [{ result }] } = await db.query(
    'select public.apply_nubank_invoice($1,$2,$3,null,null) as result',
    [invoice, '1234567890abcdef', owner]);
  assert.equal(result.status, 'imported');
  const { rows: [{ data }] } = await db.query(
    'select data from public.months where user_id=$1 and year=2027 and month=0', [owner]);
  const sections = data.sections.filter(section => section.title === 'Mãe');
  assert.equal(sections.length, 1);
  assert.equal(sections[0].items.length, 4);
});

test('historical Mãe matches share one section too', async () => {
  const merchants = ['History A', 'History B', 'History C', 'History D'];
  const history = { sections: [{ id: 'mother', title: 'Mãe', color: '#314d40', bg: '#eaf2ed',
    items: merchants.map((label, index) => ({ id: `h${index}`, label, val: '1.00' })) }] };
  await db.query('update public.months set data=$1 where user_id=$2 and year=2027 and month=0', [history, owner]);
  const entries = merchants.map((merchant, index) => ({
    position: index + 1, date: '2027-02-05', card_last4: '4475',
    description: merchant, merchant, amount_cents: 100,
    installment_number: null, installment_count: null, kind: 'purchase',
  }));
  const invoice = {
    bank: 'nubank', year: 2027, month: 1, due_date: '2027-02-14',
    source_filename: 'Nubank_2027-02-13.pdf', total_cents: 400,
    transactions_cents: 400, previous_balance_cents: 0,
    previous_payment_cents: 0, carryover_cents: 0, rounding_cents: 0, entries,
  };
  const { rows: [{ result }] } = await db.query(
    'select public.apply_nubank_invoice($1,$2,$3,null,null) as result',
    [invoice, '1234567890abcde0', owner]);
  assert.equal(result.status, 'imported');
  const { rows: [{ data }] } = await db.query(
    'select data from public.months where user_id=$1 and year=2027 and month=1', [owner]);
  const sections = data.sections.filter(section => section.title === 'Mãe');
  assert.equal(sections.length, 1);
  assert.equal(sections[0].items.length, 4);
});

test('import coalesces existing duplicate category IDs without losing entries', async () => {
  const mother = label => ({ id: 'mother', title: 'Mãe', color: '#314d40', bg: '#eaf2ed',
    items: [{ id: label, label, val: '1.00' }] });
  const { rows: [{ updated_at: version }] } = await db.query(
    'insert into public.months(user_id,year,month,data) values ($1,2027,2,$2) returning updated_at',
    [owner, { sections: [mother('Old A'), mother('Old B')] }]);
  const invoice = {
    bank: 'nubank', year: 2027, month: 2, due_date: '2027-03-14',
    source_filename: 'Nubank_2027-03-13.pdf', total_cents: 100,
    transactions_cents: 100, previous_balance_cents: 0,
    previous_payment_cents: 0, carryover_cents: 0, rounding_cents: 0,
    entries: [{ position: 1, date: '2027-03-05', card_last4: '4475',
      description: 'New shop', merchant: 'New shop', amount_cents: 100,
      installment_number: null, installment_count: null, kind: 'purchase' }],
  };
  const { rows: [{ result }] } = await db.query(
    'select public.apply_nubank_invoice($1,$2,$3,$4,null) as result',
    [invoice, '1234567890abcde1', owner, version]);
  assert.equal(result.status, 'imported');
  const { rows: [{ data }] } = await db.query(
    'select data from public.months where user_id=$1 and year=2027 and month=2', [owner]);
  const sections = data.sections.filter(section => section.id === 'mother');
  assert.equal(sections.length, 1);
  assert.deepEqual(sections[0].items.map(item => item.label), ['Old A', 'Old B']);
});
