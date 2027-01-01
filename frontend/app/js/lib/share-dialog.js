// نافذة إنشاء وإدارة روابط المشاركة العامة وإرسالها عبر واتساب (الدفعة 17)
import { command, get, list } from '../api.js';
import { getState } from '../state.js';
import { h, mount } from '../dom.js';
import { openDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { buildWhatsappHref, fmtMoney } from '../share-public.js';

const EXPIRY_OPTIONS = [
  { days: 7, label: '7 أيام' },
  { days: 14, label: '14 يوماً' },
  { days: 30, label: '30 يوماً (افتراضي)' },
  { days: 90, label: '90 يوماً' },
  { days: 365, label: 'سنة كاملة' },
];

function activeCurrency(explicit) {
  if (explicit) return explicit;
  const st = getState();
  const curCo = (st.me?.companies || []).find((c) => c.company_id === st.companyId);
  return curCo?.base_currency || 'LYD';
}

export function buildShareWhatsappMessage({ docLabel, customerName, total, currency = 'LYD', shareUrl }) {
  const greeting = customerName ? `مرحباً ${customerName}،` : 'مرحباً،';
  const totalPart = Number.isFinite(Number(total)) && Number(total) > 0 ? ` بقيمة ${fmtMoney(total, currency || 'LYD')}` : '';
  return `${greeting} نشارككم ${docLabel}${totalPart} عبر الرابط التالي (قابل للعرض والطباعة PDF):\n${shareUrl}`;
}

/**
 * فتح نافذة مشاركة مستند (فاتورة مبيعات / عرض سعر / كشف حساب عميل)
 * تنشئ رابطاً محمياً برمز عبر share.create_link، وتتيح نسخه أو إرساله بواتساب أو إلغاء الروابط السابقة.
 */
export function openShareDialog({
  docType,
  docId,
  docLabel = 'المستند',
  customerName = '',
  customerPhone = '',
  partyId = null,
  currency = '',
  total = null,
}) {
  const co = getState().companyId;
  if (!co || !docId) {
    toast('لا يمكن إنشاء رابط مشاركة لهذا المستند حالياً.', { kind: 'error' });
    return;
  }

  const resolvedCurrency = activeCurrency(currency);

  return openDialog((panel, close) => {
    const st = {
      days: 30,
      dateFrom: '',
      dateTo: '',
      phone: customerPhone || '',
      phoneEdited: false,
      creating: false,
      created: null,
      links: [],
      loadingLinks: true,
    };

    async function resolvePartyPhone() {
      if (st.phone || !partyId) return;
      try {
        const res = await list(`/api/v2/companies/${co}/sales-customers/${partyId}`);
        const ph = res?.customer?.phone;
        if (ph && !st.phoneEdited && !st.phone) {
          st.phone = ph;
          paint();
        }
      } catch {
        /* ignore optional lookup error */
      }
    }

    async function loadLinks() {
      st.loadingLinks = true;
      paint();
      try {
        const qs = new URLSearchParams({ doc_type: docType, doc_id: docId });
        const r = await get(`/api/v2/companies/${co}/share-links?${qs.toString()}`);
        st.links = r?.body?.items || [];
      } catch {
        st.links = [];
      }
      st.loadingLinks = false;
      paint();
    }

    async function createLink() {
      if (st.creating) return;
      st.creating = true;
      paint();
      try {
        const payload = {
          doc_type: docType,
          doc_id: docId,
          expires_days: Number(st.days) || 30,
        };
        if (docType === 'customer_statement') {
          if (st.dateFrom) payload.date_from = st.dateFrom;
          if (st.dateTo) payload.date_to = st.dateTo;
        }
        const r = await command(`/api/v2/companies/${co}/commands/share.create_link`, payload, {
          intent: `share:${docType}:${docId}`,
        });
        if (!r.ok) {
          toast(r.error?.message || 'تعذّر إنشاء رابط المشاركة.', { kind: 'error' });
        } else {
          const res = r.result?.result || r.result || {};
          const fullUrl = `${window.location.origin}${res.sharePath || `/share.html?t=${res.token}`}`;
          st.created = { ...res, fullUrl };
          toast('تم إنشاء رابط المشاركة بنجاح.', { kind: 'success' });
          loadLinks();
        }
      } catch (e) {
        toast(e?.message || 'تعذّر إنشاء رابط المشاركة.', { kind: 'error' });
      }
      st.creating = false;
      paint();
    }

    async function revokeLink(tokenId) {
      try {
        const r = await command(`/api/v2/companies/${co}/commands/share.revoke_link`, { token_id: tokenId }, {
          intent: `share:revoke:${tokenId}`,
        });
        if (!r.ok) {
          toast(r.error?.message || 'تعذّر إلغاء الرابط.', { kind: 'error' });
          return;
        }
        toast('تم إلغاء رابط المشاركة.', { kind: 'success' });
        if (st.created?.id === tokenId) st.created = null;
        loadLinks();
      } catch (e) {
        toast(e?.message || 'تعذّر إلغاء الرابط.', { kind: 'error' });
      }
    }

    async function copyUrl(url) {
      try {
        await navigator.clipboard.writeText(url);
        toast('تم نسخ الرابط.', { kind: 'success' });
      } catch {
        toast('تعذّر النسخ التلقائي؛ انسخ الرابط من الحقل أعلاه.', { kind: 'error' });
      }
    }

    function currentWaHref() {
      if (!st.created) return null;
      return buildWhatsappHref(st.phone, buildShareWhatsappMessage({
        docLabel,
        customerName,
        total,
        currency: resolvedCurrency,
        shareUrl: st.created.fullUrl,
      }));
    }

    function paint() {
      const daysSel = h('select.qd-input', {
        'aria-label': 'مدة صلاحية الرابط',
        on: { change: (ev) => { st.days = Number(ev.target.value) || 30; } },
      }, ...EXPIRY_OPTIONS.map((o) => h('option', { value: String(o.days), selected: st.days === o.days }, o.label)));

      let waBtn = null;
      const waUrl = currentWaHref();
      const phoneInput = h('input.qd-input', {
        type: 'tel',
        dir: 'ltr',
        placeholder: '09XXXXXXXX',
        'aria-label': 'هاتف العميل لواتساب',
        value: st.phone,
        on: {
          input: (ev) => {
            st.phoneEdited = true;
            st.phone = ev.target.value;
            if (waBtn && st.created) {
              const nextHref = currentWaHref();
              if (nextHref) waBtn.setAttribute('href', nextHref);
            }
          },
        },
      });

      mount(panel, [
        h('h2', {}, `مشاركة ${docLabel}`),
        h('p.qd-muted', {}, 'ينشئ رابطاً عاماً محمياً برمز خاص للعرض والطباعة PDF دون إظهار أي بيانات تكلفة أو هامش.'),
        h('div.qd-field', {},
          h('label', {}, 'صلاحية الرابط'),
          daysSel,
        ),
        h('div.qd-field', {},
          h('label', {}, 'هاتف العميل لواتساب (اختياري)'),
          phoneInput,
        ),
        docType === 'customer_statement' ? h('div.qd-grid', {},
          h('div.qd-field', {},
            h('label', {}, 'من تاريخ (اختياري)'),
            h('input.qd-input', { type: 'date', value: st.dateFrom, on: { change: (ev) => { st.dateFrom = ev.target.value; } } }),
          ),
          h('div.qd-field', {},
            h('label', {}, 'إلى تاريخ (اختياري)'),
            h('input.qd-input', { type: 'date', value: st.dateTo, on: { change: (ev) => { st.dateTo = ev.target.value; } } }),
          ),
        ) : null,
        h('div.qd-modal-actions', {},
          h('button.qd-btn-primary', { type: 'button', disabled: st.creating, on: { click: createLink } },
            st.creating ? 'جارٍ الإنشاء…' : (st.created ? 'إنشاء رابط جديد' : 'إنشاء رابط مشاركة')),
        ),
        st.created ? h('div.qd-card', {},
          h('div.qd-field', {},
            h('label', {}, 'رابط المشاركة الجاهز (يظهر كاملاً مرة واحدة فقط)'),
            h('input.qd-input', { type: 'text', readonly: true, dir: 'ltr', value: st.created.fullUrl }),
          ),
          h('div.qd-modal-actions', {},
            h('button.qd-btn-secondary', { type: 'button', on: { click: () => copyUrl(st.created.fullUrl) } }, 'نسخ الرابط'),
            h('a.qd-btn-primary', { href: waUrl, rel: 'noopener', ref: (el) => { waBtn = el; } }, 'إرسال عبر واتساب'),
            h('a.qd-btn-ghost', { href: st.created.sharePath || `/share.html?t=${st.created.token}`, target: '_blank', rel: 'noopener noreferrer' }, 'معاينة'),
          ),
        ) : null,
        h('h3', {}, 'الروابط السابقة لهذا المستند'),
        st.loadingLinks
          ? h('p.qd-muted', {}, 'جارٍ تحميل الروابط…')
          : st.links.length === 0
            ? h('p.qd-muted', {}, 'لا توجد روابط مشاركة سابقة.')
            : h('div.qd-table-wrap', {},
              h('table.qd-table', {},
                h('thead', {}, h('tr', {},
                  h('th', {}, 'بادئة الرمز'),
                  h('th', {}, 'ينتهي في'),
                  h('th', {}, 'المشاهدات'),
                  h('th', {}, 'الحالة'),
                  h('th', {}, 'إجراء'),
                )),
                h('tbody', {}, ...st.links.map((lk) => {
                  const expired = lk.expires_at && new Date(lk.expires_at).getTime() <= Date.now();
                  const statusTxt = lk.revoked_at ? 'ملغى' : expired ? 'منتهٍ' : 'فعّال';
                  return h('tr', {},
                    h('td', { dir: 'ltr' }, `${lk.token_prefix}…`),
                    h('td', { dir: 'ltr' }, lk.expires_at ? String(lk.expires_at).slice(0, 10) : '—'),
                    h('td', {}, String(lk.views_count || 0)),
                    h('td', {}, statusTxt),
                    h('td', {}, !lk.revoked_at && !expired
                      ? h('button.qd-btn-ghost', { type: 'button', on: { click: () => revokeLink(lk.id) } }, 'إلغاء')
                      : '—'),
                  );
                })),
              ),
            ),
        h('div.qd-modal-actions', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => close() } }, 'إغلاق'),
        ),
      ]);
    }

    loadLinks();
    resolvePartyPhone();
  });
}
