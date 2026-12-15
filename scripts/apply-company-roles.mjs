// Targeted, idempotent apply of migrations/0020_company_roles.sql (one statement at a time:
// ALTER TYPE ... ADD VALUE cannot run inside a transaction block).
//   Usage:  node scripts/apply-company-roles.mjs
import 'dotenv/config';
import { Pool, neonConfig } from '@neondatabase/serverless';
import ws from 'ws';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

neonConfig.webSocketConstructor = ws;
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set.'); process.exit(1); }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const file = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0020_company_roles.sql'), 'utf8');
const statements = file.split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
  .split(';').map(s => s.trim()).filter(Boolean);

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  for (const s of statements) { await pool.query(s); console.log('ok:', s); }
  const roles = await pool.query(`SELECT unnest(enum_range(NULL::user_role))::text AS r`);
  const col = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='allowed_dealership_ids'`);
  console.log('roles:', roles.rows.map(x => x.r).join(', '));
  console.log('allowed_dealership_ids column:', col.rowCount === 1 ? 'present' : 'MISSING');
} catch (err) {
  console.error('Migration failed:', err.message); process.exit(1);
} finally { await pool.end(); }
