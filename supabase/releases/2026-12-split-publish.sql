-- Run after deploying and verifying the split flow on the live site.
update public.app_updates set published=true,created_at=clock_timestamp()
where title='Novidades de dezembro de 2026 · Divisão de compras' and published=false;
