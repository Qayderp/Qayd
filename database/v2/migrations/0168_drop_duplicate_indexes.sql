-- الدفعة 29 (الترحيل 0168): إزالة الفهرس المكرر الحقيقي الوحيد في مخطط app
-- الفهرس app.depreciation_lines_asset_idx على (company_id, asset_id, period_ym DESC)
-- مكرر بالكامل مع فهرس القيد الفريد depreciation_lines_company_id_asset_id_period_ym_key
-- على (company_id, asset_id, period_ym)، لأن فهارس B-tree في PostgreSQL تدعم المسح العكسي
-- (Index Scan Backward) تلقائياً بنفس الكفاءة.
-- ملاحظة: فهارس التعبيرات (pg_trgm) على products وproduct_variants وparties ليست مكررة؛
-- فكل منها يفهرس عموداً أو تعبيراً مختلفاً (lower(name) المستعمل في 0145/0158، مقابل
-- norm_search(name) وnorm_search(code) وnorm_search(label) وnorm_search(sku) في 0160).
SET LOCAL ROLE qayd_owner;

DROP INDEX IF EXISTS app.depreciation_lines_asset_idx;
