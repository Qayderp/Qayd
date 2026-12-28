// سجل الثيمات الموحّد لقيد (Single Source of Truth للهويات البصرية الثلاث).
// لإضافة ثيم رابع مستقبلاً: أضف متغيراته في frontend/design-system/tokens.css وأضف عنصراً هنا فقط.

export const DEFAULT_UI_THEME = 'emerald';

export const UI_THEMES = [
  {
    key: 'emerald',
    className: 't-emerald',
    name: 'الزمرد الملكي',
    enName: 'Royal Emerald',
    tagline: 'هوية مصرفية كلاسيكية بعمق زمردي ولمسات ذهبية',
    sidebarNote: 'قائمة زمردية داكنة',
    chartSummary: 'أعمدة المبيعات الزمردية + خط الربح الذهبي + مقياس السيولة المخطط وشريط الـ 8 اختصارات.',
    swatches: ['#04392B', '#065F46', '#C9A24A'],
    previewBg: '#EFF8F5',
    previewFg: '#04392B',
    metaLight: '#EFF8F5',
    metaDark: '#08120F',
  },
  {
    key: 'violet',
    className: 't-violet',
    name: 'نبض البنفسجي',
    enName: 'Violet Pulse',
    tagline: 'هوية فينتك عصرية ببطاقات متدرجة وقائمة فاتحة',
    sidebarNote: 'قائمة فاتحة أنيقة',
    chartSummary: 'قوس تحقيق الربح البنفسجي + دونات توزيع المراحل والقنوات + شبكة 2×2 وحلقة الأداء.',
    swatches: ['#5B3DF5', '#8B5CF6', '#10B981'],
    previewBg: '#EEF1F9',
    previewFg: '#5B3DF5',
    metaLight: '#EEF1F9',
    metaDark: '#0E1018',
  },
  {
    key: 'cloud',
    className: 't-cloud',
    name: 'الصفاء السحابي',
    enName: 'Cloud Clarity',
    tagline: 'هوية زجاجية صافية بتباين حاد وخطوط Zenvest',
    sidebarNote: 'قائمة سحابية زجاجية',
    chartSummary: 'موجات التدفق النقدي المزدوجة + مخطط نبض المبيعات اليومي (Zenvest) + أعمدة ذروة 7 أيام.',
    swatches: ['#0F1115', '#6366F1', '#DCE4EE'],
    previewBg: 'linear-gradient(135deg, #DAE6F2 0%, #F4F6F9 100%)',
    previewFg: '#0F1115',
    metaLight: '#EDF2F7',
    metaDark: '#0C0F16',
  },
];

const VALID_KEYS = new Set(UI_THEMES.map((t) => t.key));

export function normalizeUiTheme(value) {
  return VALID_KEYS.has(value) ? value : DEFAULT_UI_THEME;
}

export function getUiThemeMeta(value) {
  const key = normalizeUiTheme(value);
  return UI_THEMES.find((t) => t.key === key) || UI_THEMES[0];
}

/** يطبّق كلاس الثيم + الوضع الليلي + لون شريط المتصفح على الجذر <html>. */
export function syncThemeDom(uiTheme, mode) {
  const meta = getUiThemeMeta(uiTheme);
  const isDark = mode === 'dark';
  const root = document.documentElement;
  for (const t of UI_THEMES) root.classList.remove(t.className);
  root.classList.add(meta.className);
  root.classList.toggle('dark', isDark);

  const metaColor = isDark ? meta.metaDark : meta.metaLight;
  document.querySelectorAll('meta[name="theme-color"]').forEach((el) => {
    el.setAttribute('content', metaColor);
  });
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** منشئ عناصر SVG آمن بالكامل عبر DOM API بدون innerHTML (مطابق لـ check-ui-safety). */
export function svgEl(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    el.setAttribute(k, String(v));
  }
  for (const ch of children.flat()) {
    if (ch === null || ch === undefined || ch === false) continue;
    if (typeof ch === 'string' || typeof ch === 'number') {
      el.appendChild(document.createTextNode(String(ch)));
    } else {
      el.appendChild(ch);
    }
  }
  return el;
}

/** شعار قيد QAYD الهندسي الأصلي من V1 — يتلوّن تلقائياً عبر متغيرات --ds-logo-p و --ds-logo-a */
export function qaydLogoSvg(size = 28) {
  return svgEl('svg', {
    viewBox: '0 0 120 120',
    width: size,
    height: size,
    class: 'qd-logo-svg',
    'aria-hidden': 'true',
  },
    svgEl('path', {
      d: 'M 100 66 L 100 38 A 20 20 0 0 0 80 18 L 38 18 A 20 20 0 0 0 18 38 L 18 80 A 20 20 0 0 0 38 100 L 66 100',
      fill: 'none',
      stroke: 'var(--ds-logo-p)',
      'stroke-width': 12,
      'stroke-linecap': 'butt',
      'stroke-linejoin': 'round',
    }),
    svgEl('rect', { x: 37, y: 40, width: 44, height: 11, rx: 3, fill: 'var(--ds-logo-p)' }),
    svgEl('path', { d: 'M 37 64 L 68 64 L 104 100 L 96 108 L 63 75 L 37 75 Z', fill: 'var(--ds-logo-a)' }),
  );
}
