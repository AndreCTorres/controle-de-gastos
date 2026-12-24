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
