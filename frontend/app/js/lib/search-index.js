// محرك فهرسة وبحث فوري في ذاكرة المتصفح (الدفعة 13):
// 1. normAr(text): توحيد عربي مطابق 100% لـ app_private.norm_search في PostgreSQL.
// 2. PrefixTrie: شجرة بادئات خفيفة O(k) للإكمال التلقائي الفوري أثناء الكتابة (< 1ms).
// 3. CatalogIndex: يجمع Hash Map O(1) للباركود/SKU/PLU مع PrefixTrie للبحث الفوري في نقطة البيع.

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

export function normAr(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(FA_DIGITS.indexOf(d)))
    .toLowerCase()
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

function normCodeKey(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(FA_DIGITS.indexOf(d)))
    .trim()
    .toUpperCase();
}

class TrieNode {
  constructor() {
    this.children = new Map();
    this.ids = new Set();
  }
}

export class PrefixTrie {
  constructor() {
    this.root = new TrieNode();
  }

  insert(word, id) {
    if (!word) return;
    let node = this.root;
    const len = Math.min(word.length, 32);
    for (let i = 0; i < len; i += 1) {
      const ch = word[i];
      let next = node.children.get(ch);
      if (!next) {
        next = new TrieNode();
        node.children.set(ch, next);
      }
      node = next;
      if (node.ids.size < 80) node.ids.add(id);
    }
  }

  searchPrefix(prefix, limit = 60) {
    if (!prefix) return [];
    let node = this.root;
    const len = Math.min(prefix.length, 32);
    for (let i = 0; i < len; i += 1) {
      node = node.children.get(prefix[i]);
      if (!node) return [];
    }
    const out = [];
    for (const id of node.ids) {
      out.push(id);
      if (out.length >= limit) break;
    }
    return out;
  }
}

/**
 * فهرس كتالوج نقطة البيع:
 * - Hash Map O(1) للباركود وSKU وPLU
 * - PrefixTrie O(k) لكلمات اسم الصنف والوسم والكود
 * - بحث جزئي احتياطي للنتائج الوسطى
 */
export class CatalogIndex {
  constructor() {
    this.clear();
  }

  clear() {
    this.byId = new Map();
    this.barcodeMap = new Map();
    this.skuMap = new Map();
    this.pluMap = new Map();
    this.trie = new PrefixTrie();
    this.entries = [];
  }

  build(rows = []) {
    this.clear();
    for (const r of rows) this.add(r);
  }

  add(r) {
    if (!r || !r.variant_id) return;
    const id = r.variant_id;
    const existed = this.byId.has(id);
    this.byId.set(id, r);

    const bc = normCodeKey(r.barcode);
    if (bc) this.barcodeMap.set(bc, r);
    const sku = normCodeKey(r.sku);
    if (sku) this.skuMap.set(sku, r);
    const plu = normCodeKey(r.plu);
    if (plu) this.pluMap.set(plu, r);

    const hay = normAr(`${r.product_name || ''} ${r.variant_label || ''} ${r.sku || ''} ${r.barcode || ''} ${r.plu || ''} ${r.category || ''}`);
    if (!existed) {
      this.entries.push({ id, row: r, hay });
    } else {
      const e = this.entries.find((x) => x.id === id);
      if (e) { e.row = r; e.hay = hay; }
    }

    const tokens = hay.split(/[\s\-_/]+/).filter((t) => t.length >= 1);
    for (const tok of tokens) this.trie.insert(tok, id);
  }

  /** بحث O(1) فوري بالباركود أو SKU (يتجاهل الأصناف الموزونة بـ PLU لتُعالج عبر الخادم) */
  lookupExactCode(rawCode) {
    const key = normCodeKey(rawCode);
    if (!key) return null;
    const hit = this.barcodeMap.get(key) || this.skuMap.get(key) || null;
    if (!hit || hit.plu) return null;
    return hit;
  }

  /** بحث فوري في الذاكرة (< 1ms) بترتيب: كود/باركود تام ← بادئة Trie ← مطابقة جزئية */
  search(rawQuery, limit = 120) {
    const q = normAr(rawQuery);
    if (!q) return this.entries.slice(0, limit).map((e) => e.row);

    const seen = new Set();
    const out = [];
    const push = (row) => {
      if (!row || seen.has(row.variant_id)) return;
      seen.add(row.variant_id);
      out.push(row);
    };

    // 1. O(1) exact barcode / SKU / PLU hit
    const codeKey = normCodeKey(rawQuery);
    if (codeKey) {
      push(this.barcodeMap.get(codeKey));
      push(this.skuMap.get(codeKey));
      push(this.pluMap.get(codeKey));
    }

    // 2. O(k) PrefixTrie hit on query tokens (intersection for multi-word queries)
    const terms = q.split(' ').filter(Boolean);
    if (terms.length) {
      let candidateIds = this.trie.searchPrefix(terms[0], limit * 2);
      for (let t = 1; t < terms.length && candidateIds.length; t += 1) {
        const nextSet = new Set(this.trie.searchPrefix(terms[t], limit * 2));
        candidateIds = candidateIds.filter((id) => nextSet.has(id));
      }
      for (const id of candidateIds) {
        push(this.byId.get(id));
        if (out.length >= limit) return out;
      }
    }

    // 3. Substring fallback for mid-word matches
    if (out.length < limit) {
      for (const e of this.entries) {
        if (seen.has(e.id)) continue;
        let ok = true;
        for (const term of terms) {
          if (!e.hay.includes(term)) { ok = false; break; }
        }
        if (ok) {
          push(e.row);
          if (out.length >= limit) break;
        }
      }
    }
    return out;
  }
}
