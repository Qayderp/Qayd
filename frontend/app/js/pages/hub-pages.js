// الصفحات التجميعية الحقيقية للأقسام الأربعة: الشركة، المستخدمون والأدوار، السياسات، وتقارير المبيعات.
// تعتمد على نقاط القراءة المعتمدة في الخادم دون إرسال أي طلب خارج صلاحيات المستخدم.
import { list } from '../api.js';
import { h, mount, skeleton } from '../dom.js';
import { icon } from '../icons.js';
import { registerPage } from '../router.js';
import { getState, hasAny } from '../state.js';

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
  const { companyId } = getState();
  const membersWrap = h('div', {}, skeleton(3));
  const rolesWrap = h('div', {}, skeleton(3));

  mount(container, h('div.qd-home', {},
    h('h1', {}, 'المستخدمون والأدوار'),
    h('p.qd-muted', {}, 'عرض أعضاء الشركة والأدوار المفعّلة مع وصول سريع للصلاحيات والرمز السري.'),
    h('div.qd-cards', {},
      quickCard('users-round', 'إدارة الصلاحيات', 'إنشاء الأدوار وتعيين صلاحيات الفروع والمخازن', '#/admin/permissions', 'فتح الصلاحيات'),
      quickCard('check-circle-2', 'الرمز السري للكاشير', 'تعيين أو إعادة ضبط رمز الدخول السريع لنقطة البيع', '#/admin/pins', 'فتح الرمز السري'),
    ),
    h('h2', {}, 'الأعضاء الحاليون'),
    membersWrap,
    h('h2', {}, 'الأدوار المعرّفة'),
    rolesWrap,
  ));

  const canMembers = Boolean(companyId && hasAny(['members.invite', 'members.suspend']));
  const canRoles = Boolean(companyId && hasAny(['roles.manage']));
  const [membersRes, rolesRes] = await Promise.all([
    canMembers ? list(`/api/v2/companies/${companyId}/members`).catch(() => null) : Promise.resolve({ skipped: true }),
    canRoles ? list(`/api/v2/companies/${companyId}/roles`).catch(() => null) : Promise.resolve({ skipped: true }),
  ]);

  if (!canMembers) {
    mount(membersWrap, h('p.qd-muted', {}, 'استخدم شاشة الصلاحيات لعرض الأدوار المتاحة لك.'));
  } else if (!membersRes) {
    mount(membersWrap, h('p.qd-muted', {}, 'تعذّر تحميل قائمة الأعضاء حالياً.'));
  } else {
    const items = membersRes.items || [];
    mount(membersWrap, simpleTable(
      ['الاسم', 'البريد الإلكتروني', 'الحالة'],
      items.map((m) => [
        m.display_name || m.name || '—',
        m.email || '—',
        m.status === 'active' ? 'نشط' : (m.status === 'suspended' ? 'موقوف' : (m.status || '—')),
      ]),
      'لا يوجد أعضاء مسجلون بعد.',
    ));
  }

  if (!canRoles) {
    mount(rolesWrap, h('p.qd-muted', {}, 'لا تملك صلاحية عرض الأدوار.'));
  } else if (!rolesRes) {
    mount(rolesWrap, h('p.qd-muted', {}, 'تعذّر تحميل الأدوار حالياً.'));
  } else {
    const items = rolesRes.items || [];
    mount(rolesWrap, simpleTable(
      ['اسم الدور', 'النوع'],
      items.map((r) => [r.name || r.code || '—', r.is_system ? 'افتراضي' : 'مخصص']),
      'لا توجد أدوار معرّفة.',
    ));
  }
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
