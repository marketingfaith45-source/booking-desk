-- Run once AFTER you add CRON_SECRET in Vercel. Checks email + sends auto WhatsApp every minute, even when the dashboard is closed.
-- 1) Replace YOUR_CRON_SECRET below with the same text you put in Vercel's CRON_SECRET.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule('booking-desk') where exists (select 1 from cron.job where jobname = 'booking-desk');
select cron.schedule('booking-desk', '* * * * *',
  $$ select net.http_get(url := 'https://booking-desk-h3r8.vercel.app/api/cron?key=YOUR_CRON_SECRET', timeout_milliseconds := 55000) $$);
