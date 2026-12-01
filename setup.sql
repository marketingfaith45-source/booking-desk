-- Run once in Supabase > SQL Editor
create table if not exists desk_bookings (
  id text primary key, received timestamptz default now(), event text, name text, email text, phone text,
  business text, start_at timestamptz, start_text text, status text default 'New', last_msg text, notes text, source text default 'email'
);
create table if not exists desk_settings ( key text primary key, value jsonb );
grant all on desk_bookings, desk_settings to service_role;
