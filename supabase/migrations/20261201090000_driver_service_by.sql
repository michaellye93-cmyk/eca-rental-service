-- Who services and maintains the car, kept once on the driver (owner's request of 2026-12-01).
--
-- drivers.service_by: 'LESSOR' (the Company services the car, so the driver may make service claims) or 'LESSEE' (the
-- driver services it, so no service claims). Empty means not set yet. Typed only in Add / Edit Driver; the agreement
-- reads it from there.
--
-- Fills the column once from the newest agreement copy that names a choice (agreements saved since 2026-11-20). Older
-- copies name none, so those drivers stay unset until the office sets them. A value already set is never overwritten.
--
-- Run after 20261009150000_driver_master_and_agreement_copy.sql. Safe to run again.

alter table public.drivers add column if not exists service_by text;
alter table public.drivers drop constraint if exists drivers_service_by_known;
alter table public.drivers add constraint drivers_service_by_known check (service_by is null or service_by in ('LESSOR', 'LESSEE'));

update public.drivers d
set service_by = latest.service_by
from (
  select distinct on (a.driver_id) a.driver_id, a.content -> 'signing' ->> 'serviceBy' as service_by
  from public.driver_agreements a
  where a.content -> 'signing' ->> 'serviceBy' in ('LESSOR', 'LESSEE')
  order by a.driver_id, a.created_at desc
) latest
where latest.driver_id = d.id and d.service_by is null;
