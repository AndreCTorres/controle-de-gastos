-- Re-running refreshes the draft without editing a published notice.
with draft(title,body) as (
  values ('Novidades de dezembro de 2026',$release$- Confira a categoria da parcela anterior. Se a parcela de uma compra estiver em outra categoria neste mês, aparece um ponto de exclamação ao lado do lançamento. Toque no aviso ou passe o mouse para ver onde ficou a parcela anterior. Por exemplo, a 8ª parcela pode estar em Compras e a 7ª ter ficado em Casa.$release$)
), revised as (
  update public.app_updates u set body=d.body from draft d
  where u.title=d.title and u.published=false returning u.id
)
insert into public.app_updates(title,body,published)
select title,body,false from draft d
where not exists(select 1 from public.app_updates u where u.title=d.title);
