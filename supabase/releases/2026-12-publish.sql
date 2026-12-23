-- Run after deploying and verifying this release.
update public.app_updates set published=true,created_at=clock_timestamp()
where title='Novidades de dezembro de 2026' and published=false;
