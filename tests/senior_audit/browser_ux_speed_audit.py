import json
import os
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ENV_FILE = os.environ.get("QAYD_ENV_FILE", "/tmp/qayd_live_env.json")
OUT_DIR = Path("/tmp/qayd_screens")
OUT_DIR.mkdir(parents=True, exist_ok=True)

env = json.loads(Path(ENV_FILE).read_text(encoding="utf-8"))
ORIGIN = env["origin"]
CID = env["companyId"]
OWNER_EMAIL = env["owner"]["email"]
OWNER_PASS = env["owner"]["password"]

# Discover real routes from frontend/app/js/nav.js or common SPA routes
ROUTES = [
    ("home", f"/#/c/{CID}/home"),
    ("products", f"/#/c/{CID}/products"),
    ("balances", f"/#/c/{CID}/balances"),
    ("movements", f"/#/c/{CID}/movements"),
    ("sales", f"/#/c/{CID}/sales"),
    ("pos", f"/#/c/{CID}/pos"),
    ("pos_shift", f"/#/c/{CID}/pos/shift"),
    ("orders", f"/#/c/{CID}/orders"),
    ("purchases", f"/#/c/{CID}/purchases"),
    ("suppliers", f"/#/c/{CID}/suppliers"),
    ("accounts", f"/#/c/{CID}/accounts"),
    ("journal", f"/#/c/{CID}/journal"),
    ("vouchers", f"/#/c/{CID}/vouchers"),
    ("treasuries", f"/#/c/{CID}/treasuries"),
    ("cheques", f"/#/c/{CID}/cheques"),
    ("reports", f"/#/c/{CID}/reports"),
    ("reports_pro", f"/#/c/{CID}/reports/pro"),
    ("approvals", f"/#/c/{CID}/approvals"),
    ("ai", f"/#/c/{CID}/ai"),
    ("branches", f"/#/c/{CID}/branches"),
    ("warehouses", f"/#/c/{CID}/warehouses"),
    ("periods", f"/#/c/{CID}/periods"),
    ("fx", f"/#/c/{CID}/fx"),
]

AUDIT_JS = """
() => {
  const doc = document.documentElement;
  const body = document.body;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const overflowX = Math.max(0, doc.scrollWidth - doc.clientWidth);
  const dir = doc.getAttribute('dir') || getComputedStyle(doc).direction;
  const theme = doc.getAttribute('data-theme') || body.getAttribute('data-theme') || 'default';
  const heading = (document.querySelector('h1, h2, .page-title')?.textContent || '').trim().slice(0, 80);

  // Touch target check for visible interactive elements
  const smallTargets = [];
  const interactives = document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, [role="button"]');
  for (const el of interactives) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width === 0 || r.height === 0 || st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0') continue;
    if (r.bottom < 0 || r.top > vh * 2) continue;
    if (r.width < 44 || r.height < 44) {
      smallTargets.append?.();
      smallTargets.push({
        tag: el.tagName.toLowerCase(),
        cls: (el.className && typeof el.className === 'string') ? el.className.slice(0, 40) : '',
        text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30),
        w: Math.round(r.width),
        h: Math.round(r.height),
      });
    }
  }

  // Clipped / horizontally overflowing child elements
  const overflowingEls = [];
  const allEls = document.querySelectorAll('main *, .app-main *, table, .card, .toolbar, .filter-bar, nav, header');
  for (const el of allEls) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > vw + 2 || r.left < -2) {
      const st = getComputedStyle(el);
      if (st.overflowX !== 'auto' && st.overflowX !== 'scroll' && st.overflowX !== 'hidden') {
        overflowingEls.push({
          tag: el.tagName.toLowerCase(),
          cls: (typeof el.className === 'string' ? el.className : '').slice(0, 40),
          left: Math.round(r.left),
          right: Math.round(r.right),
          vw,
        });
      }
    }
  }

  // Check tables & numeric tabular-nums
  const tables = Array.from(document.querySelectorAll('table'));
  let tablesWithoutScrollWrap = 0;
  let numericCellsWithoutTabular = 0;
  for (const t of tables) {
    const tr = t.getBoundingClientRect();
    const pSt = t.parentElement ? getComputedStyle(t.parentElement) : null;
    if (tr.width > vw && (!pSt || (pSt.overflowX !== 'auto' && pSt.overflowX !== 'scroll'))) {
      tablesWithoutScrollWrap++;
    }
    const cells = t.querySelectorAll('td');
    for (const td of Array.from(cells).slice(0, 40)) {
      const txt = (td.textContent || '').trim();
      if (/^[\\d,.\\-+\\s]+(?:د\\.ل|LYD|USD|EUR|%)?$/.test(txt) && /\\d/.test(txt)) {
        const st = getComputedStyle(td);
        if (!st.fontVariantNumeric.includes('tabular-nums')) {
          numericCellsWithoutTabular++;
        }
      }
    }
  }

  // Check WCAG contrast on visible text nodes (sample up to 120)
  function parseRgb(s) {
    const m = s && s.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
  }
  function lum(r, g, b) {
    const a = [r, g, b].map(v => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return a[0] * 0.2126 + a[1] * 0.7152 + a[2] * 0.0722;
  }
  function effectiveBg(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const bg = parseRgb(getComputedStyle(cur).backgroundColor);
      if (bg && bg[3] > 0.1) return bg;
      cur = cur.parentElement;
    }
    return [255, 255, 255, 1];
  }
  const lowContrast = [];
  const textEls = document.querySelectorAll('h1,h2,h3,p,span,a,button,td,th,label');
  let checked = 0;
  for (const el of textEls) {
    if (checked >= 150) break;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const txt = (el.textContent || '').trim();
    if (!txt || txt.length > 80) continue;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) < 0.5) continue;
    const fg = parseRgb(st.color);
    const bg = effectiveBg(el);
    if (!fg || !bg) continue;
    checked++;
    const l1 = lum(fg[0], fg[1], fg[2]);
    const l2 = lum(bg[0], bg[1], bg[2]);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const fontSize = parseFloat(st.fontSize) || 14;
    const isLarge = fontSize >= 18 || (fontSize >= 14 && Number(st.fontWeight) >= 700);
    const minRatio = isLarge ? 3.0 : 4.5;
    if (ratio < minRatio) {
      lowContrast.push({
        tag: el.tagName.toLowerCase(),
        cls: (typeof el.className === 'string' ? el.className : '').slice(0, 35),
        text: txt.slice(0, 25),
        ratio: Number(ratio.toFixed(2)),
        min: minRatio,
        fg: st.color,
        bg: `rgb(${bg[0]},${bg[1]},${bg[2]})`,
      });
    }
  }

  // Check images without dimensions or broken images
  const imgs = Array.from(document.querySelectorAll('img'));
  const brokenImgs = imgs.filter(i => !i.complete || i.naturalWidth === 0).length;
  const imgsMissingDims = imgs.filter(i => !i.getAttribute('width') && !i.getAttribute('height')).length;

  // Check nav/header bars count
  const navBars = Array.from(document.querySelectorAll('header, nav, .topbar, .subnav, .tabs, .filter-bar')).filter(el => {
    const r = el.getBoundingClientRect();
    return r.width > vw * 0.5 && r.height > 20 && r.height < 120;
  }).length;

  // Check aria-label / accessible names on icon-only buttons
  const unlabeledButtons = [];
  for (const btn of document.querySelectorAll('button')) {
    const r = btn.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const txt = (btn.textContent || '').trim();
    const aria = btn.getAttribute('aria-label') || btn.getAttribute('title') || '';
    if (!txt && !aria) {
      unlabeledButtons.push((typeof btn.className === 'string' ? btn.className : '').slice(0, 40));
    }
  }

  return {
    vw, vh, dir, theme, heading,
    overflowX,
    xssTriggered: Boolean(window.__xss),
    smallTargetsCount: smallTargets.length,
    smallTargetsSample: smallTargets.slice(0, 6),
    overflowingElsCount: overflowingEls.length,
    overflowingElsSample: overflowingEls.slice(0, 5),
    tablesCount: tables.length,
    tablesWithoutScrollWrap,
    numericCellsWithoutTabular,
    lowContrastCount: lowContrast.length,
    lowContrastSample: lowContrast.slice(0, 5),
    brokenImgs,
    imgsMissingDims,
    navBars,
    unlabeledButtonsCount: unlabeledButtons.length,
    unlabeledButtonsSample: unlabeledButtons.slice(0, 5),
    bodyTextLen: (body.innerText || '').trim().length,
  };
}
"""

def run_audit():
    results = {
        "login_flow": {},
        "routes_desktop_light": [],
        "routes_mobile_light": [],
        "routes_desktop_dark": [],
        "routes_mobile_dark": [],
        "discovered_nav_routes": [],
        "summary": {},
    }

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,

            args=["--no-sandbox", "--disable-gpu"],
        )

        # 1. Test REAL Login UI flow first
        ctx = browser.new_context(
            viewport={"width": 1280, "height": 800},
            locale="ar-LY",
            timezone_id="Africa/Tripoli",
        )
        page = ctx.new_page()
        console_errs = []
        page_errs = []
        page.on("console", lambda m: console_errs.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errs.append(str(e)))

        t0 = time.time()
        page.goto(ORIGIN, wait_until="networkidle")
        page.wait_for_timeout(600)
        page.screenshot(path=str(OUT_DIR / "01_login_desktop_light.png"), full_page=False)

        # Fill login form
        email_inp = page.locator('input[type="email"], input[name="email"]').first
        pass_inp = page.locator('input[type="password"], input[name="password"]').first
        email_inp.fill(OWNER_EMAIL)
        pass_inp.fill(OWNER_PASS)
        page.locator('button[type="submit"]').first.click()
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(1200)

        results["login_flow"] = {
            "url_after_login": page.url,
            "login_ms": round((time.time() - t0) * 1000),
            "console_errors": console_errs[:5],
            "page_errors": page_errs[:5],
            "logged_in": "/login" not in page.url and "auth" not in page.url,
        }

        # Discover real nav links rendered in the sidebar/menu
        nav_hrefs = page.evaluate("""
            () => Array.from(document.querySelectorAll('a[href]')).map(a => ({
                text: (a.textContent || '').trim().slice(0, 40),
                href: a.getAttribute('href')
            })).filter(x => x.href && (x.href.startsWith('#') || x.href.startsWith('/')))
        """)
        results["discovered_nav_routes"] = nav_hrefs[:60]

        # Build route list from discovered links if hash routing differs
        actual_routes = []
        seen = set()
        for item in nav_hrefs:
            h = item["href"]
            if h in seen or h in ("#", "/"):
                continue
            seen.add(h)
            actual_routes.append((item["text"] or h, h))
        if not actual_routes:
            actual_routes = ROUTES
        else:
            # Cap at 22 distinct primary routes for thorough speed + UX audit
            actual_routes = actual_routes[:22]

        storage_state = ctx.storage_state()
        ctx.close()

        def audit_profile(profile_name, viewport, dark_mode, routes_to_visit, capture_set):
            c = browser.new_context(
                viewport=viewport,
                locale="ar-LY",
                timezone_id="Africa/Tripoli",
                storage_state=storage_state,
                color_scheme="dark" if dark_mode else "light",
            )
            pg = c.new_page()
            # Pre-visit home to set dark mode if app uses data-theme / localStorage
            pg.goto(ORIGIN, wait_until="networkidle")
            pg.wait_for_timeout(500)
            if dark_mode:
                pg.evaluate("""
                    () => {
                      document.documentElement.classList.add('dark');
                      try { localStorage.setItem('qayd.mode', 'dark'); localStorage.setItem('qayd_mode', 'dark'); } catch {}
                    }
                """)
                # Also click theme toggle if present and not dark yet
                toggle = pg.locator('[data-theme-toggle], button[aria-label*="مظلم"], button[aria-label*="داكن"], button[title*="مظلم"]').first
                if toggle.count() > 0:
                    try:
                        toggle.click(timeout=1500)
                        pg.wait_for_timeout(300)
                    except Exception:
                        pass

            out = []
            for idx, (label, href) in enumerate(routes_to_visit):
                c_errs = []
                p_errs = []
                api_reqs = []
                failed_reqs = []
                total_bytes = [0]

                def on_console(m):
                    if m.type == "error":
                        c_errs.append(m.text[:160])
                def on_pageerr(e):
                    p_errs.append(str(e)[:160])
                def on_response(resp):
                    u = resp.url
                    st = resp.status
                    if "/api/" in u:
                        api_reqs.append({"url": u.replace(ORIGIN, ""), "status": st})
                    if st >= 400:
                        failed_reqs.append({"url": u.replace(ORIGIN, ""), "status": st})
                    cl = resp.headers.get("content-length")
                    if cl and cl.isdigit():
                        total_bytes[0] += int(cl)

                pg.on("console", on_console)
                pg.on("pageerror", on_pageerr)
                pg.on("response", on_response)

                target = href if href.startswith("http") else (f"{ORIGIN}{href}" if href.startswith("/") else f"{ORIGIN}/{href}")
                t_start = time.time()
                try:
                    pg.goto(target, wait_until="networkidle", timeout=15000)
                except Exception:
                    pass
                pg.wait_for_timeout(700)
                load_ms = round((time.time() - t_start) * 1000)

                metrics = pg.evaluate(AUDIT_JS)
                metrics["route_label"] = label
                metrics["href"] = href
                metrics["final_url"] = pg.url
                metrics["load_ms"] = load_ms
                metrics["api_calls_count"] = len(api_reqs)
                metrics["api_calls"] = [a["url"] for a in api_reqs[:12]]
                metrics["failed_requests"] = failed_reqs[:6]
                metrics["console_errors"] = c_errs[:5]
                metrics["page_errors"] = p_errs[:5]
                metrics["transfer_bytes"] = total_bytes[0]
                out.append(metrics)

                if idx in capture_set:
                    safe = f"{profile_name}_{idx:02d}.png"
                    pg.screenshot(path=str(OUT_DIR / safe), full_page=False)

                pg.remove_listener("console", on_console)
                pg.remove_listener("pageerror", on_pageerr)
                pg.remove_listener("response", on_response)

            c.close()
            return out

        results["routes_desktop_light"] = audit_profile("desktop_light", {"width": 1280, "height": 800}, False, actual_routes, {0, 1, 2, 3, 5, 7, 10})
        results["routes_mobile_light"] = audit_profile("mobile_light", {"width": 390, "height": 844}, False, actual_routes[:12], {0, 1, 2, 3, 5})
        results["routes_desktop_dark"] = audit_profile("desktop_dark", {"width": 1280, "height": 800}, True, actual_routes[:8], {0, 1, 2, 5})
        results["routes_mobile_dark"] = audit_profile("mobile_dark", {"width": 390, "height": 844}, True, actual_routes[:6], {0, 1})

        browser.close()

    # Aggregate summary
    def summarize(arr):
        return {
            "pages_tested": len(arr),
            "pages_with_console_errors": sum(1 for x in arr if x["console_errors"]),
            "pages_with_page_errors": sum(1 for x in arr if x["page_errors"]),
            "pages_with_http_errors": sum(1 for x in arr if x["failed_requests"]),
            "pages_with_horizontal_overflow": sum(1 for x in arr if x["overflowX"] > 0),
            "max_overflow_px": max([x["overflowX"] for x in arr], default=0),
            "total_small_touch_targets": sum(x["smallTargetsCount"] for x in arr),
            "total_low_contrast": sum(x["lowContrastCount"] for x in arr),
            "total_missing_tabular_nums": sum(x["numericCellsWithoutTabular"] for x in arr),
            "total_unlabeled_buttons": sum(x["unlabeledButtonsCount"] for x in arr),
            "max_api_calls_single_page": max([x["api_calls_count"] for x in arr], default=0),
            "avg_load_ms": round(sum(x["load_ms"] for x in arr) / max(1, len(arr))),
            "any_xss_triggered": any(x["xssTriggered"] for x in arr),
        }

    results["summary"] = {
        "desktop_light": summarize(results["routes_desktop_light"]),
        "mobile_light": summarize(results["routes_mobile_light"]),
        "desktop_dark": summarize(results["routes_desktop_dark"]),
        "mobile_dark": summarize(results["routes_mobile_dark"]),
    }

    Path("/tmp/qayd_browser_audit_report.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    print("BROWSER AUDIT SUMMARY:")
    print(json.dumps(results["summary"], ensure_ascii=False, indent=2))
    print("LOGIN FLOW:", json.dumps(results["login_flow"], ensure_ascii=False))

if __name__ == "__main__":
    run_audit()
