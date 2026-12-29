// مشغّل ترحيلات قيد V2 لقاعدة Supabase (عبر SSL ورابط SUPABASE_MIGRATOR_URL).
// الاستخدام:
//   SUPABASE_MIGRATOR_URL="postgresql://qayd_migrator.<ref>:<pass>@aws-0-....pooler.supabase.com:5432/postgres" \
//   node database/v2/migrate-supabase.mjs up
//   node database/v2/migrate-supabase.mjs ensure-key
import pg from 'pg';
import { readMigrations, splitSqlStatements } from './migrate-files.mjs';

const LOCK_KEY = '7234001001';

function requireMigratorUrl() {
  const url = String(process.env.SUPABASE_MIGRATOR_URL || '').trim();
  if (!url || !/^postgres(ql)?:\/\//i.test(url)) {
    throw new Error('MISSING_ENV: SUPABASE_MIGRATOR_URL (Session Pooler port 5432 as qayd_migrator)');
  }
  return url;
}

async function connectSupabase() {
  const client = new pg.Client({
    connectionString: requireMigratorUrl(),
    ssl: process.env.PGSSLMODE === 'disable'
      ? false
      : (process.env.SUPABASE_DB_CA_CERT ? { ca: process.env.SUPABASE_DB_CA_CERT, rejectUnauthorized: true } : { rejectUnauthorized: false }),
    connectionTimeoutMillis: 15000,
  });
  await client.connect();
  return client;
}

async function migrateUp() {
  const migrations = readMigrations();
  const client = await connectSupabase();
  const applied = [];
  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [LOCK_KEY]);
    await client.query(`
      BEGIN;
      SET LOCAL ROLE qayd_owner;
      CREATE SCHEMA IF NOT EXISTS app_migrations;
      CREATE TABLE IF NOT EXISTS app_migrations.ledger (
        version integer PRIMARY KEY, name text NOT NULL, sha256 text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now());
      GRANT USAGE ON SCHEMA app_migrations TO qayd_migrator, qayd_backup;
      GRANT SELECT ON app_migrations.ledger TO qayd_migrator, qayd_backup;
      COMMIT;`);

    const { rows } = await client.query('SELECT version, name, sha256 FROM app_migrations.ledger ORDER BY version');
    for (const [i, row] of rows.entries()) {
      const m = migrations[i];
      if (!m || row.version !== m.version || row.name !== m.file) throw new Error(`LEDGER_MISMATCH: ${row.name}`);
      if (row.sha256 !== m.sha256) throw new Error(`MIGRATION_CHANGED: ${m.file}`);
    }

    for (const m of migrations.slice(rows.length)) {
      if (m.noTransaction) {
        try {
          await client.query('SET ROLE qayd_owner');
          for (const stmt of splitSqlStatements(m.sql)) {
            await client.query(stmt);
          }
          await client.query('SET ROLE qayd_owner');
          await client.query('INSERT INTO app_migrations.ledger (version, name, sha256) VALUES ($1, $2, $3)', [m.version, m.file, m.sha256]);
        } catch (err) {
          throw new Error(`MIGRATION_FAILED: ${m.file}: ${err.message}`, { cause: err });
        } finally {
          await client.query('RESET ROLE').catch(() => {});
        }
      } else {
        await client.query('BEGIN');
        try {
          await client.query(m.sql);
          await client.query('SET LOCAL ROLE qayd_owner');
          await client.query('INSERT INTO app_migrations.ledger (version, name, sha256) VALUES ($1, $2, $3)', [m.version, m.file, m.sha256]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`MIGRATION_FAILED: ${m.file}: ${err.message}`, { cause: err });
        }
      }
      applied.push(m.file);
    }

    // تأكيد عزل أدوار Supabase الافتراضية عن مخططات قيد بصلاحية المالك qayd_owner
    await client.query(`
      BEGIN;
      SET LOCAL ROLE qayd_owner;
      DO $$
      DECLARE r text;
      BEGIN
        FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
          IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
            EXECUTE format('REVOKE ALL ON SCHEMA app, app_private, app_migrations FROM %I', r);
          END IF;
        END LOOP;
      END $$;
      COMMIT;
    `);
  } finally {
    await client.end();
  }
  return applied;
}

const ADMIN_COMMANDS = {
  'ensure-key': ['qayd_context', 'app_private.ensure_context_key()'],
  'rotate-key': ['qayd_context', 'app_private.rotate_context_key()'],
  'purge-keys': ['qayd_context', 'app_private.purge_context_keys()'],
  'post-restore': ['qayd_auth', 'app_private.post_restore()'],
  'purge-auth': ['qayd_auth', 'app_private.purge_auth()'],
  'seal-audit': ['qayd_ops', 'app_private.seal_audit()'],
  'verify-audit': ['qayd_ops', 'app_private.verify_audit()'],
};

async function runAdmin(command) {
  const [role, call] = ADMIN_COMMANDS[command] || [];
  if (!call) throw new Error(`UNKNOWN_COMMAND: ${command}`);
  const client = await connectSupabase();
  try {
    await client.query(`SET ROLE ${role}`);
    const { rows } = await client.query(`SELECT ${call}::text AS result`);
    return rows[0].result;
  } finally {
    await client.end();
  }
}

const command = process.argv[2] || 'up';
try {
  const result = command === 'up' ? await migrateUp() : await runAdmin(command);
  console.log(JSON.stringify({ ok: true, command, count: Array.isArray(result) ? result.length : undefined, result }));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
