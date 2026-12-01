import test from 'node:test';
import assert from 'node:assert/strict';
import { STAFF_ID, asUser, database, migrate } from './finance-db-fixture.ts';

const FINANCE = ['20260915084108_secure_profile_roles.sql', '20260915084110_finance_foundation.sql'];
const PORTAL = '20260927090100_driver_portal_phone_screening.sql';
const REMEMBER = '20261007120000_driver_portal_remember.sql';
const RELEASE = '20261009150000_driver_master_and_agreement_copy.sql';
const SERVICE_BY = '20261201090000_driver_service_by.sql';
const A = '10000000-0000-4000-8000-00000000000a';
const B = '10000000-0000-4000-8000-00000000000b';
const C = '10000000-0000-4000-8000-00000000000c';
const copy = (serviceBy?: string) => JSON.stringify({ kind: 'SEWABELI', template: { title: 'Fixture', sections: [] }, values: {},
  signing: { agreementDate: '2026-11-20', extra: {}, ...(serviceBy ? { serviceBy } : {}) } });

async function setup() {
  const db = await database();
  for (const file of FINANCE) await migrate(db, file);
  await db.exec(`reset role;
    alter table public.drivers add column nric text, add column email text, add column address text,
      add column contract_start_date date, add column contract_end_date date, add column category text,
      add column rental_cycle text, add column contract_duration_weeks integer, add column rental_rate numeric,
      add column is_delisted boolean default false, add column delist_date date, add column tags text[],
      add column created_at timestamptz default now();
    insert into public.drivers(id,name,car_plate,nric,contract_start_date,category,rental_cycle,contract_duration_weeks,rental_rate) values
      ('${A}','Fixture Driver A','XAA1001','900101-01-0001','2026-08-03','SEWABELI','WEEKLY',52,400),
      ('${B}','Fixture Driver B','XAA1002','900101-01-0002','2026-08-03','SEWA_BIASA','WEEKLY',52,300),
      ('${C}','Fixture Driver C','XAA1003','900101-01-0003','2026-08-03','SEWA_BIASA','WEEKLY',52,300);`);
  await migrate(db, PORTAL);
  await migrate(db, REMEMBER);
  await migrate(db, RELEASE);
  return db;
}

test('the newest agreement that names who services the car fills the driver; older agreements without a choice leave it unset', async () => {
  const db = await setup();
  try {
    await db.exec('reset role');
    await db.query(`insert into public.driver_agreements(driver_id, kind, content, created_at) values ($1, 'SEWABELI', $2, now() - interval '2 days')`, [A, copy('LESSOR')]);
    await db.query(`insert into public.driver_agreements(driver_id, kind, content) values ($1, 'SEWABELI', $2)`, [A, copy('LESSEE')]);
    await db.query(`insert into public.driver_agreements(driver_id, kind, content) values ($1, 'SEWA_BIASA', $2)`, [B, copy()]);
    await migrate(db, SERVICE_BY);
    await migrate(db, SERVICE_BY); // safe to run again
    const rows = (await db.query<{ id: string; service_by: string | null }>('select id, service_by from public.drivers order by id')).rows;
    assert.deepEqual(rows.map(r => r.service_by), ['LESSEE', null, null]);
  } finally { await db.close(); }
});

test('only Company (LESSOR) or Lessee (LESSEE) can be stored, staff can set it, and running again never overwrites a value set by hand', async () => {
  const db = await setup();
  try {
    await migrate(db, SERVICE_BY);
    await asUser(db, STAFF_ID);
    await db.query(`update public.drivers set service_by = 'LESSOR' where id = $1`, [C]);
    await assert.rejects(db.query(`update public.drivers set service_by = 'BOTH' where id = $1`, [C]), /service_by/);
    await db.exec('reset role');
    await db.query(`insert into public.driver_agreements(driver_id, kind, content) values ($1, 'SEWA_BIASA', $2)`, [C, copy('LESSEE')]);
    await migrate(db, SERVICE_BY);
    assert.equal((await db.query<{ service_by: string }>('select service_by from public.drivers where id = $1', [C])).rows[0].service_by, 'LESSOR');
  } finally { await db.close(); }
});
