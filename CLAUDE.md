# QAYD V2 (منظومة قيد)

## Performance profile
- Tier: M (updated 2026-12-31 after Holding Group live audit & Batch 1–3 remediation)
- Expected users (6 months): 1,000–50,000 (holding group multi-tenant companies, branches, warehouses, POS registers, and public storefront shoppers)
- Biggest growing tables: `journal_lines`, `stock_movements`, `sales_invoices`, `purchase_invoices`, `expenses`, `store_orders`, `store_abandoned_carts`, `store_waitlist`, `audit_events`, `pos_events` (100k–5M rows/year)
- Database & pagination rules: Composite filter+sort indexes (`0152`) on growing tables; strict keyset (cursor) pagination (`ORDER BY id DESC LIMIT 101` with `id < p_after`); 500-product safety cap (`products_truncated`) on `get_public_storefront_bundle`
- Freshness needs: Real-time exact for balances, stock, POS shifts, and payments; ETag + `public, max-age=15, stale-while-revalidate=60` for public storefront bundle; immutable `max-age=31536000` for product media
- Images & Loading UX: Product & media WebP compressed (<= 512 KB via `server/v2/http/media.js`); explicit `width`/`height` (`400x500`, `4/5` aspect ratio) + `decoding="async"` + `fetchpriority="high"` on first LCP card + `loading="lazy"` below fold; instant first-paint skeleton shell in `store.html` & `storefront-public.js` with error retry under Slow 4G
- Infra budget: Self-hosted PostgreSQL 16 + Node.js 24 ESM (no external Redis or paid image CDN required at Tier M)
- Always use the `speed-engineer` skill when touching DB queries/schema, lists, data fetching, images or loading states.
