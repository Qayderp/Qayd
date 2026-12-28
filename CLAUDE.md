# QAYD V2 (منظومة قيد)

## Performance profile
- Tier: M (decided 2026-12-28)
- Expected users (6 months): 1,000–10,000 (multi-tenant companies, branches, warehouses, and POS registers)
- Biggest growing tables: `journal_lines`, `stock_movements`, `sales_invoices`, `purchase_invoices`, `audit_events`, `pos_events` (100k–5M rows/year)
- Freshness needs: Real-time exact for balances, stock, POS shifts, and payments; ETag + client cache for lists/catalog
- Images: Product & media WebP compressed (<= 512 KB, immutable ETag cache via `server/v2/http/media.js`)
- Infra budget: Self-hosted PostgreSQL 16 + Node.js 24 ESM (no external Redis/CDN required at Tier M)
- Always use the `speed-engineer` skill when touching DB queries/schema, lists, data fetching, images or loading states.
