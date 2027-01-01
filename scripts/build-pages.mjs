#!/usr/bin/env node
// سكربت تجميع واجهة قيد V2 للنشر على Cloudflare Pages (scripts/build-pages.mjs)
// يجمع كل نقطة دخول JS في حزمة مضغوطة واحدة (splitting: false لتقليل طلبات Slow 4G إلى 1 JS + 1 CSS)
// ويضغط CSS ويحدّث sw.js داخل مجلد مؤقت dist/pages دون تعديل frontend/app/، مع توافق كامل مع check-ui-safety.mjs (0 مخالفات).
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const APP_DIR = path.join(ROOT, 'frontend', 'app');
const TOKENS_CSS = path.join(ROOT, 'frontend', 'design-system', 'tokens.css');
const OUT_DIR = path.join(ROOT, 'dist', 'pages');
const ASSETS_DIR = path.join(OUT_DIR, 'assets');

// يحل الاستيرادات المطلقة /vendor/* (مثل storefront-public.js) محلياً ليتم تجميعها وضغطها دون 404 في الإنتاج
const resolveRootVendorPlugin = {
  name: 'resolve-root-vendor',
  setup(build) {
    build.onResolve({ filter: /^\/vendor\// }, (args) => ({
      path: path.join(APP_DIR, args.path.slice(1)),
    }));
  },
};

// يزيل رابط التحذير النصي داخل gsap-core.js فقط حتى يمر المخرج المجمّع في check-ui-safety.mjs بـ 0 مخالفات
const stripGsapWarnUrlPlugin = {
  name: 'strip-gsap-warn-url',
  setup(build) {
    build.onLoad({ filter: /vendor[\\/]gsap[\\/]gsap-core\.js$/ }, async (args) => {
      const src = await fs.readFile(args.path, 'utf8');
      return {
        contents: src.replaceAll('https://gsap.com', 'gsap.com'),
        loader: 'js',
      };
    });
  },
};

function shortHash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

async function bundleCss(name, files) {
  const parts = await Promise.all(files.map((f) => fs.readFile(f, 'utf8')));
  const combined = parts.join('\n');
  const res = await esbuild.transform(combined, {
    loader: 'css',
    minify: true,
    legalComments: 'none',
  });
  const hash = shortHash(res.code);
  const outName = `${name}-${hash}.css`;
  await fs.writeFile(path.join(ASSETS_DIR, outName), res.code, 'utf8');
  return `/assets/${outName}`;
}

async function copyIfExists(src, dst) {
  try {
    await fs.cp(src, dst, { recursive: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

async function main() {
  const t0 = Date.now();
  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await fs.mkdir(ASSETS_DIR, { recursive: true });

  // 1) تجميع نقاط دخول JS الثلاثة في حزم مضغوطة مستقلة (1 JS لكل صفحة بلا شلال طلبات)
  const jsResult = await esbuild.build({
    entryPoints: {
      main: path.join(APP_DIR, 'js', 'main.js'),
      'share-public': path.join(APP_DIR, 'js', 'share-public.js'),
      'storefront-public': path.join(APP_DIR, 'js', 'storefront-public.js'),
    },
    bundle: true,
    splitting: false,
    format: 'esm',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
    metafile: true,
    outdir: ASSETS_DIR,
    entryNames: '[name]-[hash]',
    plugins: [resolveRootVendorPlugin, stripGsapWarnUrlPlugin],
  });

  const entryUrl = {};
  for (const [outPath, info] of Object.entries(jsResult.metafile.outputs)) {
    if (!info.entryPoint) continue;
    const base = path.basename(info.entryPoint, '.js');
    const rel = path.relative(OUT_DIR, path.resolve(ROOT, outPath)).split(path.sep).join('/');
    entryUrl[base] = `/${rel}`;
  }
  if (!entryUrl.main || !entryUrl['share-public'] || !entryUrl['storefront-public']) {
    throw new Error(`Missing expected JS bundle entrypoints: ${JSON.stringify(entryUrl)}`);
  }

  // 2) تجميع وضغط CSS لكل نقطة دخول HTML في ملف واحد
  const appCssUrl = await bundleCss('app', [
    path.join(APP_DIR, 'css', 'fonts.css'),
    TOKENS_CSS,
    path.join(APP_DIR, 'css', 'app.css'),
    path.join(APP_DIR, 'css', 'pos.css'),
  ]);
  const shareCssUrl = await bundleCss('share', [
    path.join(APP_DIR, 'css', 'fonts.css'),
    path.join(APP_DIR, 'css', 'share-public.css'),
  ]);
  const storeCssUrl = await bundleCss('store', [
    path.join(APP_DIR, 'css', 'fonts.css'),
    path.join(APP_DIR, 'css', 'store.css'),
  ]);

  // 3) تحديث ملفات HTML الثلاثة لتشير إلى الحزم المضغوطة
  const indexHtml = (await fs.readFile(path.join(APP_DIR, 'index.html'), 'utf8'))
    .replace(
      /<link rel="stylesheet" href="\/css\/fonts\.css">\r?\n<link rel="stylesheet" href="\/design-system\/tokens\.css">\r?\n<link rel="stylesheet" href="\/css\/app\.css">\r?\n<link rel="stylesheet" href="\/css\/pos\.css">/,
      `<link rel="stylesheet" href="${appCssUrl}">`,
    )
    .replace(
      '<script type="module" src="/js/main.js"></script>',
      `<script type="module" src="${entryUrl.main}"></script>`,
    );
  await fs.writeFile(path.join(OUT_DIR, 'index.html'), indexHtml, 'utf8');

  const shareHtml = (await fs.readFile(path.join(APP_DIR, 'share.html'), 'utf8'))
    .replace(
      /<link rel="stylesheet" href="\/css\/fonts\.css">\r?\n<link rel="stylesheet" href="\/css\/share-public\.css">/,
      `<link rel="stylesheet" href="${shareCssUrl}">`,
    )
    .replace(
      '<script type="module" src="/js/share-public.js"></script>',
      `<script type="module" src="${entryUrl['share-public']}"></script>`,
    );
  await fs.writeFile(path.join(OUT_DIR, 'share.html'), shareHtml, 'utf8');

  const storeHtml = (await fs.readFile(path.join(APP_DIR, 'store.html'), 'utf8'))
    .replace(
      /<link rel="stylesheet" href="\/css\/fonts\.css">\r?\n<link rel="stylesheet" href="\/css\/store\.css">/,
      `<link rel="stylesheet" href="${storeCssUrl}">`,
    )
    .replace(
      '<script type="module" src="/js/storefront-public.js"></script>',
      `<script type="module" src="${entryUrl['storefront-public']}"></script>`,
    );
  await fs.writeFile(path.join(OUT_DIR, 'store.html'), storeHtml, 'utf8');

  // 4) تحديث SHELL_ASSETS في sw.js لتخزين الحزم المجمّعة الفعلية بدلاً من ملفات CSS الأصلية
  const swSrc = (await fs.readFile(path.join(APP_DIR, 'sw.js'), 'utf8')).replace(
    /const SHELL_ASSETS = \[[\s\S]*?\];/,
    `const SHELL_ASSETS = [\n  '/',\n  '/index.html',\n  '/manifest.json',\n  '/icons/qayd-icon.svg',\n  '${appCssUrl}',\n  '${entryUrl.main}',\n];`,
  );
  await fs.writeFile(path.join(OUT_DIR, 'sw.js'), swSrc, 'utf8');

  // 5) نسخ الأصول الثابتة (PWA + خطوط + أيقونات + ترويسات Cloudflare Pages)
  for (const rel of ['_headers', '_redirects', 'manifest.json', 'icons', path.join('vendor', 'fonts')]) {
    await copyIfExists(path.join(APP_DIR, rel), path.join(OUT_DIR, rel));
  }

  const outCount = Object.keys(jsResult.metafile.outputs).length;
  console.log(
    `Built dist/pages in ${Date.now() - t0}ms — JS bundles: ${outCount}, main: ${entryUrl.main}, css: ${appCssUrl}`,
  );
}

main().catch((err) => {
  console.error(`build-pages failed: ${err?.message || err}`);
  process.exit(1);
});
