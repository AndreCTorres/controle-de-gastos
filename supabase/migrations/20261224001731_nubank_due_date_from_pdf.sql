-- Use the due date extracted from the PDF and retain the original attachment filename.

create or replace function public.preview_nubank_text(source_text text,source_filename text)
returns jsonb language plpgsql security invoker set search_path=''
as $$
declare
 months text[]:=array['JAN','FEV','MAR','ABR','MAI','JUN','JUL','AGO','SET','OUT','NOV','DEZ'];
 t text:=replace(replace(source_text,E'\r\n',E'\n'),E'\r',E'\n');
 due_parts text[]; header text[]; matched text[]; parcel text[]; line text;
 due date; y integer; m integer; d integer; tm integer; ty integer;
 amount bigint; total bigint; prior bigint; paid bigint; net bigint:=0; carry bigint; delta bigint;
 entries jsonb:='[]'::jsonb; active boolean:=false; finance boolean:=false; ignored integer:=0; description text; merchant text;
begin
 if auth.uid() is null then raise exception 'Entre na conta para ler faturas' using errcode='42501'; end if;
 if source_text is null or length(source_text) not between 300 and 400000 then raise exception 'Texto da fatura incompleto ou muito grande' using errcode='22023';end if;
 due_parts:=regexp_match(t,'Data de vencimento:\s*([0-9]{1,2})\s+([A-Z]{3})\s+([0-9]{4})','i');
 if due_parts is null then raise exception 'Vencimento não encontrado' using errcode='22023'; end if;
 y:=due_parts[3]::integer;m:=array_position(months,upper(due_parts[2]));d:=due_parts[1]::integer;
 if m is null or y not between 2020 and 2200 then raise exception 'Competência inválida' using errcode='22023';end if;
 due:=make_date(y,m,d);
 -- The Nubank attachment name can keep the nominal date after the PDF's due date changes.
 if coalesce(source_filename,'') !~ '^Nubank_[0-9]{4}-[0-9]{2}-[0-9]{2}[.]pdf$'
   then raise exception 'Nome de arquivo da fatura Nubank inválido' using errcode='22023';end if;
 header:=regexp_match(t,'R\$\s*([0-9.]+,[0-9]{2})');
 if header is null then raise exception 'Total não encontrado' using errcode='22023'; end if;
 total:=public.nubank_brl_cents(header[1]);
 header:=regexp_match(t,'Fatura anterior\s+R\$\s*([0-9.]+,[0-9]{2})','i');
 if header is null then raise exception 'Resumo da fatura anterior ausente' using errcode='22023'; end if;
 prior:=public.nubank_brl_cents(header[1]);
 header:=regexp_match(t,'Pagamento recebido\s+[−-]?R\$\s*([0-9.]+,[0-9]{2})','i');
 if header is null then raise exception 'Pagamento anterior ausente' using errcode='22023'; end if;
 paid:=public.nubank_brl_cents(header[1]);
 for line in select regexp_split_to_table(t,E'\n') loop
   if upper(line) like '%TRANSAÇÕES%' then active:=true;end if;
   if not active then continue;end if;
   if lower(line) like '%pagamentos e financiamentos%' then finance:=true;end if;
   matched:=regexp_match(line,'^\s*([0-9]{2})\s+([A-Z]{3})\s+(?:[•●.]{4}\s*([0-9]{4})\s+)?(.+?)\s+([−-]?)\s*R\$\s*([−-]?[0-9.]+,[0-9]{2})\s*$','i');
   if matched is null then
     if line ~* '^\s*[0-9]{2}\s+(JAN|FEV|MAR|ABR|MAI|JUN|JUL|AGO|SET|OUT|NOV|DEZ)\s+' then raise exception 'Linha de lançamento não reconhecida' using errcode='22023';end if;
     continue;
   end if;
   description:=trim(regexp_replace(matched[4],'\s+',' ','g'));
   if description ~* '^(Pagamento em|Saldo restante da fatura anterior)' then ignored:=ignored+1;continue;end if;
   amount:=public.nubank_brl_cents(matched[5]||matched[6]);
   tm:=array_position(months,upper(matched[2]));ty:=y-case when tm>m then 1 else 0 end;
   parcel:=regexp_match(description,'\s*-\s*Parcela\s+([0-9]+)/([0-9]+)\s*$','i');
   merchant:=regexp_replace(description,'\s*-\s*Parcela\s+[0-9]+/[0-9]+\s*$','','i');
   entries:=entries||jsonb_build_array(jsonb_build_object('position',jsonb_array_length(entries)+1,
     'date',make_date(ty,tm,matched[1]::integer)::text,'card_last4',matched[3],'description',description,'merchant',merchant,'amount_cents',amount,
     'installment_number',parcel[1]::integer,'installment_count',parcel[2]::integer,
     'kind',case when amount<0 then 'refund' when description ~* '^IOF' then 'tax' when finance then 'fee' else 'purchase' end));
   net:=net+amount;
 end loop;
 if jsonb_array_length(entries) not between 1 and 2000 then raise exception 'Nenhuma transação válida' using errcode='22023';end if;
 carry:=prior-paid;delta:=total-net-carry;
 if abs(delta)>1 then raise exception 'Os lançamentos não conferem com o total da fatura: diferença de % centavos',delta using errcode='22023';end if;
 return jsonb_build_object('schema_version',1,'bank','nubank','year',y,'month',m-1,'due_date',due::text,'source_filename',source_filename,
 'total_cents',total,'transactions_cents',net,'previous_balance_cents',prior,'previous_payment_cents',paid,
 'carryover_cents',carry,'rounding_cents',delta,'entries',entries,'ignored_financing_rows',ignored);
end;
$$;

create or replace function public.apply_nubank_invoice(p_invoice jsonb,p_source_message_id text,p_user_id uuid,p_expected_updated_at timestamptz default null,p_pdf_sha256 text default null)
returns jsonb language plpgsql security invoker set search_path=''
as $$
declare
 owner_id uuid:=auth.uid(); y integer; m integer; due date; invoice_id uuid:=gen_random_uuid();
 total bigint; net bigint; carry bigint; rounding integer; prior bigint; paid bigint;
 n integer; minimum_position integer; maximum_position integer; unique_positions integer;
 fingerprint_value text; prior_import public.invoice_imports%rowtype;
 before_data jsonb; working jsonb; actual_version timestamptz; next_version timestamptz;
 classified jsonb; entry jsonb; item jsonb; target_index integer; target_title text; label text;
 reviews integer:=0; extra jsonb;
begin
 if owner_id is null or owner_id is distinct from p_user_id then raise exception 'Conta incorreta para importar' using errcode='42501';end if;
 if p_invoice->>'bank' is distinct from 'nubank' or jsonb_typeof(p_invoice->'entries') is distinct from 'array' then raise exception 'Fatura inválida' using errcode='22023';end if;
 if p_source_message_id is null or p_source_message_id !~ '^[a-f0-9]{8,64}$' then raise exception 'Origem Gmail inválida' using errcode='22023';end if;
 due:=(p_invoice->>'due_date')::date;y:=(p_invoice->>'year')::integer;m:=(p_invoice->>'month')::integer;
 if due is null or y is null or m is null or y not between 2020 and 2200 or m not between 0 and 11 or y<>extract(year from due)::integer or m<>extract(month from due)::integer-1 then raise exception 'Competência inválida' using errcode='22023';end if;
 if coalesce(p_invoice->>'source_filename','') !~ '^Nubank_[0-9]{4}-[0-9]{2}-[0-9]{2}[.]pdf$'
   then raise exception 'Nome de arquivo da fatura Nubank inválido' using errcode='22023';end if;
 total:=(p_invoice->>'total_cents')::bigint;net:=(p_invoice->>'transactions_cents')::bigint;carry:=(p_invoice->>'carryover_cents')::bigint;rounding:=(p_invoice->>'rounding_cents')::integer;
 prior:=(p_invoice->>'previous_balance_cents')::bigint;paid:=(p_invoice->>'previous_payment_cents')::bigint;
 if total is null or net is null or carry is null or rounding is null or prior is null or paid is null or abs(rounding)>1 or carry<>prior-paid or total<>net+carry+rounding then raise exception 'Resumo da fatura não confere' using errcode='22023';end if;
 select count(*),min((e->>'position')::integer),max((e->>'position')::integer),count(distinct(e->>'position')::integer) into n,minimum_position,maximum_position,unique_positions from jsonb_array_elements(p_invoice->'entries') e;
 if n not between 1 and 2000 or minimum_position<>1 or maximum_position<>n or unique_positions<>n then raise exception 'Posições de lançamentos inválidas' using errcode='22023';end if;
 if exists(select 1 from jsonb_array_elements(p_invoice->'entries') e where
   jsonb_typeof(e->'amount_cents') is distinct from 'number' or (e->>'amount_cents')::numeric<>trunc((e->>'amount_cents')::numeric) or abs((e->>'amount_cents')::numeric)>999999999
   or coalesce(length(e->>'description'),0) not between 1 and 250 or coalesce(length(e->>'merchant'),0) not between 1 and 250
   or e->>'date' is null or (e->>'date')::date>due or (e->>'date')::date<due-interval '1 year'
   or (e->>'card_last4' is not null and e->>'card_last4' !~ '^[0-9]{4}$')
   or ((e->>'installment_number' is null)<>(e->>'installment_count' is null))
   or (e->>'installment_number' is not null and ((e->>'installment_number')::integer<1 or (e->>'installment_count')::integer not between 2 and 120 or (e->>'installment_number')::integer>(e->>'installment_count')::integer))
 )then raise exception 'Lançamento inválido' using errcode='22023';end if;
 if net<>(select sum((e->>'amount_cents')::bigint) from jsonb_array_elements(p_invoice->'entries') e) then raise exception 'Soma das transações divergente' using errcode='22023';end if;
 fingerprint_value:=md5(jsonb_build_object('due',due,'total',total,'carry',carry,'rounding',rounding,'entries',
   (select jsonb_agg(jsonb_build_array(e->'position',e->'date',e->'card_last4',regexp_replace(e->>'description','\s+',' ','g'),e->'amount_cents',e->'installment_number',e->'installment_count') order by (e->>'position')::integer) from jsonb_array_elements(p_invoice->'entries') e))::text);
 perform pg_advisory_xact_lock(hashtextextended(owner_id::text||'month'||y::text||m::text,0));
 select * into prior_import from public.invoice_imports where user_id=owner_id and bank='nubank' and due_date=due for update;
 if found then
   if prior_import.fingerprint<>fingerprint_value then raise exception 'Já existe uma fatura diferente para este vencimento. Revise antes de substituir.' using errcode='40001';end if;
   return jsonb_build_object('status',case when prior_import.status='undone' then 'undone' else 'already_imported' end,'id',prior_import.id,'entries',prior_import.entry_count,'total_cents',prior_import.total_cents);
 end if;
 select data,updated_at into before_data,actual_version from public.months where user_id=owner_id and year=y and month=m for update;
 if actual_version is distinct from p_expected_updated_at then raise exception 'O mês mudou em outro dispositivo. Recarregue antes de importar.' using errcode='40001';end if;
 -- Unattributed existing entries must be reconciled by the owner, never silently removed or duplicated.
 if exists(select 1 from jsonb_array_elements(coalesce(before_data->'sections','[]')) s cross join jsonb_array_elements(s->'items') i
  join jsonb_array_elements(p_invoice->'entries') e on public.nubank_merchant_key(i->>'label')=public.nubank_merchant_key(e->>'merchant') and round(coalesce(nullif(i->>'val',''),'0')::numeric*100)=(e->>'amount_cents')::bigint
  where i->>'invoiceId' is null and coalesce(i->>'val','')<>'') then raise exception 'Há lançamentos manuais semelhantes neste mês. Concilie-os antes de importar a fatura.' using errcode='40001';end if;
 working:=coalesce(before_data,'{"incomes":[{"id":"main","label":"Renda principal","val":""}],"sections":[]}'::jsonb);
 if working->'sections'='[{"id":"supermercado","title":"Supermercado","color":"#2D6A4F","bg":"#E8F5EE","items":[{"id":"s1","label":"Alimentos / Hortifruti","val":""},{"id":"s2","label":"Carnes e proteínas","val":""},{"id":"s3","label":"Laticínios","val":""},{"id":"s4","label":"Padaria e cereais","val":""},{"id":"s5","label":"Higiene pessoal","val":""},{"id":"s6","label":"Limpeza e Descartáveis","val":""}]},{"id":"moradia","title":"Moradia & Contas","color":"#1D5A8A","bg":"#E8F0FA","items":[{"id":"m2","label":"Conta de luz","val":""},{"id":"m3","label":"Conta de água","val":""},{"id":"m4","label":"Gás","val":""},{"id":"m5","label":"Internet","val":""}]},{"id":"transporte","title":"Transporte","color":"#A05C1A","bg":"#FDF0E0","items":[{"id":"t1","label":"Gasolina / Combustível","val":""},{"id":"t2","label":"Seguro do carro","val":""},{"id":"t3","label":"IPVA / licenciamento","val":""},{"id":"t4","label":"Manutenção","val":""}]},{"id":"saude","title":"Saúde & Bem-estar","color":"#6B3594","bg":"#F3ECF9","items":[{"id":"h1","label":"Academia / esportes","val":""},{"id":"h2","label":"Médico / consultas","val":""},{"id":"h3","label":"Remédios / farmácia","val":""},{"id":"h4","label":"Plano de saúde","val":""}]},{"id":"lazer","title":"Lazer & Outros","color":"#B83A2A","bg":"#FDF0EF","items":[{"id":"l1","label":"Restaurantes","val":""},{"id":"l2","label":"Streaming","val":""},{"id":"l3","label":"Roupas / Calçados","val":""},{"id":"l4","label":"Outros gastos","val":""}]}]'::jsonb then working:=jsonb_set(working,'{sections}','[]'::jsonb);end if;
 classified:=public.classify_nubank_entries(p_invoice);
 for entry in select value from jsonb_array_elements(classified) loop
  target_title:=entry->>'category_title';
  select (s.ordinality-1)::integer into target_index from jsonb_array_elements(working->'sections') with ordinality s where upper(s.value->>'title')=upper(target_title) limit 1;
  if target_index is null then
   target_index:=jsonb_array_length(working->'sections');
   working:=jsonb_set(working,'{sections}',working->'sections'||jsonb_build_array(jsonb_build_object('id','nbcat_'||substr(md5(upper(target_title)),1,16),'title',target_title,'color',entry->>'category_color','bg',entry->>'category_bg','items','[]'::jsonb)));
  end if;
  label:=entry->>'description';
  if entry->>'installment_number' is not null then label:=(entry->>'merchant')||' ('||(entry->>'installment_number')||'/'||(entry->>'installment_count')||')';end if;
  item:=jsonb_strip_nulls(jsonb_build_object('id','nb_'||to_char(due,'YYYYMMDD')||'_'||lpad(entry->>'position',4,'0'),'label',label,
   'val',to_char((entry->>'amount_cents')::numeric/100,'FM9999999990.00'),'source','nubank','invoiceId',invoice_id::text,'invoicePosition',(entry->>'position')::integer,
   'transactionDate',entry->>'date','merchant',entry->>'merchant','merchantKey',entry->>'merchant_key','cardLast4',entry->>'classification_card','sourceCardLast4',entry->>'card_last4',
   'originalAmountCents',(entry->>'amount_cents')::bigint,'invoiceKind',entry->>'kind',
   'parcel',case when entry->>'installment_number' is not null then true else null end,
   'parcelNumber',(entry->>'installment_number')::integer,'parcelCount',(entry->>'installment_count')::integer,
   'needsReview',(entry->>'needs_review')::boolean,'categoryOrigin',entry->>'classification'));
  if (entry->>'needs_review')::boolean then reviews:=reviews+1;end if;
  working:=jsonb_set(working,array['sections',target_index::text,'items'],(working#>array['sections',target_index::text,'items'])||jsonb_build_array(item));
 end loop;
 if carry<>0 or rounding<>0 then
  target_index:=jsonb_array_length(working->'sections');
  extra:='[]'::jsonb;
  if carry<>0 then extra:=extra||jsonb_build_array(jsonb_build_object('id','nb_'||to_char(due,'YYYYMMDD')||'_carry','label',case when carry>0 then 'Saldo não quitado da fatura anterior' else 'Crédito da fatura anterior' end,'val',to_char(carry::numeric/100,'FM9999999990.00'),'source','nubank','invoiceId',invoice_id::text,'invoiceKind','carryover','originalAmountCents',carry));end if;
  if rounding<>0 then extra:=extra||jsonb_build_array(jsonb_build_object('id','nb_'||to_char(due,'YYYYMMDD')||'_round','label','Ajuste de centavos da fatura','val',to_char(rounding::numeric/100,'FM9999999990.00'),'source','nubank','invoiceId',invoice_id::text,'invoiceKind','rounding','originalAmountCents',rounding));end if;
  working:=jsonb_set(working,'{sections}',working->'sections'||jsonb_build_array(jsonb_build_object('id','nbcat_carryover','title','Saldo anterior (Nubank)','color','#7A6010','bg','#FFF4D6','items',extra)));
 end if;
 next_version:=greatest(clock_timestamp(),coalesce(actual_version,'1970-01-01'::timestamptz)+interval '1 microsecond');
 insert into public.months(user_id,month,year,data,updated_at)values(owner_id,m,y,working,next_version)on conflict(user_id,month,year)do update set data=excluded.data,updated_at=excluded.updated_at;
 insert into public.invoice_imports(id,user_id,bank,year,month,due_date,source_message_id,source_filename,fingerprint,pdf_sha256,total_cents,transactions_cents,carryover_cents,rounding_cents,entry_count,original_invoice,before_payload)
 values(invoice_id,owner_id,'nubank',y,m,due,p_source_message_id,p_invoice->>'source_filename',fingerprint_value,p_pdf_sha256,total,net,carry,rounding,n,p_invoice,before_data);
 return jsonb_build_object('status','imported','id',invoice_id,'entries',n,'total_cents',total,'transactions_cents',net,'carryover_cents',carry,'reviews',reviews,'updated_at',next_version);
end;
$$;
