-- Run once in Supabase > SQL Editor (adds details + auto WhatsApp columns)
alter table desk_bookings add column if not exists details text;
alter table desk_bookings add column if not exists auto_confirm_at timestamptz;
alter table desk_bookings add column if not exists auto_remind_at timestamptz;
