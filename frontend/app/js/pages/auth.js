// شاشات الدخول والتحقق والحساب المعلّقة (R6-0 T5): الدخول، التحقق من الرمز، إنشاء حساب،
// تأكيد البريد من رابط البريد، نسيت/إعادة تعيين كلمة المرور، إلغاء/تأكيد إعادة ضبط الهاتف، والدعوات.
// كل مسار بريد (verify/reset/mfa-reset/mfa-cancel/invitation) يُستهلك ثم يُنظَّف من الرابط بـ
// history.replaceState فوراً (لا يبقى الرمز الحساس في شريط العنوان أو في history).
import { h, mount } from '../dom.js';
import { get, post } from '../api.js';
import { errorBox } from '../components/form.js';

function layout(...children) {
  return h('div.qd-auth', {}, h('div.qd-auth-card', {}, h('div.qd-brand.qd-auth-brand', {}, 'قيد'), ...children));
}

function passwordField(labelText, input, { showHint = false } = {}) {
  let shown = false;
  const toggleBtn = h('button.qd-link-btn', {
    type: 'button',
    'aria-pressed': 'false',
    on: {
      click: () => {
        shown = !shown;
        input.type = shown ? 'text' : 'password';
        toggleBtn.textContent = shown ? 'إخفاء' : 'إظهار';
        toggleBtn.setAttribute('aria-pressed', shown ? 'true' : 'false');
      },
    },
  }, 'إظهار');
  return h('label', {},
    h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px' },
      h('span', {}, labelText),
      toggleBtn),
    input,
    showHint ? h('span.qd-muted', { style: 'font-size:12px;margin-top:4px;display:block' }, '12 حرفاً على الأقل لحماية الحساب.') : null);
}

function clearLinkFromAddressBar() {
  // الرمز الحساس كان في الهاش (بعد /verify أو /reset...)؛ يُحذف فوراً بعد قراءته، بلا إعادة تحميل.
  // المسار نفسه (location.pathname) يُستبدل بـ'/' لا يُبقى كما هو: boot() في main.js يفحص location.pathname
  // في كل استدعاء (بعد نجاح onSignedIn، أو عند أي إعادة تحميل لاحقة)، فلو بقي المسار /verify مثلاً
  // سيُعاد عرض شاشة الرابط من جديد بهاش فارغ فتظهر «الرابط غير صالح» رغم نجاح العملية فعلاً — خطأ وُجد واختُبر حياً.
  history.replaceState(null, '', '/');
}

let onSignedIn = null;
/** يُستدعى مرة من main.js؛ يُنفَّذ بعد أي نجاح دخول/تحقق/دعوة لمتابعة الإقلاع العادي. */
export function setOnSignedIn(fn) {
  onSignedIn = fn;
}

// ---------- الدخول ----------
function renderLogin(container, { notice } = {}) {
  let busy = false;
  let error = null;
  let mfaStage = null; // { } بعد نجاح كلمة المرور إن كان MFA مفعَّلاً
  let useRecovery = false;
  let resetRequested = false;
  let lastEmail = '';

  function paint() {
    if (mfaStage) { paintMfaStep(); return; }
    const emailInput = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true, value: lastEmail });
    const passwordInput = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
    mount(container, layout(
      h('h1', {}, 'تسجيل الدخول'),
      notice ? h('p.qd-form-notice', {}, notice) : null,
      errorBox(error),
      h('form', {
        on: {
          submit: async (e) => {
            e.preventDefault();
            if (busy) return;
            lastEmail = emailInput.value;
            busy = true; error = null; paint();
            try {
              const r = await post('/api/v2/auth/login', { email: emailInput.value, password: passwordInput.value });
              if (r.body.mfaRequired) {
                mfaStage = { email: emailInput.value };
                useRecovery = false;
                resetRequested = false;
                busy = false;
                paint();
                return;
              }
              onSignedIn?.();
            } catch (err) {
              error = err.message; busy = false; paint();
            }
          },
        },
      },
        h('label', {}, 'البريد الإلكتروني', emailInput),
        passwordField('كلمة المرور', passwordInput),
        h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ الدخول...' : 'دخول'),
      ),
      h('div.qd-auth-links', {},
        h('button.qd-link-btn', { type: 'button', on: { click: () => renderForgot(container) } }, 'نسيت كلمة المرور؟'),
        h('button.qd-link-btn', { type: 'button', on: { click: () => renderRegister(container) } }, 'إنشاء حساب جديد'),
      ),
    ));
  }

  function paintMfaStep() {
    const codeInput = h('input', { type: 'text', inputmode: 'numeric', pattern: '[0-9]{6}', maxlength: 6, autocomplete: 'one-time-code', placeholder: '000000' });
    const recoveryInput = h('input', { type: 'text', autocomplete: 'off', placeholder: 'رمز الاسترجاع' });
    mount(container, layout(
      h('h1', {}, 'رمز التحقق'),
      h('p.qd-muted', {}, useRecovery ? 'أدخل أحد رموز الاسترجاع المحفوظة لديك.' : 'افتح تطبيق المصادقة وأدخل الرمز المكوَّن من 6 أرقام.'),
      resetRequested ? h('p.qd-form-notice', {}, 'أُرسل طلب إعادة ضبط المصادقة الثنائية إلى بريدك الإلكتروني. راجع بريدك لإكمال الخطوات.') : null,
      errorBox(error),
      h('form', {
        on: {
          submit: async (e) => {
            e.preventDefault();
            if (busy) return;
            busy = true; error = null; paint();
            try {
              await post('/api/v2/auth/login/mfa', useRecovery
                ? { recoveryCode: recoveryInput.value.trim() }
                : { code: codeInput.value.trim() });
              onSignedIn?.();
            } catch (err) {
              error = err.message; busy = false; paint();
            }
          },
        },
      },
        useRecovery ? h('label', {}, 'رمز الاسترجاع', recoveryInput) : h('label', {}, 'رمز التحقق', codeInput),
        h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ التحقق...' : 'تأكيد'),
      ),
      h('div.qd-auth-links', {},
        h('button.qd-link-btn', { type: 'button', on: { click: () => { useRecovery = !useRecovery; error = null; paint(); } } },
          useRecovery ? 'استعمل رمز التطبيق بدلاً من ذلك' : 'فقدت الهاتف؟ استعمل رمز استرجاع'),
        !resetRequested ? h('button.qd-link-btn', {
          type: 'button',
          disabled: busy,
          on: {
            click: async () => {
              if (busy) return;
              busy = true; error = null; paint();
              try {
                await post('/api/v2/auth/mfa/reset-request', {});
                resetRequested = true;
              } catch (err) {
                error = err.message;
              }
              busy = false; paint();
            },
          },
        }, 'فقدت الهاتف ورموز الاسترجاع؟ طلب إعادة الضبط') : null,
      ),
    ));
  }

  paint();
}

// ---------- إنشاء حساب ----------
function renderRegister(container) {
  let busy = false;
  let error = null;
  let sent = false;

  function paint() {
    const emailInput = h('input', { type: 'email', autocomplete: 'email', required: true });
    mount(container, layout(
      h('h1', {}, 'إنشاء حساب'),
      sent
        ? h('p.qd-form-notice', {}, 'أُرسل رابط التفعيل إلى بريدك. افتحه لإكمال إنشاء الحساب.')
        : [
          errorBox(error),
          h('form', {
            on: {
              submit: async (e) => {
                e.preventDefault();
                if (busy) return;
                busy = true; error = null; paint();
                try {
                  await post('/api/v2/auth/register', { email: emailInput.value });
                  sent = true; busy = false; paint();
                } catch (err) {
                  error = err.message; busy = false; paint();
                }
              },
            },
          },
            h('label', {}, 'البريد الإلكتروني', emailInput),
            h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ الإرسال...' : 'إرسال رابط التفعيل'),
          ),
        ],
      h('div.qd-auth-links', {}, h('button.qd-link-btn', { type: 'button', on: { click: () => renderLogin(container) } }, 'لديك حساب؟ سجّل الدخول')),
    ));
  }
  paint();
}

// ---------- نسيت كلمة المرور ----------
function renderForgot(container) {
  let busy = false;
  let error = null;
  let sent = false;

  function paint() {
    const emailInput = h('input', { type: 'email', autocomplete: 'email', required: true });
    mount(container, layout(
      h('h1', {}, 'استرجاع كلمة المرور'),
      sent
        ? h('p.qd-form-notice', {}, 'إن كان بريدك مسجَّلاً، سيصلك رابط لإعادة تعيين كلمة المرور.')
        : [
          errorBox(error),
          h('form', {
            on: {
              submit: async (e) => {
                e.preventDefault();
                if (busy) return;
                busy = true; error = null; paint();
                try {
                  await post('/api/v2/auth/password/forgot', { email: emailInput.value });
                  sent = true; busy = false; paint();
                } catch (err) {
                  error = err.message; busy = false; paint();
                }
              },
            },
          },
            h('label', {}, 'البريد الإلكتروني', emailInput),
            h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ الإرسال...' : 'إرسال رابط إعادة التعيين'),
          ),
        ],
      h('div.qd-auth-links', {}, h('button.qd-link-btn', { type: 'button', on: { click: () => renderLogin(container) } }, 'العودة لتسجيل الدخول')),
    ));
  }
  paint();
}

// ---------- تأكيد البريد من رابط (/verify#token) ----------
function renderVerify(container) {
  const token = location.hash.slice(1);
  clearLinkFromAddressBar();
  if (!token) { mount(container, layout(h('h1', {}, 'قيد'), errorBox('الرابط غير صالح.'))); return; }
  let busy = false;
  let error = null;

  function paint() {
    const nameInput = h('input', { type: 'text', autocomplete: 'name', required: true, maxlength: 120 });
    const passwordInput = h('input', { type: 'password', autocomplete: 'new-password', required: true });
    mount(container, layout(
      h('h1', {}, 'إكمال إنشاء الحساب'),
      errorBox(error),
      h('form', {
        on: {
          submit: async (e) => {
            e.preventDefault();
            if (busy) return;
            busy = true; error = null; paint();
            try {
              await post('/api/v2/auth/verify-email', { token, displayName: nameInput.value, password: passwordInput.value });
              onSignedIn?.();
            } catch (err) {
              error = err.message; busy = false; paint();
            }
          },
        },
      },
        h('label', {}, 'الاسم الكامل', nameInput),
        passwordField('كلمة المرور', passwordInput, { showHint: true }),
        h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ الإنشاء...' : 'إنشاء الحساب'),
      ),
    ));
  }
  paint();
}

// ---------- إعادة تعيين كلمة المرور (/reset#token) ----------
function renderReset(container) {
  const token = location.hash.slice(1);
  clearLinkFromAddressBar();
  if (!token) { mount(container, layout(h('h1', {}, 'قيد'), errorBox('الرابط غير صالح.'))); return; }
  let busy = false;
  let error = null;
  let done = false;

  function paint() {
    const passwordInput = h('input', { type: 'password', autocomplete: 'new-password', required: true });
    mount(container, layout(
      h('h1', {}, 'إعادة تعيين كلمة المرور'),
      done
        ? [h('p.qd-form-notice', {}, 'تم تغيير كلمة المرور.'), h('button.qd-btn-primary', { type: 'button', on: { click: () => renderLogin(container) } }, 'تسجيل الدخول')]
        : [
          errorBox(error),
          h('form', {
            on: {
              submit: async (e) => {
                e.preventDefault();
                if (busy) return;
                busy = true; error = null; paint();
                try {
                  await post('/api/v2/auth/password/reset', { token, password: passwordInput.value });
                  done = true; busy = false; paint();
                } catch (err) {
                  error = err.message; busy = false; paint();
                }
              },
            },
          },
            passwordField('كلمة المرور الجديدة', passwordInput, { showHint: true }),
            h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ الحفظ...' : 'حفظ'),
          ),
        ],
    ));
  }
  paint();
}

// ---------- تأكيد/إلغاء إعادة ضبط الهاتف (/mfa-reset#token، /mfa-cancel#token) ----------
function renderMfaLink(container, action) {
  const token = location.hash.slice(1);
  clearLinkFromAddressBar();
  const isConfirm = action === 'confirm';
  mount(container, layout(h('h1', {}, 'قيد'), h('p.qd-muted', {}, 'جارٍ التنفيذ...')));
  if (!token) { mount(container, layout(h('h1', {}, 'قيد'), errorBox('الرابط غير صالح.'))); return; }
  (async () => {
    try {
      await post(isConfirm ? '/api/v2/auth/mfa/reset-confirm' : '/api/v2/auth/mfa/reset-cancel', { token });
      mount(container, layout(
        h('h1', {}, 'قيد'),
        h('p.qd-form-notice', {}, isConfirm ? 'أُلغيت مصادقة الهاتف لحسابك. يمكنك الدخول الآن.' : 'أُلغي طلب إعادة ضبط الهاتف.'),
        h('button.qd-btn-primary', { type: 'button', on: { click: () => renderLogin(container) } }, 'تسجيل الدخول'),
      ));
    } catch (err) {
      mount(container, layout(h('h1', {}, 'قيد'), errorBox(err.message)));
    }
  })();
}

// ---------- الدعوة (/invitation#token) ----------
function renderInvitation(container) {
  const token = location.hash.slice(1);
  clearLinkFromAddressBar();
  if (!token) { mount(container, layout(h('h1', {}, 'قيد'), errorBox('الرابط غير صالح.'))); return; }

  (async () => {
    let me = null;
    try { me = (await get('/api/v2/auth/me')).body; } catch { /* غير مسجَّل دخوله */ }
    if (me && !me.pending) {
      renderAcceptForExisting(container, token);
    } else {
      renderRegisterForInvite(container, token);
    }
  })();
}

function renderAcceptForExisting(container, token) {
  let busy = false;
  let error = null;
  function paint() {
    mount(container, layout(
      h('h1', {}, 'دعوة للانضمام'),
      errorBox(error),
      h('p.qd-muted', {}, 'أنت مسجَّل دخولك بالفعل. اضغط للانضمام إلى الشركة التي دعتك.'),
      h('button.qd-btn-primary', {
        disabled: busy,
        on: {
          click: async () => {
            busy = true; error = null; paint();
            try {
              // المستخدم موقَّع دخوله بالفعل (لا جلسة جديدة)؛ onSignedIn() (أي boot()) يُعيد قراءة
              // me.companies فتظهر الشركة المنضمة حديثاً. goHome() وحدها كانت لا تفعل شيئاً هنا
              // لأن clearLinkFromAddressBar() يكون قد صيَّر location.pathname إلى '/' مسبقاً — خطأ وُجد بالقراءة.
              await post('/api/v2/auth/invitations/accept', { token });
              onSignedIn?.();
            } catch (err) {
              error = err.message; busy = false; paint();
            }
          },
        },
      }, busy ? 'جارٍ الانضمام...' : 'انضمام'),
    ));
  }
  paint();
}

function renderRegisterForInvite(container, token) {
  let busy = false;
  let error = null;
  function paint() {
    const nameInput = h('input', { type: 'text', autocomplete: 'name', required: true, maxlength: 120 });
    const passwordInput = h('input', { type: 'password', autocomplete: 'new-password', required: true });
    mount(container, layout(
      h('h1', {}, 'قبول الدعوة'),
      errorBox(error),
      h('form', {
        on: {
          submit: async (e) => {
            e.preventDefault();
            if (busy) return;
            busy = true; error = null; paint();
            try {
              await post('/api/v2/auth/invitations/register', { token, displayName: nameInput.value, password: passwordInput.value });
              onSignedIn?.();
            } catch (err) {
              error = err.message; busy = false; paint();
            }
          },
        },
      },
        h('label', {}, 'الاسم الكامل', nameInput),
        passwordField('كلمة المرور', passwordInput, { showHint: true }),
        h('button.qd-btn-primary', { type: 'submit', disabled: busy }, busy ? 'جارٍ الإنشاء...' : 'قبول الدعوة وإنشاء الحساب'),
      ),
    ));
  }
  paint();
}

/** نقطة الدخول الوحيدة من main.js. kind يحدَّد من location.pathname. */
export function renderAuthFlow(container, kind, opts) {
  if (kind === 'verify') return renderVerify(container);
  if (kind === 'reset') return renderReset(container);
  if (kind === 'mfa-reset') return renderMfaLink(container, 'confirm');
  if (kind === 'mfa-cancel') return renderMfaLink(container, 'cancel');
  if (kind === 'invitation') return renderInvitation(container);
  return renderLogin(container, opts);
}
