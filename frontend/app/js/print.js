// أوراق الطباعة (R6-0 T6 + المرحلة 2): ورقة A4، إيصال 80mm، إيصال 58mm، وورقة ملصقات الباركود.
// window.print() يطبع المستند الحالي؛ CSS يخفي كل شيء غير .qd-print-sheet.qd-print-active عند الطباعة.
import { h } from './dom.js';

/** printSheetA4(...children) → عنصر ورقة A4 كاملة (تقرير أو فاتورة). */
export function printSheetA4(...children) {
  return h('div.qd-print-sheet.qd-print-a4', {}, ...children);
}

/** printReceipt80mm(...children) → عنصر إيصال نقطة بيع بعرض 80mm. */
export function printReceipt80mm(...children) {
  return h('div.qd-print-sheet.qd-print-receipt', {}, ...children);
}

/** printReceipt58mm(...children) → عنصر إيصال نقطة بيع بعرض 58mm (تخطيط مدمج بسطرين للصنف). */
export function printReceipt58mm(...children) {
  return h('div.qd-print-sheet.qd-print-receipt-58', {}, ...children);
}

/** printLabelSheet(preset, ...children) → ورقة ملصقات باركود/رفوف بمقاس حراري أو A4. */
export function printLabelSheet(preset, ...children) {
  const safe = ['38x25', '50x30', '58x40', 'a4_24', 'shelf'].includes(preset) ? preset : '50x30';
  return h(`div.qd-print-sheet.qd-print-labels.qd-lbl-preset-${safe}`, {}, ...children);
}
