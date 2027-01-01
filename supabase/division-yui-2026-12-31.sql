-- New Echo division, announced 31 December 2026: Yui, the eleventh, listed last.
-- Run once in Supabase → SQL Editor. Safe to run again. Nothing else changes.
insert into public.alliances (name, sort_order) values ('Yui', 11)
on conflict (name) do update set sort_order = excluded.sort_order;

-- Check: eleven divisions, Yui last.
select count(*) as divisions, string_agg(name, ', ' order by sort_order) as names from public.alliances;
