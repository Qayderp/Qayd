// صفحة «حسابي» (R6-0 T5): الملف، تفعيل/إلغاء المصادقة الثنائية، تغيير كلمة المرور، الجلسات.
// إجراءات حسّاسة (mfaEnroll/mfaConfirm/mfaCodes/mfaDisable/changePassword) تحتاج جلسة «طازجة»؛
// REAUTH_REQUIRED يُعرَض كنافذة تأكيد صغيرة (كلمة المرور، ورمز إن كان MFA مفعَّلاً) ثم تُعاد المحاولة.
import { h, mount, skeleton } from '../dom.js';
import { get, post } from '../api.js';
import { icon } from '../icons.js';
import { dateTime } from '../format.js';
import { openDialog, confirmDialog } from '../components/dialog.js';
import { errorBox } from '../components/form.js';
import { toast } from '../components/toast.js';
import { registerPage, navigate } from '../router.js';
import { getState, subscribe, setUiTheme, setTheme, setPrivacyMasked } from '../state.js';
import { UI_THEMES, svgEl } from '../theme-registry.js';
import { qrSvg } from '../qr-svg.js';

/** نافذة «تأكيد هويتك» (كلمة المرور، ورمز إن كان MFA مفعَّلاً)، مبنية على <dialog> المشترك (T6). */
function showReauthPrompt(needsCode) {
  return openDialog((panel, close) => {
    const passwordInput = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    const codeInput = needsCode ? h('input', { type: 'text', inputmode: 'numeric', maxlength: 6, autocomplete: 'one-time-code' }) : null;
    let busy = false;
    let error = null;
    function paint() {
      panel.replaceChildren(
        h('h2', {}, 'تأكيد هويتك'),
        errorBox(error),
        h('form', {
          on: {
            submit: async (e) => {
              e.preventDefault();
              if (busy) return;
              busy = true; error = null; paint();
              try {
                await post('/api/v2/auth/reauth', { password: passwordInput.value, ...(codeInput ? { code: codeInput.value.trim() } : {}) });
                close(true);
              } catch (err) {
                error = err.message; busy = false; paint();
              }
            },
          },
        },
          h('label', {}, 'كلمة المرور', passwordInput),
          needsCode ? h('label', {}, 'رمز التحقق', codeInput) : null,
          h('div.qd-modal-actions', {},
            h('button.qd-btn-secondary', { type: 'button', on: { click: () => close(false) } }, 'إلغاء'),
            h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ التأكيد...' : 'تأكيد'),
          ),
        ),
      );
    }
    paint();
  });
}

/** ينفّذ action()؛ عند REAUTH_REQUIRED يعرض نافذة تأكيد ثم يعيد المحاولة مرة واحدة. */
async function withReauth(me, action) {
  try {
    return await action();
  } catch (err) {
    if (err.code !== 'REAUTH_REQUIRED') throw err;
    const confirmed = await showReauthPrompt(Boolean(me.mfa));
    if (!confirmed) throw new Error('cancelled');
    return action();
  }
}

function copyButton(getText) {
  return h('button.qd-icon-btn', {
    type: 'button', title: 'نسخ',
    on: {
      click: async (e) => {
        await navigator.clipboard.writeText(getText());
        const btn = e.currentTarget;
        const old = btn.textContent;
        btn.textContent = '✓';
        setTimeout(() => { btn.textContent = old; }, 1200);
      },
    },
  }, icon('copy', { size: 16 }));
}

function renderMfaSection(me, onChanged) {
  const box = h('div.qd-card');
  function paintOff() {
    mount(box, [
      h('h3', {}, icon('key'), ' المصادقة الثنائية'),
      h('p.qd-muted', {}, 'غير مفعّلة. فعّلها لحماية إضافية لحسابك.'),
      h('button.qd-btn-primary', {
        type: 'button',
        on: {
          click: async () => {
            try {
              const r = await withReauth(me, () => post('/api/v2/auth/mfa/enroll', {}));
              paintEnroll(r.body.secret, r.body.uri);
            } catch (err) { if (err.message !== 'cancelled') toast(err.message || String(err), { kind: 'error' }); }
          },
        },
      }, 'تفعيل المصادقة الثنائية'),
    ]);
  }

  function paintEnroll(secret, uri) {
    const codeInput = h('input', { type: 'text', inputmode: 'numeric', maxlength: 6, autocomplete: 'one-time-code' });
    let error = null;
    let busy = false;
    function paint() {
      const qr = uri ? qrSvg(uri, { label: 'رمز QR لتفعيل المصادقة الثنائية' }) : null;
      if (qr) qr.setAttribute('style', 'width:180px;height:180px;border-radius:8px;border:1px solid var(--border,#ddd);display:block;margin:8px 0');
      mount(box, [
        h('h3', {}, icon('key'), ' تفعيل المصادقة الثنائية'),
        h('p.qd-muted', {}, 'امسح رمز QR بتطبيق المصادقة (Google Authenticator أو ما شابه) أو أضف المفتاح يدوياً:'),
        qr ? h('div.qd-qr-wrap', {}, qr) : null,
        h('div.qd-secret-row', {}, h('code', {}, secret), copyButton(() => secret)),
        h('div.qd-secret-row', {}, h('code.qd-muted', {}, uri), copyButton(() => uri)),
        error ? h('p.qd-form-error', { role: 'alert' }, error) : null,
        h('form', {
          on: {
            submit: async (e) => {
              e.preventDefault();
              if (busy) return;
              busy = true; error = null; paint();
              try {
                // onChanged() يُؤجَّل حتى يضغط المستخدم «حفظتها، إغلاق» في paintRecoveryCodes نفسها؛
                // استدعاؤه هنا فوراً كان يستبدل شاشة الرموز قبل أن يراها المستخدم (خطأ وُجد واختُبر).
                const r = await post('/api/v2/auth/mfa/confirm', { code: codeInput.value.trim() });
                paintRecoveryCodes(r.body.recoveryCodes);
              } catch (err) { error = err.message; busy = false; paint(); }
            },
          },
        },
          h('label', {}, 'أدخل الرمز الظاهر في التطبيق', codeInput),
          h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ التأكيد...' : 'تأكيد التفعيل'),
        ),
      ]);
    }
    paint();
  }

  function paintRecoveryCodes(codes) {
    mount(box, [
      h('h3', {}, icon('key'), ' رموز الاسترجاع'),
      h('p.qd-muted', {}, 'احفظ هذه الرموز في مكان آمن. كل رمز يُستعمل مرة واحدة إن فقدت هاتفك. لن تُعرض كاملة مرة أخرى.'),
      h('div.qd-recovery-codes', {}, ...codes.map((c) => h('code', {}, c))),
      h('button.qd-btn-primary', { type: 'button', on: { click: () => { onChanged(); } } }, 'حفظتها، إغلاق'),
    ]);
  }

  function paintOn() {
    mount(box, [
      h('h3', {}, icon('key'), ' المصادقة الثنائية مفعّلة'),
      h('p.qd-muted', {}, 'حسابك محمي برمز من تطبيق المصادقة.'),
      h('div.qd-row-actions', {},
        h('button.qd-btn-secondary', {
          type: 'button',
          on: {
            click: async () => {
              try {
                const r = await withReauth(me, () => post('/api/v2/auth/mfa/codes', {}));
                paintRecoveryCodes(r.body.recoveryCodes);
              } catch (err) { if (err.message !== 'cancelled') toast(err.message || String(err), { kind: 'error' }); }
            },
          },
        }, 'رموز استرجاع جديدة'),
        h('button.qd-btn-danger', {
          type: 'button',
          on: {
            click: async () => {
              const ok = await confirmDialog({ title: 'إلغاء المصادقة الثنائية', message: 'هذا يقلّل حماية حسابك. متابعة؟', confirmLabel: 'إلغاء المصادقة', danger: true });
              if (!ok) return;
              try {
                await withReauth(me, () => post('/api/v2/auth/mfa/disable', {}));
                onChanged();
              } catch (err) { if (err.message !== 'cancelled') toast(err.message || String(err), { kind: 'error' }); }
            },
          },
        }, 'إلغاء المصادقة الثنائية'),
      ),
    ]);
  }

  me.mfa ? paintOn() : paintOff();
  return box;
}

function renderPasswordSection(me) {
  const box = h('div.qd-card');
  let busy = false;
  let error = null;
  let done = false;
  function paint() {
    const passwordInput = h('input', { type: 'password', autocomplete: 'new-password', required: true });
    mount(box, [
      h('h3', {}, icon('lock'), ' كلمة المرور'),
      done ? h('p.qd-form-notice', {}, 'تم تغيير كلمة المرور.') : null,
      errorBox(error),
      h('form', {
        on: {
          submit: async (e) => {
            e.preventDefault();
            if (busy) return;
            busy = true; error = null; done = false; paint();
            try {
              await withReauth(me, () => post('/api/v2/auth/password/change', { password: passwordInput.value }));
              done = true; busy = false; paint();
            } catch (err) {
              if (err.message === 'cancelled') { busy = false; paint(); return; }
              error = err.message; busy = false; paint();
            }
          },
        },
      },
        h('label', {},
          h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px' },
            h('span', {}, 'كلمة المرور الجديدة'),
            h('button.qd-link-btn', {
              type: 'button',
              on: {
                click: (ev) => {
                  const next = passwordInput.type === 'password';
                  passwordInput.type = next ? 'text' : 'password';
                  ev.currentTarget.textContent = next ? 'إخفاء' : 'إظهار';
                },
              },
            }, 'إظهار')),
          passwordInput,
          h('span.qd-muted', { style: 'font-size:12px;margin-top:4px;display:block' }, '12 حرفاً على الأقل لحماية الحساب.')),
        h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ الحفظ...' : 'تغيير كلمة المرور'),
      ),
    ]);
  }
  paint();
  return box;
}

function renderSessionsSection() {
  const box = h('div.qd-card');
  async function load() {
    let items;
    try {
      ({ items } = (await get('/api/v2/auth/sessions')).body);
    } catch (err) {
      mount(box, [
        h('h3', {}, icon('clock'), ' الجلسات المفتوحة'),
        errorBox(err?.message || 'تعذّر تحميل الجلسات المفتوحة.'),
        h('button.qd-btn-secondary', { type: 'button', on: { click: load } }, 'إعادة المحاولة'),
      ]);
      return;
    }
    mount(box, [
      h('h3', {}, icon('clock'), ' الجلسات المفتوحة'),
      h('div.qd-sessions-list', {}, ...items.map((s) => h('div.qd-session-row', {},
        h('div', {}, h('strong', {}, s.client_label || 'جهاز غير معروف'), s.current ? h('span.qd-badge', {}, 'هذا الجهاز') : null),
        h('div.qd-muted', {}, `آخر نشاط: ${dateTime(s.last_seen_at)}`),
        s.current ? null : h('button.qd-btn-secondary', {
          type: 'button',
          on: {
            click: async () => {
              try {
                await post(`/api/v2/auth/sessions/${s.session_id}/revoke`, {});
                toast('أُنهيت الجلسة.', { kind: 'success' });
                load();
              } catch (err) {
                toast(err?.message || 'تعذّر إنهاء الجلسة.', { kind: 'error' });
              }
            },
          },
        }, 'إنهاء'),
      ))),
      h('button.qd-btn-danger', {
        type: 'button',
        on: {
          click: async () => {
            const ok = await confirmDialog({ title: 'تسجيل الخروج من كل الأجهزة', message: 'بما فيها هذا الجهاز. متابعة؟', confirmLabel: 'تسجيل الخروج', danger: true });
            if (!ok) return;
            try {
              await post('/api/v2/auth/logout-all', {});
              location.replace('/');
            } catch (err) {
              toast(err?.message || 'تعذّر تسجيل الخروج من كل الأجهزة.', { kind: 'error' });
            }
          },
        },
      }, 'تسجيل الخروج من كل الأجهزة'),
    ]);
  }
  load();
  return box;
}


function themeMiniChartSvg(key) {
  const wrap = h('div.qd-theme-mini-svg', { 'aria-hidden': 'true' });
  let svg;
  if (key === 'violet') {
    svg = svgEl('svg', { viewBox: '0 0 180 46', width: '100%', height: '46' },
      svgEl('path', { d: 'M 14 40 A 32 32 0 0 1 78 40', fill: 'none', stroke: '#DCE2F2', 'stroke-width': 7, 'stroke-linecap': 'round' }),
      svgEl('path', { d: 'M 14 40 A 32 32 0 0 1 68 18', fill: 'none', stroke: '#5B3DF5', 'stroke-width': 7, 'stroke-linecap': 'round' }),
      svgEl('circle', { cx: 136, cy: 24, r: 15, fill: 'none', stroke: '#DCE2F2', 'stroke-width': 6 }),
      svgEl('circle', { cx: 136, cy: 24, r: 15, fill: 'none', stroke: '#5B3DF5', 'stroke-width': 6, 'stroke-dasharray': '46 100', transform: 'rotate(-90 136 24)' }),
      svgEl('circle', { cx: 136, cy: 24, r: 15, fill: 'none', stroke: '#10B981', 'stroke-width': 6, 'stroke-dasharray': '30 100', 'stroke-dashoffset': -46, transform: 'rotate(-90 136 24)' }),
    );
  } else if (key === 'cloud') {
    svg = svgEl('svg', { viewBox: '0 0 180 46', width: '100%', height: '46' },
      svgEl('path', { d: 'M 6 36 C 24 14, 42 40, 62 22 C 80 8, 92 32, 108 14', fill: 'none', stroke: '#0F1115', 'stroke-width': 2.2, 'stroke-linecap': 'round' }),
      svgEl('path', { d: 'M 6 28 C 28 40, 48 16, 70 28 C 88 38, 98 18, 108 26', fill: 'none', stroke: '#64748B', 'stroke-width': 1.4, 'stroke-dasharray': '3 3' }),
      svgEl('rect', { x: 122, y: 26, width: 4, height: 16, rx: 2, fill: '#CBD5E1' }),
      svgEl('rect', { x: 130, y: 20, width: 4, height: 22, rx: 2, fill: '#CBD5E1' }),
      svgEl('rect', { x: 138, y: 12, width: 5, height: 30, rx: 2, fill: '#0F1115' }),
      svgEl('rect', { x: 147, y: 18, width: 4, height: 24, rx: 2, fill: '#CBD5E1' }),
      svgEl('rect', { x: 155, y: 10, width: 5, height: 32, rx: 2, fill: '#0F1115' }),
      svgEl('rect', { x: 164, y: 22, width: 4, height: 20, rx: 2, fill: '#CBD5E1' }),
    );
  } else {
    svg = svgEl('svg', { viewBox: '0 0 180 46', width: '100%', height: '46' },
      svgEl('rect', { x: 10, y: 24, width: 16, height: 18, rx: 4, fill: '#A7D7C5' }),
      svgEl('rect', { x: 34, y: 18, width: 16, height: 24, rx: 4, fill: '#A7D7C5' }),
      svgEl('rect', { x: 58, y: 21, width: 16, height: 21, rx: 4, fill: '#A7D7C5' }),
      svgEl('rect', { x: 82, y: 12, width: 16, height: 30, rx: 4, fill: '#A7D7C5' }),
      svgEl('rect', { x: 106, y: 7, width: 16, height: 35, rx: 4, fill: '#04392B' }),
      svgEl('polyline', { points: '18,30 42,24 66,26 90,17 114,12', fill: 'none', stroke: '#C9A24A', 'stroke-width': 2.5, 'stroke-linecap': 'round' }),
      svgEl('rect', { x: 134, y: 16, width: 38, height: 7, rx: 3.5, fill: '#10B981' }),
      svgEl('rect', { x: 134, y: 28, width: 26, height: 7, rx: 3.5, fill: '#C9A24A' }),
    );
  }
  wrap.appendChild(svg);
  return wrap;
}

function renderAppearanceSection() {
  const box = h('div.qd-card.qd-appearance-card');
  let unsub = null;

  function paint() {
    const st = getState();
    mount(box, [
      h('div.qd-appearance-head', {},
        h('div', {},
          h('h3', {}, icon('settings'), ' المظهر والهوية البصرية'),
          h('p.qd-muted', {}, 'اختر ثيم النظام. كل ثيم يُطبَّق على كل الشاشات والنوافذ، ويمتلك لوحة قيادة ورسومات بيانية خاصة بهويته.'),
        ),
        h('button.qd-btn-secondary', {
          type: 'button',
          on: { click: () => navigate('#/home') },
        }, icon('layout-dashboard', { size: 15 }), ' معاينة لوحة القيادة'),
      ),
      h('div.qd-theme-grid', { role: 'radiogroup', 'aria-label': 'ثيمات قيد البصرية' },
        ...UI_THEMES.map((t) => {
          const active = st.uiTheme === t.key;
          return h(`button.qd-theme-card${active ? '.is-active' : ''}`, {
            type: 'button',
            role: 'radio',
            'aria-checked': String(active),
            'data-ui-theme': t.key,
            on: {
              click: () => {
                setUiTheme(t.key);
                toast(`تم تفعيل ثيم ${t.name} مع شارتاته الخاصة`);
              },
            },
          },
            h('div.qd-theme-preview', { ref: (el) => { el.style.background = t.previewBg; } },
              h('div.qd-theme-preview-top', {},
                h('div.qd-theme-swatches', {}, ...t.swatches.map((hex) => h('span.qd-theme-swatch', { ref: (el) => { el.style.background = hex; } }))),
                h('span.qd-theme-sb-tag', { ref: (el) => { el.style.color = t.previewFg; } }, t.sidebarNote),
              ),
              themeMiniChartSvg(t.key),
            ),
            h('div.qd-theme-card-title', {},
              h('strong', {}, t.name),
              h(`span.qd-badge${active ? '.qd-badge-ok' : ''}`, {}, active ? 'نشط الآن' : 'اختيار'),
            ),
            h('p.qd-muted.qd-theme-card-desc', {}, t.chartSummary),
          );
        }),
      ),
      h('div.qd-appearance-controls', {},
        h('div.qd-mode-group', { role: 'group', 'aria-label': 'وضع الإضاءة' },
          h(`button.qd-mode-btn${st.theme === 'light' ? '.is-active' : ''}`, {
            type: 'button',
            'aria-pressed': String(st.theme === 'light'),
            on: { click: () => { setTheme('light'); toast('تم التبديل للوضع النهاري'); } },
          }, icon('sun', { size: 16 }), h('span', {}, 'الوضع النهاري')),
          h(`button.qd-mode-btn${st.theme === 'dark' ? '.is-active' : ''}`, {
            type: 'button',
            'aria-pressed': String(st.theme === 'dark'),
            on: { click: () => { setTheme('dark'); toast('تم التبديل للوضع الليلي'); } },
          }, icon('moon', { size: 16 }), h('span', {}, 'الوضع الليلي')),
        ),
        h(`button.qd-mode-btn.qd-privacy-setting${st.privacyMasked ? '.is-active' : ''}`, {
          type: 'button',
          'aria-pressed': String(st.privacyMasked),
          on: {
            click: () => {
              const next = !st.privacyMasked;
              setPrivacyMasked(next);
              toast(next ? 'تم تفعيل إخفاء الأرقام الحساسة' : 'تم إظهار الأرقام المالية');
            },
          },
        }, icon('eye', { size: 16 }), h('span', {}, st.privacyMasked ? 'إخفاء الأرقام: مفعّل' : 'إخفاء الأرقام: متوقف')),
      ),
    ]);
  }

  paint();
  unsub = subscribe(() => {
    if (!box.isConnected) { if (unsub) unsub(); return; }
    paint();
  });
  return box;
}

registerPage('account', (container) => {
  mount(container, skeleton(5));
  get('/api/v2/auth/me').then(({ body: me }) => {
    const root = h('div.qd-account', {},
      h('h1', {}, 'حسابي والإعدادات'),
      h('div.qd-card', {}, h('h3', {}, me.displayName), h('p.qd-muted', {}, me.email)),
      renderAppearanceSection(),
    );
    let mfaBox = renderMfaSection(me, refreshMfa);
    function refreshMfa() {
      get('/api/v2/auth/me').then(({ body: freshMe }) => {
        const next = renderMfaSection(freshMe, refreshMfa);
        mfaBox.replaceWith(next);
        mfaBox = next;
      }).catch((err) => {
        toast(err?.message || 'تعذّر تحديث حالة المصادقة الثنائية.', { kind: 'error' });
      });
    }
    root.append(mfaBox, renderPasswordSection(me), renderSessionsSection());
    mount(container, root);
  }).catch((err) => {
    mount(container, h('div.qd-account', {},
      h('h1', {}, 'حسابي والإعدادات'),
      errorBox(err?.message || 'تعذّر تحميل بيانات الحساب.')));
  });
});
