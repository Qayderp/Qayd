// الصفحات التجميعية الحقيقية للأقسام الأربعة: الشركة، المستخدمون والأدوار، السياسات، وتقارير المبيعات.
// تعتمد على نقاط القراءة المعتمدة في الخادم دون إرسال أي طلب خارج صلاحيات المستخدم.
import { command, list, post } from '../api.js';
import { h, mount, skeleton } from '../dom.js';
import { icon } from '../icons.js';
import { registerPage } from '../router.js';
import { getState, hasAny } from '../state.js';
import { openDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';

const OP_LABELS = {
  'journal.post': 'ترحيل قيد يدوي',
  'journal.reverse': 'عكس قيد يومية',
  'receivables.write_off': 'شطب ذمة مدينة',
  'periods.reopen': 'إعادة فتح فترة محاسبية',
  'payroll.approve': 'اعتماد مسير رواتب',
  'expenses.create': 'اعتماد مصروف',
  'payments.disburse': 'سند صرف',
  'treasury.exchange': 'صرف عملة بين خزينتين',
};

function fmtNum(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n)) return '0.000';
  return n.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

function quickCard(ic, title, desc, href, btnText) {
  return h('div.qd-card', {},
    icon(ic),
    h('h3', {}, title),
    h('p.qd-muted', {}, desc),
    href ? h('a.qd-btn', { href }, btnText || 'فتح') : '',
  );
}

function simpleTable(headers, rows, emptyText) {
  if (!rows.length) return h('p.qd-muted', {}, emptyText);
  return h('div.qd-table-wrap', {},
    h('table.qd-table', {},
      h('thead', {}, h('tr', {}, ...headers.map((t) => h('th', {}, t)))),
      h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((c) => h('td', {}, String(c ?? '—')))))),
    ),
  );
}

registerPage('admin-company', async (container) => {
  const { me, companyId, branches } = getState();
  const company = me?.companies?.find((c) => c.company_id === companyId);
  const whCountEl = h('strong', {}, '—');

  mount(container, h('div.qd-home', {},
    h('h1', {}, 'الشركة'),
    h('p.qd-muted', {}, company ? `${company.name} · العملة الأساسية والهيكل التشغيلي` : 'ملخص بيانات الشركة والهيكل الإداري'),
    h('div.qd-cards', {},
      h('div.qd-card', {}, icon('building-2'), h('h3', {}, 'الفروع النشطة'), h('p.qd-muted', {}, h('strong', {}, String(branches.length)), ' فرع'), h('a.qd-btn', { href: '#/admin/branches' }, 'إدارة الفروع')),
      h('div.qd-card', {}, icon('building-2'), h('h3', {}, 'المخازن'), h('p.qd-muted', {}, whCountEl, ' مخزن'), h('a.qd-btn', { href: '#/admin/warehouses' }, 'إدارة المخازن')),
      quickCard('file-plus', 'إعدادات الترقيم', 'بادئات وتسلسل المستندات والفواتير', '#/admin/numbering', 'فتح الترقيم'),
      quickCard('check-circle-2', 'إعدادات الفواتير', 'سياسات الترقيم والخصم وفواتير الشراء', '#/admin/invoice-settings', 'فتح الإعدادات'),
      ...(hasAny(['company.export']) ? [h('div.qd-card', {},
        icon('file-plus'),
        h('h3', {}, 'النسخة الاحتياطية للشركة'),
        h('p.qd-muted', {}, 'تنزيل نسخة احتياطية كاملة لبيانات شركتك بصيغة JSON مباشرة على جهازك (معزولة تماماً عن الشركات الأخرى).'),
        h('button.qd-btn.qd-btn-primary', {
          type: 'button',
          on: {
            click: async (ev) => {
              const btn = ev.currentTarget;
              const prev = btn.textContent;
              btn.disabled = true;
              btn.textContent = 'جارٍ تجهيز النسخة...';
              try {
                const res = await fetch(`/api/v2/companies/${companyId}/backup`, {
                  credentials: 'same-origin',
                  headers: { 'X-Qayd-Request': '1' },
                });
                if (!res.ok) throw new Error('BACKUP_FAILED');
                const data = await res.json();
                const payload = data?.items?.[0] ?? data?.item ?? data;
                const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                const dateStr = new Date().toISOString().slice(0, 10);
                const safeName = String(company?.name || 'company').replace(/[^\w\u0600-\u06FF-]+/g, '_').slice(0, 40);
                a.href = url;
                a.download = `qayd-backup-${safeName}-${dateStr}.json`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 5000);
                btn.textContent = 'تم تنزيل النسخة الاحتياطية';
                setTimeout(() => { btn.textContent = prev; btn.disabled = false; }, 2500);
              } catch {
                btn.textContent = 'تعذّر تنزيل النسخة';
                setTimeout(() => { btn.textContent = prev; btn.disabled = false; }, 2500);
              }
            },
          },
        }, 'تنزيل نسخة احتياطية (JSON)'),
      )] : []),
    ),
  ));

  if (companyId && hasAny(['inventory.view'])) {
    try {
      const res = await list(`/api/v2/companies/${companyId}/warehouses`);
      whCountEl.textContent = String((res?.items || []).length);
    } catch {
      whCountEl.textContent = '—';
    }
  }
});

registerPage('admin-users', async (container) => {
  const { companyId, me } = getState();
  const base = `/api/v2/companies/${companyId}`;
  const canInvite = Boolean(companyId && hasAny(['members.invite']));
  const canSuspend = Boolean(companyId && hasAny(['members.suspend']));
  const canMembers = canInvite || canSuspend;
  const canRoles = Boolean(companyId && hasAny(['roles.manage']));

  const membersWrap = h('div', {}, skeleton(3));
  const invitesWrap = h('div', {}, skeleton(2));
  const rolesWrap = h('div', {}, skeleton(3));
  let cachedRoles = [];

  function showInviteLinkDialog(email, path) {
    const fullUrl = `${window.location.origin}${path}`;
    openDialog((panel, close) => {
      const inp = h('input', { type: 'text', value: fullUrl, readonly: true, dir: 'ltr', 'aria-label': 'رابط الدعوة' });
      const copyBtn = h('button.qd-btn-primary', {
        type: 'button',
        on: {
          click: async () => {
            try {
              await navigator.clipboard.writeText(fullUrl);
              toast('نُسخ رابط الدعوة.', { kind: 'success' });
            } catch {
              inp.select();
              toast('حدّد الرابط وانسخه يدوياً.', { kind: 'info' });
            }
          },
        },
      }, 'نسخ الرابط');
      mount(panel, [
        h('h2', {}, 'رابط دعوة المستخدم جاهز'),
        h('p.qd-muted', {}, `أرسل هذا الرابط لـ ${email} لإنشاء حسابه والانضمام للشركة مباشرة (صالح 72 ساعة، لمرة واحدة):`),
        inp,
        h('div.qd-modal-actions', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => close() } }, 'إغلاق'),
          copyBtn),
      ]);
      requestAnimationFrame(() => inp.select());
    });
  }

  async function issueAndShowLink(invitationId, email) {
    try {
      const res = await post(`${base}/invitations/${invitationId}/link`, {});
      const data = res?.body || res;
      if (data?.path) {
        showInviteLinkDialog(email || data.email || '', data.path);
      } else {
        toast('تعذّر تجهيز رابط الدعوة.', { kind: 'error' });
      }
    } catch (err) {
      toast(err?.message || 'تعذّر تجهيز رابط الدعوة.', { kind: 'error' });
    }
  }

  async function openInviteDialog() {
    const [rolesRes, brRes, whRes] = await Promise.all([
      cachedRoles.length ? Promise.resolve({ items: cachedRoles }) : list(`${base}/roles`).catch(() => ({ items: [] })),
      hasAny(['branches.view']) ? list(`${base}/branches`).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
      hasAny(['inventory.view']) ? list(`${base}/warehouses`).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
    ]);
    const roles = (rolesRes?.items || []).filter((r) => !r.status || r.status === 'active');
    const branches = brRes?.items || [];
    const warehouses = whRes?.items || [];

    openDialog((panel, close) => {
      const emailEl = h('input', { type: 'email', dir: 'ltr', autocomplete: 'off', placeholder: 'user@company.ly', required: true });
      const roleEl = h('select', { required: true },
        ...(roles.length
          ? roles.map((r) => h('option', { value: r.id }, r.name || r.code))
          : [h('option', { value: '' }, 'لا توجد أدوار متاحة')]));
      const brEl = h('select', {},
        h('option', { value: '' }, 'كل الفروع'),
        ...branches.map((b) => h('option', { value: b.id }, b.name)));
      const whEl = h('select', {},
        h('option', { value: '' }, 'كل المخازن'),
        ...warehouses.map((w) => h('option', { value: w.id }, w.name)));
      const submitBtn = h('button.qd-btn-primary', { type: 'submit', disabled: !roles.length }, 'إرسال الدعوة وإنشاء الرابط');

      mount(panel, h('form', {
        novalidate: true,
        on: {
          submit: async (e) => {
            e.preventDefault();
            const email = emailEl.value.trim().toLowerCase();
            if (!email || !email.includes('@')) { toast('أدخل بريداً إلكترونياً صحيحاً.', { kind: 'error' }); return; }
            if (!roleEl.value) { toast('اختر دوراً للمستخدم.', { kind: 'error' }); return; }
            submitBtn.disabled = true;
            const grant = { role: roleEl.value };
            if (brEl.value) grant.branch = brEl.value;
            if (whEl.value) grant.warehouse = whEl.value;
            const r = await command(`${base}/commands/members.invite`, { email, grants: [grant] }, { intent: `invite:${email}:${roleEl.value}:${Date.now()}` });
            if (!r.ok) {
              submitBtn.disabled = false;
              const code = r.error?.code;
              toast(code === 'CONFLICT' || r.error?.status === 409 ? 'هذا البريد عضو في الشركة بالفعل.' : (r.error?.message || 'تعذّر إرسال الدعوة.'), { kind: 'error' });
              return;
            }
            const invId = r.data?.result?.id || r.data?.id;
            toast('أُنشئت الدعوة بنجاح.', { kind: 'success' });
            close(true);
            await loadAllData();
            if (invId) await issueAndShowLink(invId, email);
          },
        },
      },
      h('h2', {}, 'إضافة مستخدم جديد'),
      h('p.qd-muted', {}, 'أدخل بريد المستخدم واختر دوره، وسيُولَّد رابط دعوة مباشر يمكنك نسخه وإرساله له فوراً.'),
      h('label', {}, 'البريد الإلكتروني', emailEl),
      h('label', {}, 'الدور الوظيفي', roleEl),
      branches.length ? h('label', {}, 'نطاق الفرع (اختياري)', brEl) : null,
      warehouses.length ? h('label', {}, 'نطاق المستودع (اختياري)', whEl) : null,
      h('div.qd-modal-actions', {},
        h('button.qd-btn-secondary', { type: 'button', on: { click: () => close(false) } }, 'إلغاء'),
        submitBtn)));
      requestAnimationFrame(() => emailEl.focus());
    });
  }

  async function toggleMemberStatus(m) {
    const nextStatus = m.status === 'active' ? 'suspended' : 'active';
    const label = nextStatus === 'suspended' ? 'إيقاف' : 'تفعيل';
    openDialog((panel, close) => {
      const reasonEl = h('input', { type: 'text', maxlength: 200, placeholder: 'سبب الإجراء (3 أحرف على الأقل)' });
      const okBtn = h('button.qd-btn-primary', { type: 'submit' }, `تأكيد ${label}`);
      mount(panel, h('form', {
        novalidate: true,
        on: {
          submit: async (e) => {
            e.preventDefault();
            const reason = reasonEl.value.trim();
            if (reason.length < 3) { toast('اكتب سبباً من 3 أحرف على الأقل.', { kind: 'error' }); return; }
            okBtn.disabled = true;
            const r = await command(
              `${base}/commands/members.set_status`,
              { membership: m.id, status: nextStatus, reason },
              { expectedVersion: m.version || 1, intent: `mstatus:${m.id}:${nextStatus}:${Date.now()}` },
            );
            if (r.ok) {
              toast(`تم ${label} العضو.`, { kind: 'success' });
              close(true);
              loadAllData();
            } else {
              okBtn.disabled = false;
              toast(r.error?.message || 'تعذّر تنفيذ الإجراء.', { kind: 'error' });
            }
          },
        },
      },
      h('h2', {}, `${label} العضو «${m.display_name || m.email}»`),
      h('label', {}, 'السبب', reasonEl),
      h('div.qd-modal-actions', {},
        h('button.qd-btn-secondary', { type: 'button', on: { click: () => close(false) } }, 'إلغاء'),
        okBtn)));
      requestAnimationFrame(() => reasonEl.focus());
    });
  }

  async function revokeInvitation(inv) {
    const r = await command(`${base}/commands/members.revoke_invitation`, { invitation: inv.id }, { intent: `revoke:${inv.id}` });
    if (r.ok) {
      toast('أُلغيت الدعوة.', { kind: 'success' });
      loadAllData();
    } else {
      toast(r.error?.message || 'تعذّر إلغاء الدعوة.', { kind: 'error' });
    }
  }

  mount(container, h('div.qd-home', {},
    h('div.qd-inv-head', {},
      h('div', {},
        h('h1', {}, 'المستخدمون والأدوار'),
        h('p.qd-muted', {}, 'إضافة ودعوة أعضاء الشركة، إدارة الدعوات المعلّقة، والوصول السريع للصلاحيات والرمز السري.')),
      canInvite ? h('button.qd-btn-primary', { type: 'button', on: { click: openInviteDialog } }, '+ إضافة مستخدم جديد') : null),
    h('div.qd-cards', {},
      quickCard('users-round', 'إدارة الصلاحيات', 'إنشاء الأدوار وتعيين صلاحيات الفروع والمخازن', '#/admin/permissions', 'فتح الصلاحيات'),
      quickCard('check-circle-2', 'الرمز السري للكاشير', 'تعيين أو إعادة ضبط رمز الدخول السريع لنقطة البيع', '#/admin/pins', 'فتح الرمز السري'),
    ),
    h('h2', {}, 'الأعضاء الحاليون'),
    membersWrap,
    canMembers ? h('h2', {}, 'الدعوات المعلّقة') : null,
    canMembers ? invitesWrap : null,
    h('h2', {}, 'الأدوار المعرّفة'),
    rolesWrap,
  ));

  async function loadAllData() {
    const [membersRes, invitesRes, rolesRes] = await Promise.all([
      canMembers ? list(`${base}/members`).catch(() => null) : Promise.resolve({ skipped: true }),
      canMembers ? list(`${base}/invitations`).catch(() => null) : Promise.resolve({ skipped: true }),
      canRoles ? list(`${base}/roles`).catch(() => null) : Promise.resolve({ skipped: true }),
    ]);

    if (!canMembers) {
      mount(membersWrap, h('p.qd-muted', {}, 'استخدم شاشة الصلاحيات لعرض الأدوار المتاحة لك.'));
    } else if (!membersRes) {
      mount(membersWrap, h('p.qd-muted', {}, 'تعذّر تحميل قائمة الأعضاء حالياً.'));
    } else {
      const items = membersRes.items || [];
      if (!items.length) {
        mount(membersWrap, h('p.qd-muted', {}, 'لا يوجد أعضاء مسجلون بعد.'));
      } else {
        mount(membersWrap, h('div.qd-table-wrap', {},
          h('table.qd-table', {},
            h('thead', {}, h('tr', {}, ...['الاسم', 'البريد الإلكتروني', 'الحالة', canSuspend ? 'إجراء' : ''].map((t) => h('th', {}, t)))),
            h('tbody', {}, ...items.map((m) => {
              const isSelf = me?.id && m.user_id === me.id;
              const statusTxt = m.status === 'active' ? 'نشط' : (m.status === 'suspended' ? 'موقوف' : (m.status || '—'));
              return h('tr', {},
                h('td', {}, m.display_name || m.name || '—'),
                h('td', { dir: 'ltr' }, m.email || '—'),
                h('td', {}, statusTxt),
                h('td', {}, canSuspend && !isSelf && (m.status === 'active' || m.status === 'suspended')
                  ? h('button.qd-link-btn', { type: 'button', on: { click: () => toggleMemberStatus(m) } }, m.status === 'active' ? 'إيقاف' : 'تفعيل')
                  : null));
            })))));
      }
    }

    if (canMembers) {
      if (!invitesRes) {
        mount(invitesWrap, h('p.qd-muted', {}, 'تعذّر تحميل الدعوات المعلّقة حالياً.'));
      } else {
        const invs = invitesRes.items || [];
        if (!invs.length) {
          mount(invitesWrap, h('p.qd-muted', {}, 'لا توجد دعوات معلّقة حالياً.'));
        } else {
          mount(invitesWrap, h('div.qd-table-wrap', {},
            h('table.qd-table', {},
              h('thead', {}, h('tr', {}, ...['البريد الإلكتروني', 'الأدوار', 'تنتهي في', 'إجراء'].map((t) => h('th', {}, t)))),
              h('tbody', {}, ...invs.map((inv) => {
                const roleNames = Array.isArray(inv.roles) && inv.roles.length
                  ? inv.roles.map((r) => r.role_name).filter(Boolean).join('، ')
                  : '—';
                const exp = inv.expires_at ? String(inv.expires_at).slice(0, 10) : '—';
                return h('tr', {},
                  h('td', { dir: 'ltr' }, inv.email || '—'),
                  h('td', {}, roleNames),
                  h('td', { dir: 'ltr' }, exp),
                  h('td', {}, h('div.qd-inline-actions', {},
                    canInvite ? h('button.qd-link-btn', { type: 'button', on: { click: () => issueAndShowLink(inv.id, inv.email) } }, 'نسخ الرابط') : null,
                    canInvite ? h('button.qd-link-btn.qd-text-danger', { type: 'button', on: { click: () => revokeInvitation(inv) } }, 'إلغاء') : null)));
              })))));
        }
      }
    }

    if (!canRoles) {
      mount(rolesWrap, h('p.qd-muted', {}, 'لا تملك صلاحية عرض الأدوار.'));
    } else if (!rolesRes) {
      mount(rolesWrap, h('p.qd-muted', {}, 'تعذّر تحميل الأدوار حالياً.'));
    } else {
      const items = rolesRes.items || [];
      cachedRoles = items;
      mount(rolesWrap, simpleTable(
        ['اسم الدور', 'النوع'],
        items.map((r) => [r.name || r.code || '—', r.is_system ? 'افتراضي' : 'مخصص']),
        'لا توجد أدوار معرّفة.',
      ));
    }
  }

  await loadAllData();
});

registerPage('admin-policies', async (container) => {
  const { companyId } = getState();
  const policiesWrap = h('div', {}, skeleton(3));

  mount(container, h('div.qd-home', {},
    h('h1', {}, 'السياسات'),
    h('p.qd-muted', {}, 'ملخص سياسات الموافقات المالية والوصول السريع لسياسات نقطة البيع والفواتير.'),
    h('div.qd-cards', {},
      quickCard('check-circle-2', 'الموافقات المالية', 'إدارة حدود الاعتماد وخطوات الموافقة والطلبات المعلّقة', '#/accounting/approvals', 'فتح الموافقات'),
      quickCard('shopping-bag', 'سياسات إجراءات نقطة البيع', 'سقف الخصم والمرتجعات وفتح الدرج بموافقة المشرف', '#/admin/pos-policies', 'فتح سياسات البيع'),
      quickCard('file-plus', 'إعدادات نقطة البيع', 'التقريب النقدي وإغلاق الوردية الأعمى وسقف الفرق', '#/admin/pos-settings', 'فتح إعدادات البيع'),
    ),
    h('h2', {}, 'سياسات الموافقات النشطة'),
    policiesWrap,
  ));

  if (companyId && hasAny(['approvals.manage', 'reports.finance'])) {
    try {
      const res = await list(`/api/v2/companies/${companyId}/approval-policies`);
      const items = (res?.items || []).filter((p) => !p.status || p.status === 'active');
      mount(policiesWrap, simpleTable(
        ['العملية', 'الحد الأدنى', 'عدد الخطوات', 'الحالة'],
        items.map((p) => [
          OP_LABELS[p.operation] || p.operation || '—',
          p.min_amount == null ? 'كل المبالغ' : fmtNum(p.min_amount),
          Array.isArray(p.steps) ? p.steps.length : (p.steps_count ?? '—'),
          'نشطة',
        ]),
        'لا توجد سياسات موافقات مفعّلة حالياً.',
      ));
    } catch {
      mount(policiesWrap, h('p.qd-muted', {}, 'تعذّر تحميل سياسات الموافقات حالياً.'));
    }
  } else {
    mount(policiesWrap, h('p.qd-muted', {}, 'لا تملك صلاحية استعراض سياسات الموافقات المالية.'));
  }
});
