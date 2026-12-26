// صفحة تجربة الطباعة (R6-0 T6 + المرحلة 2): تختبر A4، 80mm، 58mm، ورمز QR والباركود المحليين
// عبر @media print (بدون مكتبات خارجية وبلا innerHTML).
import { h, mount } from '../dom.js';
import { registerPage } from '../router.js';
import { printSheetA4, printReceipt80mm, printReceipt58mm } from '../print.js';
import { barcodeSvg } from '../barcode-svg.js';
import { qrSvg } from '../qr-svg.js';

registerPage('print-test', (container) => {
  const sampleBarcode = barcodeSvg('SI-2026-000142', { height: 32, showText: true, className: 'qd-print-barcode' });
  const sampleQr = qrSvg('QAYD|محل تجريبي|SI-2026-000142|2026-12-27|30.000 LYD', { className: 'qd-print-qr', label: 'رمز QR تجريبي' });

  const a4 = printSheetA4(
    h('h1', {}, 'فاتورة تجريبية'),
    h('p', {}, 'محل تجريبي — طرابلس'),
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'الصنف'), h('th', {}, 'الكمية'), h('th', {}, 'السعر'))),
      h('tbody', {}, h('tr', {}, h('td', {}, 'قهوة'), h('td', {}, '2'), h('td', {}, '15.000'))),
    ),
    h('p', {}, 'الإجمالي: 30.000 د.ل'),
    h('div.qd-print-codes', {}, sampleQr ? h('div.qd-print-code-item', {}, sampleQr) : null),
  );
  a4.classList.add('qd-print-active');

  const receipt80 = printReceipt80mm(
    h('p', {}, 'محل تجريبي — 80mm'),
    h('p', {}, 'قهوة × 2 = 30.000'),
    h('p', {}, 'الإجمالي: 30.000 د.ل'),
    h('div.qd-print-codes', {},
      sampleBarcode ? h('div.qd-print-code-item', {}, sampleBarcode.cloneNode(true)) : null,
      sampleQr ? h('div.qd-print-code-item', {}, sampleQr.cloneNode(true)) : null),
  );

  const receipt58 = printReceipt58mm(
    h('p', {}, 'محل تجريبي — 58mm'),
    h('div.qd-r58-list', {},
      h('div.qd-r58-row', {},
        h('div.qd-r58-name', {}, 'قهوة عربية فاخرة (علبة)'),
        h('div.qd-r58-vals', {}, h('span', {}, '2'), h('span', { dir: 'ltr' }, '15.000'), h('span', { dir: 'ltr' }, '30.000')))),
    h('p', {}, 'الإجمالي: 30.000 د.ل'),
    h('div.qd-print-codes', {},
      sampleBarcode ? h('div.qd-print-code-item', {}, sampleBarcode.cloneNode(true)) : null),
  );

  function showAndPrint(which) {
    a4.classList.toggle('qd-print-active', which === 'a4');
    receipt80.classList.toggle('qd-print-active', which === 'receipt');
    receipt58.classList.toggle('qd-print-active', which === 'receipt58');
    requestAnimationFrame(() => window.print());
  }

  mount(container, h('div.qd-print-preview', {},
    h('h1', {}, 'تجربة الطباعة'),
    h('p.qd-muted', {}, 'معاينة واختبار @media print لأوراق A4، إيصال 80mm، إيصال 58mm المدمج، مع QR والباركود المحليين.'),
    h('div.qd-row-actions', {},
      h('button.qd-btn-primary', { type: 'button', on: { click: () => showAndPrint('a4') } }, 'طباعة نموذج A4'),
      h('button.qd-btn-secondary', { type: 'button', on: { click: () => showAndPrint('receipt') } }, 'طباعة إيصال 80mm'),
      h('button.qd-btn-secondary', { type: 'button', on: { click: () => showAndPrint('receipt58') } }, 'طباعة إيصال 58mm'),
    ),
    a4,
    receipt80,
    receipt58,
  ));
});
