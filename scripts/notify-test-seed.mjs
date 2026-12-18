// Seeds an isolated TEST tenant for the notification engine. Safe to re-run (finds by code).
//   node scripts/notify-test-seed.mjs
// Creates: OEM "ZZZ Notify Test" (brand ZZZNOTIFY) → dealership → showroom → partner →
// one user per role, all on the test phone + Gmail plus-addresses of the test inbox.
// Users get an unusable password hash: nobody can log in until a password is set.
// Prints the OEM id to put in NOTIFY_TEST_OEM_IDS.
import 'dotenv/config';
import { Pool, neonConfig } from '@neondatabase/serverless';
import ws from 'ws';
neonConfig.webSocketConstructor = ws;

// Company side on one phone; detailer + dealership + customer on the other.
const PHONE = process.env.NOTIFY_TEST_PHONE || '8871074581';
const FIELD_PHONE = process.env.NOTIFY_TEST_FIELD_PHONE || '7975379525';
const INBOX = process.env.NOTIFY_TEST_EMAIL || 'tushar7436@gmail.com';
const [local, domain] = INBOX.split('@');
const mail = tag => `${local}+${tag}@${domain}`;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const one = async (q, p) => (await pool.query(q, p)).rows[0];

async function findOrCreate(table, where, whereVals, cols) {
  const found = await one(`select id from ${table} where ${where} limit 1`, whereVals);
  if (found) return found.id;
  const keys = Object.keys(cols);
  const row = await one(`insert into ${table} (${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(cols));
  return row.id;
}

const colsOf = async t => new Set((await pool.query(`select column_name from information_schema.columns where table_name=$1`, [t])).rows.map(r => r.column_name));
const pick = (have, obj) => Object.fromEntries(Object.entries(obj).filter(([k, v]) => have.has(k) && v !== undefined));

try {
  const oemId = await findOrCreate('oems', 'brand_code=$1', ['ZZZNOTIFY'], { name: 'Demo Aurora Motors', brand_code: 'ZZZNOTIFY' });
  const dCols = await colsOf('dealerships');
  const dealershipId = await findOrCreate('dealerships', 'code=$1', ['ZZZ-NT-DLR'],
    pick(dCols, { name: 'Demo Aurora Motors Bengaluru', code: 'DEMO-AUR-DLR', oem_id: oemId, contact_email: mail('dealership'), contact_phone: FIELD_PHONE }));
  const sCols = await colsOf('showrooms');
  const showroomId = await findOrCreate('showrooms', 'code=$1', ['ZZZ-NT-SHR'],
    pick(sCols, { name: 'Demo Aurora Motors Indiranagar', code: 'DEMO-AUR-SHR', oem_id: oemId, dealership_id: dealershipId, contact_email: mail('showroom'), contact_phone: FIELD_PHONE }));
  const pCols = await colsOf('partners');
  const partnerId = await findOrCreate('partners', 'display_name=$1', ['Demo ShinePro Detailing'],
    pick(pCols, { display_name: 'Demo ShinePro Detailing', type: 'STUDIO', email: mail('partner'), phone: FIELD_PHONE, oem_id: oemId, active: true }));
  const modelId = await findOrCreate('vehicle_models', 'oem_id=$1 and model_name=$2', [oemId, 'Test Car'], { oem_id: oemId, model_name: 'Test Car' });

  const uCols = await colsOf('users');
  const people = [
    ['admin', 'ADMIN', 'Test Admin (company)'],
    ['manager', 'MANAGER', 'Test Manager (company)'],
    ['super', 'SUPER_ADMIN', 'Test Super Admin (company)'],
    ['pa', 'PARTNER_ADMIN', 'Test Partner Admin'],
    ['detailer', 'DETAILING_PARTNER', 'Test Detailer'],
    ['sales', 'SALES_PERSON', 'Test Sales Person'],
    ['sm', 'SHOWROOM_MANAGER', 'Test Showroom Manager'],
    ['da', 'DEALERSHIP_ADMIN', 'Test Dealership Admin'],
  ];
  const users = {};
  for (const [tag, role, name] of people) {
    users[tag] = await findOrCreate('users', 'username=$1', [`zzz_notify_${tag}`], pick(uCols, {
      username: `zzz_notify_${tag}`, email: mail(tag), phone: ['ADMIN', 'MANAGER', 'SUPER_ADMIN'].includes(role) ? PHONE : FIELD_PHONE, role, name,
      password_hash: '!disabled-test-user', is_active: true, oem_id: oemId,
      dealership_id: ['SALES_PERSON', 'SHOWROOM_MANAGER', 'DEALERSHIP_ADMIN'].includes(role) ? dealershipId : undefined,
      showroom_id: ['SALES_PERSON', 'SHOWROOM_MANAGER'].includes(role) ? showroomId : undefined,
      partner_id: ['PARTNER_ADMIN', 'DETAILING_PARTNER'].includes(role) ? partnerId : undefined,
    }));
  }
  // Links the portal needs to show the dealership under the OEM, the partner under the OEM /
  // showroom, the detailer in the partner's team, and auto-assignment (default partner).
  await pool.query(`update dealerships set contact_phone=$1 where id=$2`, [FIELD_PHONE, dealershipId]);
  await pool.query(`update showrooms set contact_phone=$1 where id=$2`, [FIELD_PHONE, showroomId]);
  await findOrCreate('dealership_oem_mapping', 'dealership_id=$1 and oem_id=$2', [dealershipId, oemId], { dealership_id: dealershipId, oem_id: oemId, status: 'active' });
  await findOrCreate('partner_oems', 'partner_id=$1 and oem_id=$2', [partnerId, oemId], { partner_id: partnerId, oem_id: oemId, active: true });
  await findOrCreate('partner_showroom_mapping', 'partner_id=$1 and showroom_id=$2', [partnerId, showroomId], { partner_id: partnerId, showroom_id: showroomId, status: 'active' });
  await findOrCreate('allocations', 'level=$1 and level_id=$2 and partner_id=$3', ['DEALERSHIP', dealershipId, partnerId],
    { level: 'DEALERSHIP', level_id: dealershipId, partner_id: partnerId, priority: 1, active: true, partner_bills_directly: true });
  for (const tag of ['pa', 'detailer']) {
    await findOrCreate('partner_staff_assignments', 'partner_id=$1 and user_id=$2', [partnerId, users[tag]], { partner_id: partnerId, user_id: users[tag], status: 'active', assigned_by_user_id: users.super });
  }
  const brands = (await pool.query(`select distinct brand_id from partner_brands`)).rows;
  for (const b of brands) await findOrCreate('partner_brands', 'partner_id=$1 and brand_id=$2', [partnerId, b.brand_id], { partner_id: partnerId, brand_id: b.brand_id });
  const cats = (await pool.query(`select distinct service_category_id from partner_service_categories`)).rows;
  for (const c of cats) await findOrCreate('partner_service_categories', 'partner_id=$1 and service_category_id=$2', [partnerId, c.service_category_id], { partner_id: partnerId, service_category_id: c.service_category_id });

  const service = await one(`select id, name from services order by created_at nulls last limit 1`);
  console.log(JSON.stringify({ oemId, dealershipId, showroomId, partnerId, modelId, serviceId: service?.id, users }, null, 2));
  console.log(`\nNOTIFY_TEST_OEM_IDS=${oemId}`);
} finally {
  await pool.end();
}
