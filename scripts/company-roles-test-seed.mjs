// Test users for the NSM / ASM / ACCOUNTS roles on the ZZZ test OEM (local testing only).
// Pinned to the ZZZ OEM so the notification engine never routes real work to them.
// Password comes from env COMPANY_ROLES_TEST_PASSWORD (kept in .env.test-roles.local, not committed).
//   Usage:  node scripts/company-roles-test-seed.mjs            create / update
//           node scripts/company-roles-test-seed.mjs --disable  deactivate them
import 'dotenv/config';
import { Pool, neonConfig } from '@neondatabase/serverless';
import ws from 'ws';
import bcrypt from 'bcryptjs';
neonConfig.webSocketConstructor = ws;

const OEM = 'a335d260-798c-422b-806b-3d1bec26d244';          // ZZZNOTIFY
const DEALERSHIP = 'f2abea19-5bbb-4f7b-85c7-646bd36cdc7c';   // ZZZ Notify Test Dealership
const USERS = [
  { tag: 'nsm', role: 'NSM', name: 'ZZZ Test NSM' },
  { tag: 'asm', role: 'ASM', name: 'ZZZ Test ASM', dealerships: [DEALERSHIP] },
  { tag: 'accounts', role: 'ACCOUNTS', name: 'ZZZ Test Accounts' },
];
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  if (process.argv.includes('--disable')) {
    const r = await pool.query(`UPDATE users SET is_active=false WHERE username = ANY($1)`, [USERS.map(u => `zzz_notify_${u.tag}`)]);
    console.log('deactivated', r.rowCount);
  } else {
    const pw = process.env.COMPANY_ROLES_TEST_PASSWORD;
    if (!pw) throw new Error('COMPANY_ROLES_TEST_PASSWORD not set');
    const hash = await bcrypt.hash(pw, 10);
    for (const u of USERS) {
      await pool.query(
        `INSERT INTO users (username, email, role, name, password_hash, is_active, oem_id, allowed_dealership_ids, profile_completed, email_verified)
         VALUES ($1,$2,$3,$4,$5,true,$6,$7,true,true)
         ON CONFLICT (username) DO UPDATE SET role=EXCLUDED.role, password_hash=EXCLUDED.password_hash, is_active=true,
           oem_id=EXCLUDED.oem_id, allowed_dealership_ids=EXCLUDED.allowed_dealership_ids`,
        [`zzz_notify_${u.tag}`, `tushar7436+${u.tag}@gmail.com`, u.role, u.name, hash, OEM, u.dealerships ? JSON.stringify(u.dealerships) : null]);
      console.log('ready', u.role);
    }
  }
} finally { await pool.end(); }
