-- Re-running refreshes this draft without editing an already published notice.
with draft(title,body) as (
  values ('Novidades de dezembro de 2026 · Divisão de compras',$release$- Divida uma compra da fatura entre duas categorias sem mudar o total cobrado. No lançamento importado, toque em ½ ou no valor, escolha a outra categoria e informe a parte dela. O restante fica na categoria atual. Você pode editar ou remover a divisão depois.$release$)
), revised as (
  update public.app_updates u set body=d.body from draft d
  where u.title=d.title and u.published=false returning u.id
)
insert into public.app_updates(title,body,published)
select title,body,false from draft d
where not exists(select 1 from public.app_updates u where u.title=d.title);
