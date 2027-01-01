// واجهة المتجر العام للزبائن في قيد V2 — مبنية بالـ DOM النقي (صفر innerHTML / صفر روابط خارجية)
// متصلة مباشرة بـ /api/v2/public/store/:slug/* مع دعم أنماط Runway / Arch / Dive و GSAP + Lenis.

const root = document.getElementById('store-root');

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'on' && typeof v === 'object') {
      for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    } else if (k === 'value') node.value = String(v);
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k === 'selected') node.selected = Boolean(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const ch of children.flat()) {
    if (ch === null || ch === undefined || ch === false) continue;
    node.appendChild(typeof ch === 'string' || typeof ch === 'number' ? document.createTextNode(String(ch)) : ch);
  }
  return node;
}

function mount(parent, ...children) {
  while (parent.firstChild) parent.removeChild(parent.firstChild);
  for (const ch of children.flat()) {
    if (ch === null || ch === undefined || ch === false) continue;
    parent.appendChild(typeof ch === 'string' || typeof ch === 'number' ? document.createTextNode(String(ch)) : ch);
  }
}

function resolveSlug() {
  const m = /^\/s\/([a-z0-9][a-z0-9-]{1,48}[a-z0-9])\/?$/i.exec(location.pathname);
  if (m) return m[1].toLowerCase();
  const q = new URLSearchParams(location.search).get('slug');
  if (q && /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/i.test(q.trim())) return q.trim().toLowerCase();
  return null;
}

function fmtMoney(n, cur = 'د.ل') {
  return `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} ${cur}`;
}

function waHref(phone, msg) {
  const digits = String(phone || '').replace(/[^0-9]/g, '').replace(/^0/, '218');
  if (!digits) return null;
  return `whatsapp://send?phone=${digits}&text=${encodeURIComponent(msg)}`;
}

let toastTimer = null;
function showToast(msg) {
  const prev = document.querySelector('.st-toast');
  if (prev) prev.remove();
  const t = el('div', { class: 'st-toast', role: 'status', 'aria-live': 'polite' }, msg);
  document.body.appendChild(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 3200);
}

const state = {
  slug: resolveSlug(),
  bundle: null,
  q: '',
  categoryId: 'all',
  brandId: 'all',
  sort: 'featured',
  cart: [],
  promo: null,
  fulfillment: 'courier',
  cityId: '',
  customerName: '',
  customerPhone: '',
  area: '',
  notes: '',
  sessionKey: '',
  lastOrder: null,
  drawerOpen: false,
  wishlist: [],
  onlyWishlist: false,
};

function cartStorageKey() { return `qayd_store_cart_${state.slug || 'default'}`; }
function sessionStorageKey() { return `qayd_store_sid_${state.slug || 'default'}`; }
function wishStorageKey() { return `qayd_store_wish_${state.slug || 'default'}`; }

function loadWishlist() {
  try {
    const raw = localStorage.getItem(wishStorageKey());
    state.wishlist = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(state.wishlist)) state.wishlist = [];
  } catch { state.wishlist = []; }
}
function saveWishlist() {
  try { localStorage.setItem(wishStorageKey(), JSON.stringify(state.wishlist)); } catch {}
}
function updateWishBadges() {
  document.querySelectorAll('[data-wish-badge]').forEach((n) => { n.textContent = String(state.wishlist.length); });
}
function toggleWishlist(prodId) {
  const key = String(prodId);
  const idx = state.wishlist.indexOf(key);
  if (idx >= 0) {
    state.wishlist.splice(idx, 1);
    showToast('تمت الإزالة من المفضلة');
  } else {
    state.wishlist.push(key);
    showToast('تمت الإضافة إلى المفضلة ♡');
  }
  saveWishlist();
  updateWishBadges();
}

function loadCart() {
  try {
    const raw = localStorage.getItem(cartStorageKey());
    state.cart = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(state.cart)) state.cart = [];
  } catch { state.cart = []; }
  try {
    let sid = localStorage.getItem(sessionStorageKey());
    if (!sid) {
      sid = `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(sessionStorageKey(), sid);
    }
    state.sessionKey = sid;
  } catch { state.sessionKey = `st-${Date.now().toString(36)}`; }
  loadWishlist();
}

function saveCart() {
  try { localStorage.setItem(cartStorageKey(), JSON.stringify(state.cart)); } catch {}
}

const PUB_FONTS = {
  ibm: "'IBM Plex Sans Arabic', system-ui, sans-serif",
  readex: "'Readex Pro', 'IBM Plex Sans Arabic', system-ui, sans-serif",
  editorial: "Georgia, 'Readex Pro', 'IBM Plex Sans Arabic', serif",
  system: "system-ui, -apple-system, 'Segoe UI', sans-serif",
};

function applyTheme(store) {
  const th = store?.theme || {};
  const preset = ['runway', 'arch', 'dive'].includes(th.preset) ? th.preset : 'runway';
  document.documentElement.setAttribute('data-preset', preset);
  const s = document.documentElement.style;
  if (/^#[0-9a-f]{6}$/i.test(th.accent || '')) s.setProperty('--st-accent', th.accent);
  if (/^#[0-9a-f]{6}$/i.test(th.accentInk || '')) s.setProperty('--st-accent-ink', th.accentInk);
  if (/^#[0-9a-f]{6}$/i.test(th.bg || '')) s.setProperty('--st-bg', th.bg);
  if (/^#[0-9a-f]{6}$/i.test(th.surface || '')) s.setProperty('--st-surface', th.surface);
  if (/^#[0-9a-f]{6}$/i.test(th.soft || '')) s.setProperty('--st-soft', th.soft);
  if (/^#[0-9a-f]{6}$/i.test(th.ink || '')) s.setProperty('--st-ink', th.ink);
  if (/^#[0-9a-f]{6}$/i.test(th.heroBg || '')) s.setProperty('--st-hero-bg', th.heroBg);
  if (PUB_FONTS[th.fontFamily]) s.setProperty('--st-font', PUB_FONTS[th.fontFamily]);
  const bSize = Number(th.bodySize);
  if (bSize >= 13 && bSize <= 18) s.setProperty('--st-body-size', `${bSize}px`);
  const hScale = Number(th.headingScale);
  if (hScale >= 0.85 && hScale <= 1.35) s.setProperty('--st-h-scale', String(hScale));
  document.title = store?.name ? `${store.name} — متجر قيد` : 'المتجر الإلكتروني — قيد';
}

async function initMotion() {
  if (state.bundle?.store?.theme?.smoothMotion === false) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  try {
    const { default: Lenis } = await import('/vendor/lenis.js');
    const lenis = new Lenis({ duration: 1.05, smoothWheel: true });
    const raf = (t) => { lenis.raf(t); requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
  } catch {}
  try {
    const mod = await import('/vendor/gsap/index.js');
    const gsap = mod.gsap || mod.default;
    if (gsap) {
      gsap.from('.st-hero-card', { y: 18, opacity: 0, duration: 0.55, ease: 'power2.out', clearProps: 'transform,opacity' });
      gsap.from('.st-card', { y: 16, opacity: 0, duration: 0.45, stagger: 0.04, ease: 'power2.out', clearProps: 'transform,opacity' });
    }
  } catch {}
}

async function apiJson(path, opts = {}) {
  const res = await fetch(`/api/v2/public/store/${state.slug}/${path}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'تعذر تنفيذ الطلب');
  return data;
}

function productById(productId) {
  return (state.bundle?.products || []).find((pr) => pr.id === productId) || null;
}

function effectiveUnitPrice(productId, basePrice, qty) {
  const base = Number(basePrice || 0);
  const pr = productById(productId);
  const tiers = (pr?.price_tiers || []).slice().sort((a, b) => Number(b.min_qty) - Number(a.min_qty));
  const hit = tiers.find((t) => Number(qty || 1) >= Number(t.min_qty) && Number(t.unit_price) < base);
  return hit ? Number(hit.unit_price) : base;
}

function cartSubtotal() {
  return state.cart.reduce((sum, item) => sum + effectiveUnitPrice(item.product_id, item.price, item.qty) * Number(item.qty || 1), 0);
}

function selectedCity() {
  const cities = state.bundle?.shipping_cities || [];
  return cities.find((c) => String(c.city_id) === String(state.cityId)) || null;
}

function calcDeliveryFee(subtotal) {
  if (state.fulfillment !== 'courier') return 0;
  if (state.promo?.free_shipping) return 0;
  const freeAt = Number(state.bundle?.store?.free_shipping_threshold || 0);
  if (freeAt > 0 && subtotal >= freeAt) return 0;
  const ci = selectedCity();
  return ci ? Number(ci.fee || 0) : 0;
}

let abandonTimer = null;
function scheduleAbandonCapture() {
  clearTimeout(abandonTimer);
  if (!state.cart.length || !state.customerPhone || state.customerPhone.replace(/[^0-9]/g, '').length < 9) return;
  abandonTimer = setTimeout(() => {
    apiJson('cart', {
      method: 'POST',
      body: {
        session_key: state.sessionKey,
        customer_name: state.customerName || undefined,
        customer_phone: state.customerPhone,
        city_id: state.cityId ? Number(state.cityId) : undefined,
        subtotal: cartSubtotal(),
        items: state.cart.map((it) => ({ variant_id: it.variant_id, product_name: it.product_name, variant_label: it.variant_label, qty: it.qty, price: it.price })),
      },
    }).catch(() => {});
  }, 1500);
}

function addToCart(product, variant, qty = 1) {
  const cur = state.cart.find((x) => x.variant_id === variant.id);
  const maxQty = Number(variant.available_qty ?? 999);
  if (cur) {
    cur.qty = Math.min(maxQty > 0 ? maxQty : 99, cur.qty + qty);
  } else {
    state.cart.push({
      product_id: product.id,
      variant_id: variant.id,
      product_name: product.name,
      variant_label: variant.label || '',
      price: Number(variant.price ?? product.price ?? 0),
      qty,
    });
  }
  state.promo = null;
  saveCart();
  updateCartBadges();
  showToast(`أُضيف «${product.name}» إلى السلة`);
}

function updateCartBadges() {
  const count = state.cart.reduce((s, it) => s + Number(it.qty || 0), 0);
  document.querySelectorAll('[data-cart-badge]').forEach((b) => { b.textContent = String(count); });
}

function openWaitlistModal(product, variant) {
  const nameIn = el('input', { class: 'st-input', placeholder: 'اسمك الكريم', value: state.customerName });
  const phoneIn = el('input', { class: 'st-input', placeholder: '091xxxxxxx', dir: 'ltr', value: state.customerPhone });
  const msgBox = el('div', {});
  const close = () => wrap.remove();

  const submitBtn = el('button', {
    class: 'st-btn st-btn-primary',
    type: 'button',
    on: {
      click: async () => {
        submitBtn.disabled = true;
        try {
          await apiJson('waitlist', {
            method: 'POST',
            body: { product_id: product.id, variant_id: variant?.id || null, customer_name: nameIn.value.trim(), customer_phone: phoneIn.value.trim() },
          });
          showToast('تم تسجيلك في قائمة الانتظار بنجاح');
          close();
        } catch (err) {
          mount(msgBox, el('div', { class: 'st-notice st-notice-err' }, err.message));
          submitBtn.disabled = false;
        }
      },
    },
  }, 'أخبرني عند توفر الصنف');

  const wrap = el('div', { class: 'st-modal-wrap', on: { click: (e) => { if (e.target === wrap) close(); } } },
    el('div', { class: 'st-modal', role: 'dialog', 'aria-modal': 'true' },
      el('div', { class: 'st-modal-head' },
        el('h2', {}, 'قائمة الانتظار — إشعار التوفر'),
        el('button', { class: 'st-btn st-btn-sm', type: 'button', on: { click: close } }, 'إغلاق'),
      ),
      el('div', { class: 'st-modal-body' },
        el('div', { class: 'st-notice' }, `${product.name}${variant?.label ? ` (${variant.label})` : ''}`),
        el('label', { class: 'st-field' }, el('span', {}, 'الاسم'), nameIn),
        el('label', { class: 'st-field' }, el('span', {}, 'رقم الهاتف الليبي (واتساب)'), phoneIn),
        msgBox,
        submitBtn,
      ),
    ),
  );
  document.body.appendChild(wrap);
}

function buildProductReviewsSection(product) {
  const reviews = product.reviews || [];
  const count = Number(product.rating_count || 0);
  const avg = product.rating_avg != null ? Number(product.rating_avg).toFixed(1) : null;
  const formWrap = el('div', { class: 'st-review-form', hidden: true });
  const revName = el('input', { class: 'st-input', placeholder: 'اسمك الكريم', value: state.customerName });
  const revPhone = el('input', { class: 'st-input', placeholder: 'رقم الهاتف (اختياري لتوثيق الشراء)', dir: 'ltr', value: state.customerPhone });
  const revOrder = el('input', { class: 'st-input', placeholder: 'رقم الطلب ST-... (اختياري)', dir: 'ltr' });
  const revRating = el('select', { class: 'st-select', 'aria-label': 'التقييم بالنجوم' },
    el('option', { value: '5', selected: true }, '★★★★★ (5 - ممتاز)'),
    el('option', { value: '4' }, '★★★★☆ (4 - جيد جداً)'),
    el('option', { value: '3' }, '★★★☆☆ (3 - جيد)'),
    el('option', { value: '2' }, '★★☆☆☆ (2 - مقبول)'),
    el('option', { value: '1' }, '★☆☆☆☆ (1 - ضعيف)'),
  );
  const revComment = el('textarea', { class: 'st-input', rows: '2', placeholder: 'شاركنا رأيك في جودة الصنف...' });
  const revMsg = el('div', {});
  const sendBtn = el('button', {
    type: 'button',
    class: 'st-btn st-btn-primary st-btn-sm',
    on: {
      click: async () => {
        sendBtn.disabled = true;
        try {
          const r = await apiJson('reviews', {
            method: 'POST',
            body: {
              product_id: product.id,
              customer_name: revName.value.trim(),
              customer_phone: revPhone.value.trim() || null,
              order_no: revOrder.value.trim() || null,
              rating: Number(revRating.value || 5),
              comment: revComment.value.trim() || null,
            },
          });
          mount(revMsg, el('div', { class: 'st-notice st-notice-ok' }, r.verified_purchase
            ? 'شكراً لتقييمك الموثق! سيظهر فور اعتماده من المتجر.'
            : 'تم إرسال تقييمك بنجاح وسيظهر بعد مراجعة المتجر.'));
          revComment.value = '';
        } catch (err) {
          mount(revMsg, el('div', { class: 'st-notice st-notice-err' }, err.message));
        } finally {
          sendBtn.disabled = false;
        }
      },
    },
  }, 'إرسال التقييم');

  mount(formWrap,
    el('label', { class: 'st-field' }, el('span', {}, 'الاسم *'), revName),
    el('label', { class: 'st-field' }, el('span', {}, 'التقييم *'), revRating),
    el('div', { class: 'st-row-2' },
      el('label', { class: 'st-field' }, el('span', {}, 'رقم الطلب (لتوثيق الشراء)'), revOrder),
      el('label', { class: 'st-field' }, el('span', {}, 'رقم الهاتف'), revPhone),
    ),
    el('label', { class: 'st-field' }, el('span', {}, 'تعليقك'), revComment),
    revMsg,
    sendBtn,
  );

  const toggleBtn = el('button', {
    type: 'button',
    class: 'st-btn st-btn-sm',
    on: { click: () => { formWrap.hidden = !formWrap.hidden; } },
  }, 'أضف تقييمك');

  return el('div', { class: 'st-reviews-box' },
    el('div', { class: 'st-reviews-head' },
      el('strong', {}, count > 0 ? `تقييمات الزبائن — ★ ${avg} (${count})` : 'تقييمات الزبائن'),
      toggleBtn,
    ),
    formWrap,
    !reviews.length
      ? el('div', { class: 'st-card-meta' }, 'لا توجد تقييمات معتمدة بعد. كن أول من يقيّم هذا الصنف!')
      : el('div', { class: 'st-reviews-list' }, ...reviews.map((rv) => el('div', { class: 'st-review-item' },
        el('div', { class: 'st-review-top' },
          el('strong', {}, rv.customer_name),
          rv.verified_purchase ? el('span', { class: 'st-verified-tag' }, 'شراء موثق ✓') : null,
          el('span', { class: 'st-stars' }, '★'.repeat(Number(rv.rating || 5)) + '☆'.repeat(5 - Number(rv.rating || 5))),
        ),
        rv.comment ? el('p', { class: 'st-review-comment' }, rv.comment) : null,
      ))),
  );
}

function openProductModal(product) {
  const cur = state.bundle?.store?.currency_label || 'د.ل';
  const variants = product.variants || [];
  let chosen = variants.find((v) => Number(v.available_qty || 0) > 0) || variants[0];
  const close = () => wrap.remove();

  const priceEl = el('div', { class: 'st-price-row' });
  const stockEl = el('div', { class: 'st-card-meta' });
  const chipsWrap = el('div', { class: 'st-variant-list' });
  const actionWrap = el('div', { class: 'st-card-foot' });

  function paintVariant() {
    mount(priceEl,
      el('span', { class: 'st-price' }, fmtMoney(chosen?.price ?? product.price, cur)),
      product.compare_at_price ? el('span', { class: 'st-compare' }, fmtMoney(product.compare_at_price, cur)) : null,
    );
    const avail = Number(chosen?.available_qty ?? 0);
    mount(stockEl, avail > 0 ? `المتاح حالياً في المخزون: ${avail}` : 'نفد المخزون حالياً لهذه النسخة');
    mount(chipsWrap, ...variants.map((v) => {
      const attrsText = (v.attributes || []).map((a) => `${a.name}: ${a.value}`).join(' · ');
      const label = attrsText || v.label || v.sku || 'النسخة الأساسية';
      return el('button', {
        type: 'button',
        class: `st-variant-chip${chosen?.id === v.id ? ' is-selected' : ''}`,
        on: { click: () => { chosen = v; paintVariant(); } },
      }, label);
    }));
    if (avail > 0) {
      mount(actionWrap, el('button', {
        type: 'button',
        class: 'st-btn st-btn-primary',
        on: { click: () => { addToCart(product, chosen, 1); close(); openCartDrawer(); } },
      }, 'أضف للسلة وأكمل الطلب'));
    } else {
      mount(actionWrap, el('button', {
        type: 'button',
        class: 'st-btn',
        on: { click: () => { close(); openWaitlistModal(product, chosen); } },
      }, 'أخبرني عند التوفر'));
    }
  }
  paintVariant();

  const wrap = el('div', { class: 'st-modal-wrap', on: { click: (e) => { if (e.target === wrap) close(); } } },
    el('div', { class: 'st-modal', role: 'dialog', 'aria-modal': 'true' },
      el('div', { class: 'st-modal-head' },
        el('h2', {}, product.name),
        el('button', { class: 'st-btn st-btn-sm', type: 'button', on: { click: close } }, 'إغلاق'),
      ),
      el('div', { class: 'st-modal-body' },
        product.image_url ? el('img', { src: product.image_url, alt: product.name, class: 'st-card-media', width: '600', height: '750', decoding: 'async', fetchpriority: 'high' }) : null,
        product.description ? el('p', {}, product.description) : null,
        priceEl,
        stockEl,
        (product.price_tiers || []).length ? el('div', { class: 'st-tier-box' },
          el('div', { class: 'st-card-meta' }, 'عروض الكميات (تُطبّق تلقائياً في السلة):'),
          el('div', { class: 'st-tier-list' }, ...(product.price_tiers || []).map((t) => el('button', {
            type: 'button',
            class: 'st-tier-chip',
            on: {
              click: () => {
                if (Number(chosen?.available_qty ?? 0) >= Number(t.min_qty)) {
                  addToCart(product, chosen, Number(t.min_qty));
                  close();
                  openCartDrawer();
                } else {
                  showToast('الكمية المطلوبة للعرض تتجاوز المتاح حالياً');
                }
              },
            },
          }, `${t.label ? `${t.label}: ` : ''}${t.min_qty}+ قطع ← ${fmtMoney(t.unit_price, cur)}`))),
        ) : null,
        variants.length > 1 ? el('div', { class: 'st-field' }, el('span', {}, 'اختر المواصفات / التنويعة'), chipsWrap) : null,
        actionWrap,
        buildProductReviewsSection(product),
      ),
    ),
  );
  document.body.appendChild(wrap);
}

function openTrackModal(prefillNo = '', prefillPhone = '') {
  const cur = state.bundle?.store?.currency_label || 'د.ل';
  const noIn = el('input', { class: 'st-input', placeholder: 'مثال: ST-A1B2C3', dir: 'ltr', value: prefillNo });
  const phIn = el('input', { class: 'st-input', placeholder: '091xxxxxxx', dir: 'ltr', value: prefillPhone || state.customerPhone });
  const resBox = el('div', {});
  const close = () => wrap.remove();

  const statusMap = {
    pending_review: 'قيد المراجعة من المتجر',
    confirmed: 'تم التأكيد وجارٍ التجهيز',
    converted: 'مؤكد ومحجوز في منظومة قيد',
    cancelled: 'ملغي',
  };

  const btn = el('button', {
    class: 'st-btn st-btn-primary',
    type: 'button',
    on: {
      click: async () => {
        btn.disabled = true;
        try {
          const data = await apiJson('orders/track', { method: 'POST', body: { order_no: noIn.value.trim(), phone: phIn.value.trim() } });
          if (!data.found) {
            mount(resBox, el('div', { class: 'st-notice st-notice-err' }, 'لم يُعثر على طلب مطابق لرقم الطلب ورقم الهاتف.'));
          } else {
            mount(resBox, el('div', { class: 'st-notice st-notice-ok' },
              el('strong', {}, `طلب رقم ${data.order_no}`),
              el('div', {}, `الحالة: ${statusMap[data.status] || data.status}`),
              data.reservation_stage ? el('div', {}, `مرحلة التجهيز/التوصيل: ${data.reservation_stage}`) : null,
              el('div', {}, `الإجمالي: ${fmtMoney(data.total, cur)}`),
              ...(data.lines || []).map((l) => el('div', { class: 'st-card-meta' }, `• ${l.product_name} × ${l.qty}`)),
            ));
          }
        } catch (err) {
          mount(resBox, el('div', { class: 'st-notice st-notice-err' }, err.message));
        } finally { btn.disabled = false; }
      },
    },
  }, 'تتبع الطلب');

  const wrap = el('div', { class: 'st-modal-wrap', on: { click: (e) => { if (e.target === wrap) close(); } } },
    el('div', { class: 'st-modal', role: 'dialog', 'aria-modal': 'true' },
      el('div', { class: 'st-modal-head' },
        el('h2', {}, 'تتبع طلبك'),
        el('button', { class: 'st-btn st-btn-sm', type: 'button', on: { click: close } }, 'إغلاق'),
      ),
      el('div', { class: 'st-modal-body' },
        el('label', { class: 'st-field' }, el('span', {}, 'رقم الطلب'), noIn),
        el('label', { class: 'st-field' }, el('span', {}, 'رقم الهاتف المسجل في الطلب'), phIn),
        btn,
        resBox,
      ),
    ),
  );
  document.body.appendChild(wrap);
}

function openCartDrawer() {
  state.drawerOpen = true;
  const existing = document.querySelector('.st-backdrop');
  if (existing) existing.remove();

  const cur = state.bundle?.store?.currency_label || 'د.ل';
  const cities = state.bundle?.shipping_cities || [];
  if (!state.cityId && cities.length) state.cityId = String(cities[0].city_id);

  const bodyEl = el('div', { class: 'st-drawer-body' });
  const footEl = el('div', { class: 'st-drawer-foot' });
  const close = () => { state.drawerOpen = false; backdrop.remove(); };

  function paintDrawer() {
    if (state.lastOrder) {
      const o = state.lastOrder;
      const wa = waHref(state.bundle?.store?.whatsapp_phone, `مرحباً، أرسلت الطلب رقم ${o.order_no} بقيمة ${fmtMoney(o.total, cur)}`);
      mount(bodyEl,
        el('div', { class: 'st-notice st-notice-ok' },
          el('h3', {}, 'تم استلام طلبك بنجاح!'),
          el('p', {}, `رقم الطلب: ${o.order_no}`),
          el('p', {}, o.reserved_directly ? 'تم حجز الأصناف مباشرة من المخزون وتثبيت طلبك فوراً.' : 'طلبك قيد المراجعة وسيتواصل معك فريق المتجر لتأكيد التوصيل.'),
          el('p', {}, `الإجمالي النهائي: ${fmtMoney(o.total, cur)}`),
        ),
        wa ? el('a', { class: 'st-btn st-btn-primary', href: wa }, 'إرسال تأكيد عبر واتساب') : null,
        el('button', {
          class: 'st-btn',
          type: 'button',
          on: { click: () => { const no = o.order_no; const ph = state.customerPhone; state.lastOrder = null; close(); openTrackModal(no, ph); } },
        }, 'تتبع حالة هذا الطلب'),
      );
      mount(footEl, el('button', { class: 'st-btn', type: 'button', on: { click: () => { state.lastOrder = null; close(); } } }, 'العودة للتسوق'));
      return;
    }

    if (!state.cart.length) {
      mount(bodyEl, el('div', { class: 'st-empty' }, el('strong', {}, 'سلة التسوق فارغة'), el('span', { class: 'st-card-meta' }, 'اختر أصنافك المفضلة من المتجر لإتمام الطلب.')));
      mount(footEl, el('button', { class: 'st-btn st-btn-primary', type: 'button', on: { click: close } }, 'تصفح المنتجات'));
      return;
    }

    const subtotal = cartSubtotal();
    const discount = Number(state.promo?.discount_amount || 0);
    const fee = calcDeliveryFee(subtotal);
    const total = Math.max(0, subtotal - discount + fee);
    const freeAt = Number(state.bundle?.store?.free_shipping_threshold || 0);

    const promoIn = el('input', { class: 'st-input', placeholder: 'أدخل كود الخصم', dir: 'ltr', value: state.promo?.code || '' });
    const promoMsg = el('div', { class: 'st-card-meta' }, state.promo ? `تم تطبيق الكود ${state.promo.code}` : '');
    const errBox = el('div', {});

    const nameIn = el('input', { class: 'st-input', placeholder: 'الاسم الكامل', value: state.customerName, on: { input: (e) => { state.customerName = e.target.value; scheduleAbandonCapture(); } } });
    const phoneIn = el('input', { class: 'st-input', placeholder: '091xxxxxxx', dir: 'ltr', value: state.customerPhone, on: { input: (e) => { state.customerPhone = e.target.value; scheduleAbandonCapture(); } } });
    const areaIn = el('input', { class: 'st-input', placeholder: 'المنطقة / أقرب نقطة دالة', value: state.area, on: { input: (e) => { state.area = e.target.value; } } });
    const notesIn = el('input', { class: 'st-input', placeholder: 'ملاحظات للمندوب (اختياري)', value: state.notes, on: { input: (e) => { state.notes = e.target.value; } } });

    const fulSelect = el('select', {
      class: 'st-select',
      on: { change: (e) => { state.fulfillment = e.target.value; paintDrawer(); } },
    },
      el('option', { value: 'courier', selected: state.fulfillment === 'courier' }, 'توصيل عبر مندوب (الدفع عند الاستلام)'),
      el('option', { value: 'pickup', selected: state.fulfillment === 'pickup' }, 'استلام مباشر من الفرع (مجاني)'),
    );

    const citySelect = el('select', {
      class: 'st-select',
      on: { change: (e) => { state.cityId = e.target.value; scheduleAbandonCapture(); paintDrawer(); } },
    }, ...cities.map((c) => el('option', { value: c.city_id, selected: String(c.city_id) === String(state.cityId) }, `${c.name} — ${fmtMoney(c.fee, cur)}${c.eta ? ` (${c.eta})` : ''}`)));

    const itemsNodes = state.cart.map((it, idx) => {
      const eff = effectiveUnitPrice(it.product_id, it.price, it.qty);
      const saved = Math.max(0, (Number(it.price || 0) - eff) * Number(it.qty || 1));
      return el('div', { class: 'st-cart-item' },
      el('div', {},
        el('strong', {}, it.product_name),
        it.variant_label ? el('div', { class: 'st-card-meta' }, it.variant_label) : null,
        el('div', { class: 'st-card-meta' },
          fmtMoney(eff, cur),
          saved > 0 ? el('span', { class: 'st-tier-saved' }, ` (وفّرت ${fmtMoney(saved, cur)})`) : null,
        ),
      ),
      el('div', { class: 'st-qty-box' },
        el('button', { class: 'st-qty-btn', type: 'button', 'aria-label': 'إنقاص', on: { click: () => { if (it.qty > 1) it.qty -= 1; else state.cart.splice(idx, 1); state.promo = null; saveCart(); updateCartBadges(); paintDrawer(); } } }, '−'),
        el('span', {}, String(it.qty)),
        el('button', { class: 'st-qty-btn', type: 'button', 'aria-label': 'زيادة', on: { click: () => { it.qty += 1; state.promo = null; saveCart(); updateCartBadges(); paintDrawer(); } } }, '+'),
      ),
    );
    });

    mount(bodyEl,
      freeAt > 0 ? el('div', { class: 'st-notice' }, subtotal >= freeAt ? 'تهانينا! مؤهل للتوصيل المجاني' : `أضف بقيمة ${fmtMoney(freeAt - subtotal, cur)} للحصول على توصيل مجاني`) : null,
      ...itemsNodes,
      el('div', { class: 'st-field' },
        el('span', {}, 'كود الخصم'),
        el('div', { class: 'st-promo-row' },
          promoIn,
          el('button', {
            class: 'st-btn st-btn-sm',
            type: 'button',
            on: {
              click: async () => {
                const code = promoIn.value.trim();
                if (!code) return;
                try {
                  const r = await apiJson('promo/validate', { method: 'POST', body: { code, subtotal } });
                  if (r.valid) { state.promo = r; showToast('تم تفعيل كود الخصم'); paintDrawer(); }
                  else { state.promo = null; promoMsg.textContent = r.reason || 'الكود غير صالح'; }
                } catch (err) { promoMsg.textContent = err.message; }
              },
            },
          }, 'تطبيق'),
        ),
        promoMsg,
      ),
      el('div', { class: 'st-row-2' },
        el('label', { class: 'st-field' }, el('span', {}, 'الاسم الكامل *'), nameIn),
        el('label', { class: 'st-field' }, el('span', {}, 'رقم الهاتف الليبي *'), phoneIn),
      ),
      el('label', { class: 'st-field' }, el('span', {}, 'طريقة الاستلام'), fulSelect),
      state.fulfillment === 'courier' && cities.length ? el('label', { class: 'st-field' }, el('span', {}, 'المدينة *'), citySelect) : null,
      state.fulfillment === 'courier' ? el('label', { class: 'st-field' }, el('span', {}, 'المنطقة / العنوان'), areaIn) : null,
      el('label', { class: 'st-field' }, el('span', {}, 'ملاحظات'), notesIn),
      errBox,
    );

    const submitBtn = el('button', {
      class: 'st-btn st-btn-primary',
      type: 'button',
      on: {
        click: async () => {
          submitBtn.disabled = true;
          try {
            const r = await apiJson('orders', {
              method: 'POST',
              body: {
                customer_name: state.customerName.trim(),
                customer_phone: state.customerPhone.trim(),
                fulfillment: state.fulfillment,
                city_id: state.fulfillment === 'courier' && state.cityId ? Number(state.cityId) : null,
                area: state.area.trim() || null,
                notes: state.notes.trim() || null,
                promo_code: state.promo?.code || null,
                session_key: state.sessionKey,
                items: state.cart.map((it) => ({ variant_id: it.variant_id, qty: it.qty })),
              },
            });
            state.lastOrder = r;
            state.cart = [];
            state.promo = null;
            saveCart();
            updateCartBadges();
            paintDrawer();
          } catch (err) {
            mount(errBox, el('div', { class: 'st-notice st-notice-err' }, err.message));
            submitBtn.disabled = false;
          }
        },
      },
    }, `تأكيد الطلب — ${fmtMoney(total, cur)}`);

    const shareLines = state.cart.map((it) => {
      const eff = effectiveUnitPrice(it.product_id, it.price, it.qty);
      return `• ${it.product_name}${it.variant_label ? ` (${it.variant_label})` : ''} × ${it.qty} = ${fmtMoney(eff * it.qty, cur)}`;
    }).join('\n');
    const shareText = `مرحباً ${state.bundle?.store?.name || ''}، أرغب بطلب هذه السلة:\n${shareLines}\nالإجمالي: ${fmtMoney(total, cur)}`;
    const waCartHref = waHref(state.bundle?.store?.whatsapp_phone, shareText);

    mount(footEl,
      el('div', { class: 'st-summary' },
        el('div', { class: 'st-summary-line' }, el('span', {}, 'المجموع الفرعي'), el('span', {}, fmtMoney(subtotal, cur))),
        discount > 0 ? el('div', { class: 'st-summary-line' }, el('span', {}, 'الخصم'), el('span', {}, `− ${fmtMoney(discount, cur)}`)) : null,
        el('div', { class: 'st-summary-line' }, el('span', {}, 'التوصيل'), el('span', {}, fee > 0 ? fmtMoney(fee, cur) : 'مجاني')),
        el('div', { class: 'st-summary-line st-summary-total' }, el('span', {}, 'الإجمالي'), el('span', {}, fmtMoney(total, cur))),
      ),
      submitBtn,
      el('div', { class: 'st-cart-share-row' },
        waCartHref ? el('a', { class: 'st-btn st-btn-sm st-wa-share-btn', href: waCartHref }, 'إرسال السلة عبر واتساب') : null,
        el('button', {
          class: 'st-btn st-btn-sm',
          type: 'button',
          on: {
            click: async () => {
              await navigator.clipboard?.writeText(shareText).catch(() => {});
              showToast('تم نسخ ملخص السلة');
            },
          },
        }, 'نسخ ملخص السلة'),
      ),
    );
  }

  paintDrawer();
  const backdrop = el('div', { class: 'st-backdrop', on: { click: (e) => { if (e.target === backdrop) close(); } } },
    el('aside', { class: 'st-drawer', role: 'dialog', 'aria-modal': 'true' },
      el('div', { class: 'st-drawer-head' },
        el('h2', {}, 'سلة التسوق وإتمام الطلب'),
        el('button', { class: 'st-btn st-btn-sm', type: 'button', on: { click: close } }, 'إغلاق'),
      ),
      bodyEl,
      footEl,
    ),
  );
  document.body.appendChild(backdrop);
}

function renderStore() {
  const { store, categories = [], brands = [], products = [] } = state.bundle;
  const cur = store.currency_label || 'د.ل';
  const th = store.theme || {};

  const gridEl = el('section', { class: 'st-grid', id: 'catalog' });
  const pillsWrap = el('div', { class: 'st-pills' });
  const subPillsWrap = el('div', { class: 'st-subpills' });

  const catById = new Map(categories.map((c) => [String(c.id), c]));
  const childrenByParent = new Map();
  categories.forEach((c) => {
    const pid = c.parent_id ? String(c.parent_id) : 'root';
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid).push(c);
  });
  function descendantIds(catId) {
    const out = new Set([String(catId)]);
    const stack = [String(catId)];
    while (stack.length) {
      const curId = stack.pop();
      for (const ch of (childrenByParent.get(curId) || [])) {
        const cid = String(ch.id);
        if (!out.has(cid)) { out.add(cid); stack.push(cid); }
      }
    }
    return out;
  }

  const showStock = th.showStock !== false;
  const showWishlist = th.showWishlist !== false;
  const showCategories = th.showCategories !== false;
  const showTrustStrip = th.showTrustStrip !== false;
  const showAnnouncement = th.showAnnouncement !== false;
  const showMobileNav = th.showMobileNav !== false;
  const searchInput = el('input', {
    class: 'st-input',
    type: 'search',
    placeholder: 'ابحث باسم الصنف أو العلامة...',
    on: { input: (e) => { state.q = e.target.value; paintGrid(); } },
  });

  function filteredProducts() {
    let list = products.slice();
    if (state.onlyWishlist) list = list.filter((p) => state.wishlist.includes(String(p.id)));
    if (state.categoryId !== 'all') {
      const allowed = descendantIds(state.categoryId);
      list = list.filter((p) => allowed.has(String(p.category_id)));
    }
    if (state.brandId !== 'all') list = list.filter((p) => String(p.brand_id) === String(state.brandId));
    const normAr = (s) => String(s || '').normalize('NFKC')
      .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
      .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
      .toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g, '')
      .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
      .replace(/\s+/g, ' ').trim();
    const q = normAr(state.q);
    if (q) list = list.filter((p) => normAr(`${p.name} ${p.code || ''} ${p.brand_name || ''} ${p.category_name || ''}`).includes(q));
    if (state.sort === 'price_asc') list.sort((a, b) => Number(a.price) - Number(b.price));
    else if (state.sort === 'price_desc') list.sort((a, b) => Number(b.price) - Number(a.price));
    return list;
  }

  function paintPills() {
    const topCats = categories.filter((c) => !c.parent_id || !catById.has(String(c.parent_id)));
    const allCats = [{ id: 'all', name: `الكل (${products.length})` }, ...topCats];

    let activeTopId = state.categoryId;
    if (activeTopId !== 'all' && catById.has(String(activeTopId))) {
      let curC = catById.get(String(activeTopId));
      while (curC && curC.parent_id && catById.has(String(curC.parent_id))) {
        curC = catById.get(String(curC.parent_id));
      }
      if (curC) activeTopId = curC.id;
    }

    const btns = allCats.map((c) => el('button', {
      type: 'button',
      class: `st-pill${!state.onlyWishlist && String(activeTopId) === String(c.id) ? ' is-active' : ''}`,
      on: { click: () => { state.onlyWishlist = false; state.categoryId = c.id; paintPills(); paintGrid(); } },
    }, c.name));
    if (showWishlist) {
      btns.push(el('button', {
        type: 'button',
        class: `st-pill${state.onlyWishlist ? ' is-active' : ''}`,
        on: { click: () => { state.onlyWishlist = !state.onlyWishlist; paintPills(); paintGrid(); } },
      }, 'المفضلة ♡ ', el('span', { 'data-wish-badge': '1' }, String(state.wishlist.length))));
    }
    mount(pillsWrap, ...btns);

    const subCats = activeTopId !== 'all' ? (childrenByParent.get(String(activeTopId)) || []) : [];
    if (subCats.length > 0 && !state.onlyWishlist) {
      const parentObj = catById.get(String(activeTopId));
      const subBtns = [
        el('button', {
          type: 'button',
          class: `st-pill st-subpill${String(state.categoryId) === String(activeTopId) ? ' is-active' : ''}`,
          on: { click: () => { state.categoryId = activeTopId; paintPills(); paintGrid(); } },
        }, `الكل في ${parentObj ? parentObj.name : ''}`),
        ...subCats.map((sc) => el('button', {
          type: 'button',
          class: `st-pill st-subpill${String(state.categoryId) === String(sc.id) ? ' is-active' : ''}`,
          on: { click: () => { state.categoryId = sc.id; paintPills(); paintGrid(); } },
        }, sc.name)),
      ];
      mount(subPillsWrap, ...subBtns);
      subPillsWrap.hidden = false;
    } else {
      mount(subPillsWrap);
      subPillsWrap.hidden = true;
    }
  }

  function paintGrid() {
    const items = filteredProducts();
    if (!items.length) {
      mount(gridEl, el('div', { class: 'st-empty' }, el('strong', {}, state.onlyWishlist ? 'قائمة المفضلة فارغة حالياً' : 'لا توجد أصناف مطابقة للبحث حالياً')));
      return;
    }
    mount(gridEl, ...items.map((p, idx) => {
      const variants = p.variants || [];
      const totalAvail = variants.reduce((s, v) => s + Math.max(0, Number(v.available_qty || 0)), 0);
      const firstAvail = variants.find((v) => Number(v.available_qty || 0) > 0) || variants[0];
      const hasMulti = variants.length > 1;
      const isLiked = state.wishlist.includes(String(p.id));
      return el('article', { class: 'st-card' },
        el('div', { class: 'st-card-media', on: { click: () => openProductModal(p) } },
          p.image_url ? el('img', { src: p.image_url, alt: p.name, width: '400', height: '500', decoding: 'async', loading: idx < 4 ? 'eager' : 'lazy', ...(idx === 0 ? { fetchpriority: 'high' } : {}) }) : el('span', { class: 'st-card-placeholder' }, (p.name || 'ق').slice(0, 1)),
          el('div', { class: 'st-card-badges' },
            p.badge ? el('span', { class: 'st-badge' }, p.badge) : null,
            showStock && totalAvail <= 0 ? el('span', { class: 'st-badge st-badge-out' }, 'نفد المخزون') : (showStock && totalAvail <= 3 ? el('span', { class: 'st-badge st-badge-low' }, `متبقي ${totalAvail}`) : null),
          ),
          showWishlist ? el('button', {
            type: 'button',
            class: `st-wish-btn${isLiked ? ' is-liked' : ''}`,
            'aria-label': isLiked ? 'إزالة من المفضلة' : 'إضافة للمفضلة',
            on: { click: (e) => { e.stopPropagation(); toggleWishlist(p.id); paintGrid(); } },
          }, isLiked ? '♥' : '♡') : null,
        ),
        el('div', { class: 'st-card-body' },
          el('div', { class: 'st-card-meta' }, [p.category_name, p.brand_name].filter(Boolean).join(' · ') || 'منتج متاح'),
          el('h3', { class: 'st-card-title', on: { click: () => openProductModal(p) } }, p.name),
          el('div', { class: 'st-price-row' },
            el('span', { class: 'st-price' }, fmtMoney(p.price, cur)),
            p.compare_at_price ? el('span', { class: 'st-compare' }, fmtMoney(p.compare_at_price, cur)) : null,
          ),
          (Number(p.rating_count || 0) > 0 || (p.price_tiers || []).length > 0) ? el('div', { class: 'st-card-signals' },
            Number(p.rating_count || 0) > 0 ? el('span', { class: 'st-rating-badge' }, `★ ${Number(p.rating_avg || 0).toFixed(1)} (${p.rating_count})`) : null,
            (p.price_tiers || []).length > 0 ? el('span', { class: 'st-tier-badge' }, `عرض ${p.price_tiers[0].min_qty}+ قطع`) : null,
          ) : null,
          el('div', { class: 'st-card-foot' },
            totalAvail <= 0
              ? el('button', { class: 'st-btn st-btn-sm', type: 'button', on: { click: () => openWaitlistModal(p, firstAvail) } }, 'أخبرني عند التوفر')
              : (hasMulti
                ? el('button', { class: 'st-btn st-btn-primary st-btn-sm', type: 'button', on: { click: () => openProductModal(p) } }, 'اختر المواصفات')
                : el('button', { class: 'st-btn st-btn-primary st-btn-sm', type: 'button', on: { click: () => addToCart(p, firstAvail, 1) } }, 'أضف للسلة')),
          ),
        ),
      );
    }));
  }

  paintPills();
  paintGrid();

  const freeAt = Number(store.free_shipping_threshold || 0);
  const wa = waHref(store.whatsapp_phone, `مرحباً ${store.name}، لدي استفسار حول المنتجات`);
  const annText = th.announcement || (freeAt > 0 ? `توصيل مجاني للطلبات فوق ${fmtMoney(freeAt, cur)} — الدفع عند الاستلام في جميع مدن ليبيا` : '');

  mount(root,
    showAnnouncement && annText ? el('div', { class: 'st-announce' }, annText) : null,
    el('header', { class: 'st-header' },
      el('div', { class: 'st-container st-header-inner' },
        el('div', { class: 'st-brand' },
          el('span', { class: 'st-brand-name' }, store.name),
          store.tagline ? el('span', { class: 'st-brand-tag' }, store.tagline) : null,
        ),
        el('div', { class: 'st-header-actions' },
          el('button', { class: 'st-btn st-btn-sm', type: 'button', on: { click: () => openTrackModal() } }, 'تتبع طلبك'),
          el('button', { class: 'st-btn st-btn-primary st-btn-sm', type: 'button', on: { click: openCartDrawer } },
            'السلة',
            el('span', { class: 'st-cart-count', 'data-cart-badge': '1' }, '0'),
          ),
        ),
      ),
    ),
    el('main', { class: 'st-container' },
      el('section', { class: 'st-hero' },
        el('div', { class: 'st-hero-card' },
          el('span', { class: 'st-hero-eyebrow' }, th.heroEyebrow || (store.order_mode === 'auto_reserve' ? 'حجز فوري مباشر من المخزون' : 'توصيل لكل مدن ليبيا · دفع عند الاستلام')),
          el('h1', {}, th.heroTitle || store.name),
          el('p', { class: 'st-hero-sub' }, th.heroSubtitle || store.tagline || 'أسعار ومخزون محدث لحظياً مباشرة من منظومة قيد.'),
          el('div', { class: 'st-hero-cta' },
            el('a', { class: 'st-btn st-btn-primary', href: '#catalog' }, th.ctaLabel || 'تصفح التشكيلة الآن'),
            wa ? el('a', { class: 'st-btn', href: wa }, th.ctaSecondary || 'تواصل عبر واتساب') : null,
          ),
          showTrustStrip ? el('div', { class: 'st-trust-strip' },
            el('span', {}, th.trust1 || '✓ دفع آمن عند الاستلام'),
            el('span', {}, th.trust2 || '✓ مخزون وأسعار محدثة لحظياً'),
            el('span', {}, '✓ تتبع مباشر لحالة الطلب'),
          ) : null,
        ),
      ),
      el('section', { class: 'st-toolbar' },
        th.secProducts ? el('h2', { class: 'st-sec-heading' }, th.secProducts) : null,
        el('div', { class: 'st-toolbar-row' },
          el('div', { class: 'st-search-wrap' }, searchInput),
          brands.length ? el('div', { class: 'st-brand-wrap' }, el('select', {
            class: 'st-select',
            id: 'stBrandFilter',
            'aria-label': 'تصفية حسب الماركة',
            on: { change: (e) => { state.brandId = e.target.value; paintGrid(); } },
          },
            el('option', { value: 'all' }, 'كل الماركات'),
            ...brands.map((b) => el('option', { value: String(b.id) }, b.name)),
          )) : null,
          el('div', { class: 'st-sort-wrap' }, el('select', {
            class: 'st-select',
            'aria-label': 'ترتيب المنتجات',
            on: { change: (e) => { state.sort = e.target.value; paintGrid(); } },
          },
            el('option', { value: 'featured' }, 'المميزة أولاً'),
            el('option', { value: 'price_asc' }, 'السعر: من الأقل للأعلى'),
            el('option', { value: 'price_desc' }, 'السعر: من الأعلى للأقل'),
          )),
        ),
        showCategories ? pillsWrap : null,
        showCategories ? subPillsWrap : null,
      ),
      gridEl,
    ),
    el('footer', { class: 'st-footer' },
      el('div', { class: 'st-container st-footer-inner' },
        el('span', {}, th.footerText || `© ${new Date().getFullYear()} ${store.name} — يعمل بمنظومة قيد`),
        wa ? el('a', { class: 'st-btn st-btn-sm', href: wa }, 'خدمة الزبائن واتساب') : null,
      ),
    ),
    showMobileNav ? el('nav', {
      class: `st-mobile-dock ${th.mobileNavStyle === 'full_bar' ? 'is-full-bar' : 'is-floating-pill'}`,
      'aria-label': 'التنقل السريع',
    },
      el('button', { type: 'button', class: 'st-dock-btn', on: { click: () => { state.onlyWishlist = false; paintPills(); paintGrid(); window.scrollTo({ top: 0, behavior: 'smooth' }); } } }, 'الرئيسية'),
      el('button', { type: 'button', class: 'st-dock-btn', on: { click: () => { searchInput.scrollIntoView({ behavior: 'smooth', block: 'center' }); searchInput.focus(); } } }, 'بحث'),
      showWishlist ? el('button', { type: 'button', class: 'st-dock-btn', on: { click: () => { state.onlyWishlist = !state.onlyWishlist; paintPills(); paintGrid(); gridEl.scrollIntoView({ behavior: 'smooth' }); } } }, 'المفضلة ', el('span', { class: 'st-dock-badge', 'data-wish-badge': '1' }, String(state.wishlist.length))) : null,
      el('button', { type: 'button', class: 'st-dock-btn', on: { click: () => openTrackModal() } }, 'تتبع'),
      el('button', { type: 'button', class: 'st-dock-btn is-primary', on: { click: openCartDrawer } }, 'السلة ', el('span', { class: 'st-dock-badge', 'data-cart-badge': '1' }, '0')),
    ) : null,
  );
  updateCartBadges();
  updateWishBadges();
}

function renderSkeleton() {
  root.setAttribute('aria-busy', 'true');
  mount(root,
    el('header', { class: 'st-header' },
      el('div', { class: 'st-container st-header-inner' },
        el('div', { class: 'st-skel st-skel-brand' }),
        el('div', { class: 'st-header-actions' },
          el('div', { class: 'st-skel st-skel-btn' }),
          el('div', { class: 'st-skel st-skel-btn' }),
        ),
      ),
    ),
    el('main', { class: 'st-container' },
      el('section', { class: 'st-hero' },
        el('div', { class: 'st-hero-card st-skel-hero' },
          el('div', { class: 'st-skel st-skel-pill' }),
          el('div', { class: 'st-skel st-skel-title' }),
          el('div', { class: 'st-skel st-skel-sub' }),
        ),
      ),
      el('section', { class: 'st-grid st-skel-grid', 'aria-label': 'جارٍ تحميل المنتجات' },
        ...Array.from({ length: 6 }, () => el('article', { class: 'st-card st-skel-card' },
          el('div', { class: 'st-skel st-skel-media' }),
          el('div', { class: 'st-card-body' },
            el('div', { class: 'st-skel st-skel-line' }),
            el('div', { class: 'st-skel st-skel-line st-skel-short' }),
          ),
        )),
      ),
    ),
  );
}

async function boot() {
  if (!state.slug) {
    root.removeAttribute('aria-busy');
    mount(root, el('main', { class: 'st-container st-hero' },
      el('div', { class: 'st-empty' },
        el('h1', {}, 'رابط المتجر غير مكتمل'),
        el('p', {}, 'يرجى الدخول عبر رابط المتجر المخصص بصيغة /s/اسم-المتجر.'),
      ),
    ));
    return;
  }
  loadCart();
  renderSkeleton();
  try {
    state.bundle = await apiJson('bundle');
    applyTheme(state.bundle.store);
    root.removeAttribute('aria-busy');
    renderStore();
    initMotion();
  } catch (err) {
    root.removeAttribute('aria-busy');
    mount(root, el('main', { class: 'st-container st-hero' },
      el('div', { class: 'st-empty' },
        el('h1', {}, 'المتجر غير متاح حالياً'),
        el('p', {}, err.message || 'تأكد من صحة الرابط أو تواصل مع إدارة المتجر.'),
        el('button', { type: 'button', class: 'st-btn st-btn-primary st-btn-sm', on: { click: () => boot() } }, 'إعادة المحاولة'),
      ),
    ));
  }
}

boot();
