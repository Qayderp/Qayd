import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { startStack } from '../../scripts/v2-stack.mjs';

const stack = await startStack({ port: 0, dbPrefix: 'audit' });
const pool = new pg.Pool({ host: '127.0.0.1', port: stack.cluster.port, user: 'postgres', database: 'qayd_v2_dev' });

try {
  const report = {};

  // 1. Unindexed Foreign Keys (Speed Engineer Rule 1)
  const unindexedFks = await pool.query(`
    WITH fk_cols AS (
      SELECT
        c.conname,
        n.nspname AS schema_name,
        t.relname AS table_name,
        c.conrelid,
        c.conkey AS fk_attnums,
        array_agg(a.attname ORDER BY u.ord) AS fk_columns
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord) ON true
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
      WHERE c.contype = 'f'
        AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'ext', 'app_migrations')
      GROUP BY c.conname, n.nspname, t.relname, c.conrelid, c.conkey
    )
    SELECT
      f.schema_name,
      f.table_name,
      f.conname,
      f.fk_columns
    FROM fk_cols f
    WHERE NOT EXISTS (
      SELECT 1
      FROM pg_index i
      WHERE i.indrelid = f.conrelid
        AND i.indisvalid
        AND i.indpred IS NULL
        AND (i.indkey::int2[])[1:array_length(f.fk_attnums, 1)] = f.fk_attnums
    )
    ORDER BY f.schema_name, f.table_name, f.conname;
  `);
  report.unindexed_fks_count = unindexedFks.rows.length;
  report.unindexed_fks_sample = unindexedFks.rows.slice(0, 40);

  // 2. Check indexes on the 6 biggest growing tables from CLAUDE.md
  const bigTables = ['journal_lines', 'stock_movements', 'sales_invoices', 'purchase_invoices', 'audit_events', 'pos_events', 'journal_entries', 'products', 'customers', 'suppliers'];
  const bigTableIndexes = await pool.query(`
    SELECT
      n.nspname AS schema_name,
      t.relname AS table_name,
      i.relname AS index_name,
      pg_get_indexdef(ix.indexrelid) AS index_def
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
    LEFT JOIN pg_index ix ON ix.indrelid = t.oid
    LEFT JOIN pg_class i ON i.oid = ix.indexrelid
    WHERE t.relname = ANY($1)
      AND t.relkind = 'r'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY n.nspname, t.relname, i.relname;
  `, [bigTables]);
  report.big_table_indexes = bigTableIndexes.rows;

  // 3. Duplicate / Redundant indexes
  const dupIndexes = await pool.query(`
    SELECT
      n.nspname AS schema_name,
      t.relname AS table_name,
      am.amname AS method,
      array_agg(i.relname ORDER BY i.relname) AS index_names,
      ix.indkey::text AS key_cols,
      coalesce(pg_get_expr(ix.indexprs, ix.indrelid), '') AS exprs,
      coalesce(pg_get_expr(ix.indpred, ix.indrelid), '') AS pred
    FROM pg_index ix
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_am am ON am.oid = i.relam
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'ext', 'app_migrations')
    GROUP BY n.nspname, t.relname, am.amname, ix.indkey::text, coalesce(pg_get_expr(ix.indexprs, ix.indrelid), ''), coalesce(pg_get_expr(ix.indpred, ix.indrelid), '')
    HAVING count(*) > 1
    ORDER BY n.nspname, t.relname;
  `);
  report.duplicate_indexes = dupIndexes.rows;

  // 4. RLS Policy Audit: check any policy with USING (true) or missing WITH CHECK on ALL/INSERT/UPDATE
  const rlsPolicies = await pool.query(`
    SELECT
      schemaname,
      tablename,
      policyname,
      permissive,
      roles,
      cmd,
      qual,
      with_check
    FROM pg_policies
    WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
      AND (
        qual = 'true'
        OR with_check = 'true'
        OR (cmd IN ('ALL', 'INSERT', 'UPDATE') AND with_check IS NULL)
      )
    ORDER BY schemaname, tablename, policyname;
  `);
  report.suspicious_rls_policies = rlsPolicies.rows;

  // 5. Immutability / Triggers on Core Accounting & Stock Tables
  const coreTables = ['journal_entries', 'journal_lines', 'stock_movements', 'sales_invoices', 'purchase_invoices', 'cheques', 'vouchers', 'audit_events'];
  const triggers = await pool.query(`
    SELECT
      n.nspname AS schema_name,
      c.relname AS table_name,
      tg.tgname AS trigger_name,
      pg_get_triggerdef(tg.oid) AS trigger_def
    FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT tg.tgisinternal
      AND c.relname = ANY($1)
    ORDER BY n.nspname, c.relname, tg.tgname;
  `, [coreTables]);
  report.core_table_triggers = triggers.rows;

  // 6. Check all SQL list/read functions for unbounded SELECT (no LIMIT) or SELECT *
  const funcs = await pool.query(`
    SELECT
      n.nspname AS schema_name,
      p.proname AS func_name,
      pg_get_function_identity_arguments(p.oid) AS args,
      length(p.prosrc) AS src_len,
      (p.prosrc ~* 'limit\\s+') AS has_limit,
      (p.prosrc ~* 'offset\\s+') AS has_offset,
      (p.prosrc ~* 'select\\s+\\*') AS has_select_star,
      (p.prosrc ~* 'count\\(\\*\\)') AS has_count_star
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('app', 'app_private')
      AND (p.proname LIKE 'list_%' OR p.proname LIKE 'get_%' OR p.proname LIKE 'search_%' OR p.proname LIKE 'report_%')
    ORDER BY n.nspname, p.proname;
  `);
  report.read_functions_total = funcs.rows.length;
  report.list_funcs_without_limit = funcs.rows.filter(f => f.func_name.startsWith('list_') && !f.has_limit);
  report.list_funcs_with_offset = funcs.rows.filter(f => f.func_name.startsWith('list_') && f.has_offset);
  report.list_funcs_with_count_star = funcs.rows.filter(f => f.func_name.startsWith('list_') && f.has_count_star);
  report.funcs_with_select_star = funcs.rows.filter(f => f.has_select_star).slice(0, 30);

  // 7. Check tables without company_id (potential multi-tenant leaks or global tables)
  const noTenantTables = await pool.query(`
    SELECT n.nspname AS schema_name, c.relname AS table_name, c.relrowsecurity AS rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'ext', 'app_migrations')
      AND NOT EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped
      )
    ORDER BY n.nspname, c.relname;
  `);
  report.tables_without_company_id = noTenantTables.rows;

  fs.writeFileSync('/tmp/pg_deep_audit_report.json', JSON.stringify(report, null, 2));
  console.log('SUMMARY:', JSON.stringify({
    unindexed_fks_count: report.unindexed_fks_count,
    duplicate_indexes_count: report.duplicate_indexes.length,
    suspicious_rls_count: report.suspicious_rls_policies.length,
    core_triggers_count: report.core_table_triggers.length,
    read_functions_total: report.read_functions_total,
    list_funcs_without_limit_count: report.list_funcs_without_limit.length,
    list_funcs_with_offset_count: report.list_funcs_with_offset.length,
    list_funcs_with_count_star_count: report.list_funcs_with_count_star.length,
    funcs_with_select_star_count: report.funcs_with_select_star.length,
    tables_without_company_id_count: report.tables_without_company_id.length,
  }, null, 2));
} finally {
  await pool.end().catch(() => {});
  await stack.stop().catch(() => {});
}
