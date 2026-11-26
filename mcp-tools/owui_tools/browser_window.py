"""
title: 浏览器观看窗口
author: spark
version: 0.4.1
description: 在页面右侧抽屉（默认）或对话里（内嵌）显示 spark-b 可见浏览器。右侧抽屉打开时可直接点击操作、收起时恢复只看并保存登录；用户也可以随时点 Open WebUI 右上角的浏览器按钮自己打开（/static/loader.js）。
"""

import asyncio
import json

import aiohttp
from pydantic import BaseModel, Field

# browser-window icon (not a globe: Open WebUI's web-search toggle already uses a globe)
GLOBE = ('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
         '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M3 9h18"/>'
         '<circle cx="6.3" cy="6.8" r="0.7" fill="currentColor" stroke="none"/><circle cx="8.8" cy="6.8" r="0.7" fill="currentColor" stroke="none"/>'
         '<path d="M10.5 12.5l4.5 1.8-1.9.7-.7 1.9z"/></svg>')
# Runs in the user's Open WebUI page (event "execute"). Generated from drawer_v3.js by build_drawer.py — the same code is
# served as /static/loader.js, so the top-bar browser button exists on every page even before any tool call.
PROXIES = [{"label": "A 上的代理（独立）", "url": "http://192.168.100.1:7890"}, {"label": "电脑代理", "url": "http://192.168.1.20:5800"}]
DRAWER_JS = r"""
try {
  const CFG = __CFG__;
  const sb = ((function (CFG) {
  // spark-b browser drawer v6 + media-mode button (shared by /static/loader.js and the browser_window tool; built by build_drawer.py).
  // Top bar: [生图/H3] [browser] buttons next to Open WebUI's "Controls". Drawer: tabs, back/forward/reload, URL bar, proxy chip,
  // settings, Chinese text box; the remote picture is fitted to the drawer (gateway /viewport) so there are no black bars.
  const VER = 6;
  const old = window.__sparkBrowser;
  if (old && old.v === VER && document.getElementById("spark-vb")) { old.ensureButton(); return old; }
  if (old) { try { clearInterval(old.timer); clearInterval(old.tabTimer); clearInterval(old.modeTimer); if (old.observer) old.observer.disconnect(); } catch (e) {} }
  ["spark-vb", "spark-vb-tab", "spark-vb-navbtn", "spark-vb-modebtn", "spark-vb-style"].forEach(function (id) { const e = document.getElementById(id); if (e) e.remove(); });
  document.body.style.marginRight = "";

  const host = location.hostname || CFG.fallback;
  const base = "http://" + host + ":" + CFG.port;
  const PROXIES = CFG.proxies || [{ label: "电脑代理", url: CFG.proxy || "http://192.168.1.20:5800" }];
  const LS = {
    get: function (k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  };
  const token = function () { return LS.get("token", ""); };
  const esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  const I = function (p) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + p + "</svg>"; };
  const ICON = {
    back: I('<path d="M15 18l-6-6 6-6"/>'), fwd: I('<path d="M9 18l6-6-6-6"/>'),
    reload: I('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
    gear: I('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>'),
    ext: I('<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
    more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/></svg>',
    chev: I('<path d="M9 18l6-6-6-6"/>'), check: I('<path d="M5 12l5 5L20 7"/>'),
    x: I('<path d="M18 6L6 18M6 6l12 12"/>'), plus: I('<path d="M12 5v14M5 12h14"/>')
  };

  const st = document.createElement("style"); st.id = "spark-vb-style";
  st.textContent = `
#spark-vb{position:fixed;top:0;right:0;height:100vh;height:100dvh;z-index:60;display:none;flex-direction:column;background:#fff;color:#1f2328;border-left:1px solid #e5e7eb;box-shadow:-4px 0 16px rgba(0,0,0,.08);font:13px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
#spark-vb.on{display:flex}
#spark-vb button{font:inherit}
#spark-vb .svb-tabs{display:flex;align-items:flex-end;gap:4px;padding:6px 6px 0 8px;background:#f3f4f6;min-height:40px;flex:0 0 auto}
#spark-vb .svb-tablist{display:flex;align-items:flex-end;gap:2px;flex:0 1 auto;min-width:0;overflow-x:auto;scrollbar-width:none}
#spark-vb .svb-tabs>.svb-new{flex:0 0 auto;align-self:center;margin-top:-2px}
#spark-vb .svb-sp{flex:1 1 0;min-width:4px}
#spark-vb .svb-tablist::-webkit-scrollbar{display:none}
#spark-vb .svb-tab{display:flex;align-items:center;gap:6px;max-width:210px;min-width:80px;height:32px;padding:0 6px 0 11px;border-radius:9px 9px 0 0;color:#4b5563;cursor:pointer;white-space:nowrap;flex:0 1 auto}
#spark-vb .svb-tab:hover{background:#e9eaee}
#spark-vb .svb-tab.act{background:#fff;color:#111827;box-shadow:0 -1px 0 #e5e7eb inset}
#spark-vb .svb-tab span{overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}
#spark-vb .svb-tab .svb-tx{width:18px;height:18px;border-radius:5px;display:inline-flex;align-items:center;justify-content:center;color:#6b7280;border:0;background:none;padding:0;cursor:pointer}
#spark-vb .svb-tab .svb-tx:hover{background:#d1d5db}
#spark-vb .svb-tab .svb-tx svg{width:12px;height:12px}
#spark-vb .svb-right{display:flex;align-items:center;gap:2px;height:34px;flex:0 0 auto}
#spark-vb .svb-ib{width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;background:none;border-radius:7px;color:#4b5563;cursor:pointer;padding:0;flex:0 0 auto}
#spark-vb .svb-ib:hover{background:#e5e7eb;color:#111827}
#spark-vb .svb-ib.on{background:#dbeafe;color:#1d4ed8}
#spark-vb .svb-ib svg{width:16px;height:16px}
#spark-vb .svb-ib b{font-size:13px;font-weight:600}
#spark-vb .svb-state{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:#6b7280;padding:0 6px;white-space:nowrap}
#spark-vb .svb-state i{width:7px;height:7px;border-radius:50%;background:#9ca3af;display:inline-block}
#spark-vb .svb-state.ok i{background:#22c55e}
#spark-vb .svb-bar{display:flex;align-items:center;gap:3px;padding:6px 8px;background:#fff;border-bottom:1px solid #e5e7eb;flex:0 0 auto}
#spark-vb .svb-url{flex:1;min-width:0;height:30px;border:1px solid #d1d5db;border-radius:8px;padding:0 10px;font:inherit;color:#111827;background:#fff;outline:none;margin:0 3px}
#spark-vb .svb-url:focus{border-color:#3b82f6;box-shadow:0 0 0 2px rgba(59,130,246,.18)}
#spark-vb .svb-chip{height:26px;padding:0 9px;border-radius:13px;border:1px solid #d1d5db;background:#f9fafb;color:#374151;cursor:pointer;white-space:nowrap;font-size:12px;flex:0 0 auto}
#spark-vb .svb-chip.on{border-color:#86efac;background:#f0fdf4;color:#166534}
#spark-vb .svb-type{display:none;gap:6px;padding:6px 8px;border-bottom:1px solid #e5e7eb;background:#fafafa;flex:0 0 auto}
#spark-vb .svb-type.on{display:flex}
#spark-vb .svb-type input{flex:1;min-width:0;height:30px;border:1px solid #d1d5db;border-radius:8px;padding:0 10px;font:inherit;outline:none}
#spark-vb .svb-type input:focus{border-color:#3b82f6}
#spark-vb .svb-btn{height:30px;padding:0 12px;border-radius:8px;border:1px solid #d1d5db;background:#fff;color:#111827;cursor:pointer;white-space:nowrap}
#spark-vb .svb-btn:hover{background:#f3f4f6}
#spark-vb .svb-btn:disabled{opacity:.5;cursor:wait}
#spark-vb .svb-body{position:relative;flex:1 1 auto;min-height:0;background:#f3f4f6}
#spark-vb iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}
#spark-vb.drag iframe{pointer-events:none}
#spark-vb .svb-grip{position:absolute;left:-4px;top:0;width:8px;height:100%;cursor:col-resize;z-index:3}
#spark-vb .svb-toast{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);background:rgba(17,24,39,.9);color:#fff;padding:7px 12px;border-radius:8px;font-size:12px;max-width:88%;opacity:0;transition:opacity .2s;pointer-events:none;z-index:4}
#spark-vb .svb-toast.show{opacity:1}
#spark-vb .svb-menu{position:absolute;right:8px;top:4px;min-width:250px;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.16);padding:6px;display:none;z-index:6}
#spark-vb .svb-menu.on{display:block}
#spark-vb .svb-mi{display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:8px;cursor:pointer;color:#111827;white-space:nowrap;position:relative;user-select:none}
#spark-vb .svb-mi:hover,#spark-vb .svb-mi.open{background:#f3f4f6}
#spark-vb .svb-mi .l{flex:1}
#spark-vb .svb-mi small{color:#6b7280;font-size:12px}
#spark-vb .svb-mi > svg{width:14px;height:14px;color:#9ca3af}
#spark-vb .svb-mi .ck{width:16px;display:inline-flex;color:#2563eb}
#spark-vb .svb-mi .ck svg{width:14px;height:14px}
#spark-vb .svb-mi.danger{color:#b91c1c}
#spark-vb .svb-sep{height:1px;background:#e5e7eb;margin:5px 8px}
#spark-vb .svb-lbl{padding:6px 10px 3px;color:#6b7280;font-size:12px}
#spark-vb .svb-fly{position:absolute;right:calc(100% + 6px);top:-6px;min-width:260px;max-width:360px;max-height:340px;overflow:auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.16);padding:6px;display:none;cursor:default;white-space:normal}
#spark-vb .svb-mi.open > .svb-fly{display:block}
#spark-vb .svb-opt{display:flex;gap:8px;align-items:flex-start;padding:7px 10px;border-radius:8px;cursor:pointer}
#spark-vb .svb-opt:hover{background:#f3f4f6}
#spark-vb .svb-opt .ck{width:16px;flex:0 0 16px;color:#2563eb;padding-top:1px}
#spark-vb .svb-opt .ck svg{width:14px;height:14px}
#spark-vb .svb-opt b{font-weight:500;color:#111827}
#spark-vb .svb-opt small{display:block;color:#6b7280;font-size:12px;font-family:ui-monospace,Consolas,monospace}
#spark-vb .svb-dom{padding:3px 10px;color:#374151;font-size:12px}
#spark-vb .svb-note{padding:6px 10px 4px;color:#6b7280;font-size:12px;line-height:1.5}
#spark-vb-tab{position:fixed;top:50%;right:0;transform:translateY(-50%);z-index:61;width:30px;height:64px;padding:0;border-radius:10px 0 0 10px;border:1px solid rgba(128,128,128,.4);border-right:0;background:#fff;color:#374151;display:none;align-items:center;justify-content:center;cursor:pointer;box-shadow:-2px 0 8px rgba(0,0,0,.12)}
#spark-vb-tab svg,#spark-vb-navbtn svg{width:18px;height:18px}
#spark-vb-navbtn.svb-active{color:#2563eb}
#spark-vb-modebtn{height:24px;padding:0 8px;border-radius:12px;font-size:12px;font-weight:500;border:1px solid rgba(128,128,128,.35);background:transparent;cursor:pointer;white-space:nowrap}
#spark-vb-modebtn.m-comfy{color:#15803d;border-color:rgba(34,197,94,.5)}
#spark-vb-modebtn.m-h3{color:#7c3aed;border-color:rgba(139,92,246,.55)}
#spark-vb-modebtn.m-busy{color:#b45309;border-color:rgba(245,158,11,.55)}
`;
  document.head.appendChild(st);

  const d = document.createElement("div"); d.id = "spark-vb";
  d.innerHTML = '<div class="svb-grip" title="拖动调整宽度"></div>'
    + '<div class="svb-tabs"><div class="svb-tablist"></div>'
    + '<button type="button" class="svb-ib svb-new" title="新标签页">' + ICON.plus + '</button><div class="svb-sp"></div><div class="svb-right">'
    + '<span class="svb-state" title="打开期间可以直接点击、输入；收起后恢复只看并保存登录"><i></i><em>连接中</em></span>'
    + '<button type="button" class="svb-ib svb-cfg" title="更多">' + ICON.more + '</button>'
    + '<button type="button" class="svb-ib svb-x" title="收起（右上角的浏览器按钮可再打开）">' + ICON.x + '</button></div></div>'
    + '<div class="svb-bar"><button type="button" class="svb-ib svb-back" title="后退">' + ICON.back + '</button>'
    + '<button type="button" class="svb-ib svb-fwd" title="前进">' + ICON.fwd + '</button>'
    + '<button type="button" class="svb-ib svb-reload" title="刷新">' + ICON.reload + '</button>'
    + '<input class="svb-url" placeholder="输入网址或搜索内容，回车打开" autocomplete="off" spellcheck="false">'
    + '<button type="button" class="svb-chip svb-px" title="代理设置"></button>'
    + '<button type="button" class="svb-ib svb-zh" title="中文输入：远端浏览器不能直接打中文，在这里用你的输入法打字再发送"><b>中</b></button></div>'
    + '<form class="svb-type"><input placeholder="用你的输入法打字，回车或点“发送”插入到浏览器光标处" autocomplete="off">'
    + '<button type="submit" class="svb-btn">发送</button><button type="button" class="svb-btn svb-enter" title="发送后按一下回车（搜索框直接搜索）">发送并回车</button></form>'
    + '<div class="svb-body"><iframe allow="clipboard-read; clipboard-write; fullscreen"></iframe><div class="svb-toast"></div>'
    + '<div class="svb-menu"></div></div>';
  const tab = document.createElement("button"); tab.id = "spark-vb-tab"; tab.type = "button"; tab.title = "spark-b 浏览器"; tab.innerHTML = CFG.globe;
  document.body.appendChild(d); document.body.appendChild(tab);
  const $ = function (s) { return d.querySelector(s); };
  const sb = window.__sparkBrowser = { v: VER, d: d, tab: tab, base: base, ctl: false, mine: {}, tabsData: [] };
  sb.url = base + "/novnc/vnc.html?" + CFG.query + "&view_only=0";
  sb.width = parseInt(LS.get("sparkVbWidth", "0"), 10) || Math.round(innerWidth * 0.45);

  // ---- settings -----------------------------------------------------------------------------------------------
  sb.proxyUrl = function () {
    const m = LS.get("sparkVbProxyMode", "0");
    if (m === "off") return "";
    if (m === "custom") return LS.get("sparkVbProxyCustom", "").trim();
    const p = PROXIES[parseInt(m, 10)] || PROXIES[0];
    return p.url;
  };
  sb.zoom = function () { return parseFloat(LS.get("sparkVbZoom", "1")) || 1; };
  sb.chrome = function () { return LS.get("sparkVbChrome", "0") === "1"; };
  sb.renderChip = function () {
    const u = sb.proxyUrl(), c = $(".svb-px");
    c.textContent = u ? "代理 " + u.replace(/^\w+:\/\//, "") : "直连";
    c.classList.toggle("on", !!u);
    c.title = u ? "新打开的网页经 " + u + " 上网（点击修改）" : "不用代理，B 直接上网，只能开国内网站（点击修改）";
  };

  // ---- ⋮ menu (Claude-pane style: items, flyout submenus to the left, 登录与 Cookie section) -------------------------------
  sb.saved = null;
  sb.renderMenu = function () {
    const m = LS.get("sparkVbProxyMode", "0");
    const ck = function (on) { return '<span class="ck">' + (on ? ICON.check : "") + "</span>"; };
    const pxName = m === "off" ? "不用代理" : (m === "custom" ? "自定义" : (PROXIES[parseInt(m, 10)] || PROXIES[0]).label);
    let px = "";
    PROXIES.forEach(function (p, i) {
      px += '<div class="svb-opt" data-px="' + i + '">' + ck(m === String(i)) + "<div><b>" + esc(p.label) + "</b><small>" + esc(p.url.replace(/^\w+:\/\//, "")) + "</small></div></div>";
    });
    const cu = LS.get("sparkVbProxyCustom", "");
    px += '<div class="svb-opt" data-px="custom">' + ck(m === "custom") + "<div><b>自定义…</b><small>" + esc(cu ? cu.replace(/^\w+:\/\//, "") : "填 IP:端口") + "</small></div></div>";
    px += '<div class="svb-opt" data-px="off">' + ck(m === "off") + "<div><b>不用代理</b><small>B 直接上网，只能开国内网站</small></div></div>";
    px += '<div class="svb-note">对之后新打开的网页生效，登录会保留。电脑代理设成了绕过大陆，开着也不影响国内网站；电脑关机时选 A 上的代理。</div>';
    let zm = "";
    [1, 1.25, 1.5].forEach(function (z) {
      zm += '<div class="svb-opt" data-zoom="' + z + '">' + ck(sb.zoom() === z) + "<div><b>" + Math.round(z * 100) + "%</b><small>" + (z === 1 ? "字最大" : "能看到更多内容，字更小") + "</small></div></div>";
    });
    const sv = sb.saved, n = sv && sv.domains ? sv.domains.length : null;
    const dom = n === null ? '<div class="svb-dom">读取中…</div>'
      : (n ? sv.domains.map(function (x) { return '<div class="svb-dom">' + esc(x) + "</div>"; }).join("") : '<div class="svb-dom">暂无</div>');
    $(".svb-menu").innerHTML =
        '<div class="svb-mi" data-act="newwin"><span class="l">在新窗口打开</span></div>'
      + '<div class="svb-mi" data-act="shot"><span class="l">保存截图</span></div>'
      + '<div class="svb-mi" data-act="reconnect"><span class="l">重新连接画面</span></div>'
      + '<div class="svb-sep"></div>'
      + '<div class="svb-mi svb-sub"><span class="l">代理</span><small>' + esc(pxName) + "</small>" + ICON.chev + '<div class="svb-fly">' + px + "</div></div>"
      + '<div class="svb-mi svb-sub"><span class="l">画面缩放</span><small>' + Math.round(sb.zoom() * 100) + "%</small>" + ICON.chev + '<div class="svb-fly">' + zm + "</div></div>"
      + '<div class="svb-mi" data-act="chrome">' + ck(sb.chrome()) + '<span class="l">显示浏览器自带工具栏</span></div>'
      + '<div class="svb-sep"></div><div class="svb-lbl">登录与 Cookie</div>'
      + '<div class="svb-mi svb-sub"><span class="l">已保存的登录</span><small>' + (n === null ? "…" : n + " 个网站") + "</small>" + ICON.chev + '<div class="svb-fly">' + dom + "</div></div>"
      + '<div class="svb-mi" data-act="save"><span class="l">立即保存登录</span></div>'
      + '<div class="svb-mi danger" data-act="clear"><span class="l">清除所有登录</span></div>';
  };
  sb.menuOpen = function (sub) {
    const box = $(".svb-menu");
    sb.renderMenu(); box.classList.add("on"); $(".svb-cfg").classList.add("on");
    const openSub = function () { if (sub) { const it = box.querySelectorAll(".svb-sub")[sub === "proxy" ? 0 : 1]; if (it) it.classList.add("open"); } };
    openSub();
    sb.api("session/status").then(function (s) {
      sb.saved = s.saved || {};
      if (!box.classList.contains("on")) return;
      const was = Array.prototype.map.call(box.querySelectorAll(".svb-sub"), function (e) { return e.classList.contains("open"); });
      sb.renderMenu();
      box.querySelectorAll(".svb-sub").forEach(function (e, i) { e.classList.toggle("open", !!was[i]); });
    }).catch(function () {});
  };
  sb.menuClose = function () { $(".svb-menu").classList.remove("on"); $(".svb-cfg").classList.remove("on"); };
  sb.toggleSettings = function () { if ($(".svb-menu").classList.contains("on")) sb.menuClose(); else sb.menuOpen(null); };
  sb.menuClick = async function (e) {
    const opt = e.target.closest(".svb-opt"), mi = e.target.closest(".svb-mi");
    if (opt && opt.dataset.px !== undefined) {
      let v = opt.dataset.px;
      if (v === "custom") {
        const u = prompt("自定义代理地址（例如 http://192.168.1.20:7897 或 socks5://IP:端口）", LS.get("sparkVbProxyCustom", "") || "http://");
        if (u === null) return;
        LS.set("sparkVbProxyCustom", u.trim());
        if (!u.trim() || u.trim() === "http://") v = "0";
      }
      LS.set("sparkVbProxyMode", v); sb.renderChip(); sb.menuClose();
      sb.toast("代理：" + (sb.proxyUrl() || "不用代理") + "，之后新打开的网页生效");
      return;
    }
    if (opt && opt.dataset.zoom) { LS.set("sparkVbZoom", opt.dataset.zoom); sb.menuClose(); sb.fit(true); return; }
    if (!mi || e.target.closest(".svb-fly")) return;
    if (mi.classList.contains("svb-sub")) {
      const was = mi.classList.contains("open");
      $(".svb-menu").querySelectorAll(".svb-sub").forEach(function (x) { x.classList.remove("open"); });
      mi.classList.toggle("open", !was);
      return;
    }
    const act = mi.dataset.act; sb.menuClose();
    if (act === "newwin") window.open(sb.url, "_blank", "noopener");
    else if (act === "reconnect") { $("iframe").setAttribute("src", sb.url + "&_=" + Date.now()); sb.fit(true); }
    else if (act === "chrome") { LS.set("sparkVbChrome", sb.chrome() ? "0" : "1"); sb.fit(true); }
    else if (act === "shot") {
      sb.toast("正在截图…", 10000);
      try {
        const r = await sb.api("screenshot");
        if (!r || !r.ok) throw new Error((r && r.error) || "失败");
        const a = document.createElement("a"), t = new Date(), p2 = function (x) { return String(x).padStart(2, "0"); };
        a.href = "data:image/png;base64," + r.png;
        a.download = "spark-b截图-" + t.getFullYear() + p2(t.getMonth() + 1) + p2(t.getDate()) + "-" + p2(t.getHours()) + p2(t.getMinutes()) + p2(t.getSeconds()) + ".png";
        document.body.appendChild(a); a.click(); a.remove();
        sb.toast("截图已保存：" + (r.title || r.url || ""));
      } catch (err) { sb.toast("截图失败（" + err.message + "）"); }
    } else if (act === "save") {
      try { const r = await sb.api("session/save", "POST"); sb.toast("已保存登录：" + ((((r && r.saved) || {}).domains) || []).length + " 个网站"); } catch (err) { sb.toast("保存失败（" + err.message + "）"); }
    } else if (act === "clear") {
      if (!confirm("清除 spark-b 浏览器里保存的所有登录？\n清除后需要重新登录各个网站，模型浏览网页也不会再带登录。")) return;
      try { await sb.api("session/clear", "POST"); sb.saved = null; sb.toast("已清除所有登录"); sb.loadTabs(); } catch (err) { sb.toast("清除失败（" + err.message + "）"); }
    }
  };

  // ---- api ------------------------------------------------------------------------------------------------------
  sb.call = async function (prefix, path, method, keepalive, body) {
    const t = token(), h = t ? { Authorization: "Bearer " + t } : {};
    if (body) h["Content-Type"] = "application/json";
    const r = await fetch(base + prefix + path, { method: method || "GET", keepalive: !!keepalive, headers: h, body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok) { const err = new Error((j && (j.message || j.error)) || "HTTP " + r.status); err.status = r.status; throw err; }
    return j;
  };
  sb.api = function (path, method, keepalive, body) { return sb.call("/vbctl/", path, method, keepalive, body); };
  sb.toast = function (msg, ms) {
    const t = $(".svb-toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(sb.toastT); sb.toastT = setTimeout(function () { t.classList.remove("show"); }, ms || 3500);
  };
  sb.status = function (ok, note) {
    const s = $(".svb-state"); s.classList.toggle("ok", ok); s.querySelector("em").textContent = ok ? "可操作" : "只能看";
    if (note) sb.toast(note, 6000);
  };
  sb.grant = async function () {
    try { const s = await sb.api("control?on=1&minutes=15", "POST"); sb.ctl = s.mode === "control"; sb.status(sb.ctl, sb.ctl ? "" : "没能开启操作"); }
    catch (e) { sb.ctl = false; sb.status(false, "没能开启操作（" + e.message + "），请刷新页面后重试"); }
  };
  sb.keep = async function () {
    if (!d.classList.contains("on")) return;
    try {
      const s = await sb.api("status");
      if (s.mode !== "control" || (s.control_seconds_left || 0) < 420) await sb.grant(); else { sb.ctl = true; sb.status(true); }
      const v = s.view || {}, want = sb.wantView();
      if (v.w !== want.w || v.h !== want.h || !!v.chrome !== want.chrome) sb.fit(true);
    } catch (e) { sb.status(false, "连接浏览器服务失败（" + e.message + "）"); }
  };
  sb.release = function (keepalive) {
    if (!sb.ctl) return;
    sb.ctl = false;
    sb.api("session/save", "POST", keepalive).catch(function () {});
    sb.api("control?on=0", "POST", keepalive).catch(function () {});
  };

  // ---- fit the remote picture to the drawer -------------------------------------------------------------------------
  sb.wantView = function () {
    const r = $(".svb-body").getBoundingClientRect(), z = sb.zoom();
    return { w: Math.round(r.width * z / 2) * 2, h: Math.round(r.height * z / 2) * 2, chrome: sb.chrome() };
  };
  sb.fit = function (now) {
    clearTimeout(sb.fitT);
    sb.fitT = setTimeout(function () {
      if (!d.classList.contains("on")) return;
      const v = sb.wantView(); if (v.w < 100 || v.h < 100) return;
      sb.api("viewport?w=" + v.w + "&h=" + v.h + "&chrome=" + (v.chrome ? 1 : 0), "POST").catch(function (e) { sb.toast("调整画面失败（" + e.message + "）"); });
    }, now ? 50 : 450);
  };

  // ---- tabs / navigation --------------------------------------------------------------------------------------------
  sb.renderTabs = function (data) {
    const all = (data && data.tabs) || [];
    // keep the order tabs were first seen in, new ones at the end (like a normal browser)
    const ids = all.map(function (t) { return t.id; });
    sb.tabOrder = (sb.tabOrder || []).filter(function (id) { return ids.indexOf(id) >= 0; });
    ids.forEach(function (id) { if (sb.tabOrder.indexOf(id) < 0) sb.tabOrder.push(id); });
    all.sort(function (a, b) { return sb.tabOrder.indexOf(a.id) - sb.tabOrder.indexOf(b.id); });
    // the blank page kept so the remote browser never exits is hidden unless it is the one in front
    const blank = function (t) { return !t.url || t.url === "about:blank" || /^chrome:\/\/(newtab|new-tab-page)/.test(t.url); };
    sb.tabsData = all.filter(function (t) { return !blank(t) || t.active; });
    if (!sb.tabsData.length) sb.tabsData = all.slice(-1);
    // hidden blank tabs (left behind by "+" and never used) are closed after 30 s once a real page is open
    const now = Date.now(); sb.blankSince = sb.blankSince || {};
    all.forEach(function (t) { if (blank(t) && !t.active) { if (!sb.blankSince[t.id]) sb.blankSince[t.id] = now; } else delete sb.blankSince[t.id]; });
    if (!sb.opening && sb.ctl && all.some(function (t) { return !blank(t); })) {
      all.forEach(function (t) {
        if (sb.blankSince[t.id] && now - sb.blankSince[t.id] > 30000) { delete sb.blankSince[t.id]; sb.api("tabs/close?id=" + encodeURIComponent(t.id), "POST").catch(function () {}); }
      });
    }
    const list = $(".svb-tablist"); let h = "";
    sb.tabsData.forEach(function (t) {
      const title = t.title && t.title !== t.url ? t.title : (t.url === "about:blank" ? "新标签页" : (t.url || "").replace(/^https?:\/\//, ""));
      h += '<div class="svb-tab' + (t.active ? " act" : "") + '" data-id="' + esc(t.id) + '" title="' + esc(title + "\n" + t.url) + '"><span>' + esc(title) + '</span><button type="button" class="svb-tx" title="关闭标签页">' + ICON.x + "</button></div>";
    });
    list.innerHTML = h || '<div class="svb-tab act"><span>没有打开的网页</span></div>';
    const act = sb.tabsData.filter(function (t) { return t.active; })[0];
    sb.activeId = act ? act.id : null;
    const u = $(".svb-url"); if (document.activeElement !== u) u.value = act && act.url !== "about:blank" ? act.url : "";
  };
  sb.loadTabs = async function () {
    if (!d.classList.contains("on") || document.hidden) return;
    try { sb.renderTabs(await sb.api("tabs")); } catch (e) {}
  };
  sb.tabCmd = async function (cmd, id) {
    try { sb.renderTabs(await sb.api("tabs/" + cmd + "?id=" + encodeURIComponent(id), "POST")); } catch (e) { sb.toast("操作失败（" + e.message + "）"); }
  };
  sb.newTab = async function (url) {
    const px = sb.proxyUrl();
    sb.toast("正在打开 " + (url === "about:blank" ? "新标签页" : url) + (px ? "（代理 " + px.replace(/^\w+:\/\//, "") + "）" : "（不用代理）") + "…", 15000);
    sb.opening = true;
    try {
      if (!sb.ctl) await sb.grant();
      const r = await sb.api("tabs/new?url=" + encodeURIComponent(url) + "&proxy=" + encodeURIComponent(px), "POST");
      if (r && r.id) sb.mine[r.id] = px;
      sb.toast(r && r.ok ? "已打开：" + (r.title || r.url || url) + (r.warning ? "（加载提示：" + r.warning + "）" : "") : "打不开：" + ((r && r.error) || ""), 5000);
    } catch (e) { sb.toast("打不开（" + e.message + "）", 6000); }
    sb.opening = false; sb.blankSince = {};
    sb.loadTabs();
  };
  sb.go = function (text) {
    let u = (text || "").trim(); if (!u) return;
    if (!/^[a-z]+:\/\//i.test(u)) {
      if (/\s/.test(u) || !/\.[a-z]{2,}(\/|$|:)/i.test(u)) u = (sb.proxyUrl() ? "https://www.google.com/search?q=" : "https://www.baidu.com/s?wd=") + encodeURIComponent(u);
      else u = "https://" + u;
    }
    // navigate in place only in a tab this drawer opened with the current proxy setting; otherwise open a new tab
    if (sb.activeId && sb.mine[sb.activeId] === sb.proxyUrl()) {
      sb.api("nav?action=go&url=" + encodeURIComponent(u), "POST").then(function (r) { if (r && r.warning) sb.toast("加载提示：" + r.warning, 5000); sb.loadTabs(); }).catch(function (e) { sb.toast("打不开（" + e.message + "）"); });
    } else sb.newTab(u);
  };
  sb.nav = function (a) { sb.api("nav?action=" + a, "POST").then(function () { setTimeout(sb.loadTabs, 600); }).catch(function (e) { sb.toast("操作失败（" + e.message + "）"); }); };
  sb.typeText = async function (enter) {
    const inp = $(".svb-type input"), t = inp.value;
    if (!t && !enter) return;
    try {
      if (!sb.ctl) await sb.grant();
      const j = await sb.api("session/type", "POST", false, { text: t, enter: !!enter });
      if (j && j.ok) { inp.value = ""; sb.toast("已发送 " + (j.chars || 0) + " 个字" + (enter ? "并回车" : "")); } else sb.toast("发送失败：" + ((j && j.error) || ""));
    } catch (e) { sb.toast("发送失败（" + e.message + "）"); }
  };

  // ---- open / close / layout ------------------------------------------------------------------------------------------
  sb.apply = function () {
    const open = d.classList.contains("on"), narrow = innerWidth < 900;
    const width = narrow ? innerWidth : Math.min(Math.max(380, sb.width), innerWidth - 320);
    d.style.width = width + "px";
    tab.style.right = open ? width + "px" : "0px";
    document.body.style.marginRight = open && !narrow ? width + "px" : "";
    const nb = document.getElementById("spark-vb-navbtn"); if (nb) nb.classList.toggle("svb-active", open);
    sb.ensureButton();
  };
  sb.open = function () {
    if ($("iframe").getAttribute("src") !== sb.url) $("iframe").setAttribute("src", sb.url);
    d.classList.add("on"); sb.apply(); sb.renderChip(); sb.grant(); sb.fit(true); sb.loadTabs();
  };
  sb.close = function () { d.classList.remove("on"); sb.menuClose(); sb.apply(); sb.release(false); };
  sb.toggle = function () { if (d.classList.contains("on")) sb.close(); else sb.open(); };

  // ---- media mode button (生图 / H3) ---------------------------------------------------------------------------------
  sb.mode = { mode: null, busy: false, msg: "" };
  sb.renderMode = function () {
    const b = document.getElementById("spark-vb-modebtn"); if (!b) return;
    const m = sb.mode;
    b.className = m.busy ? "m-busy" : (m.mode === "h3" ? "m-h3" : "m-comfy");
    b.textContent = m.busy ? "切换中…" : (m.mode === "h3" ? "H3" : (m.mode === "comfy" ? "生图" : "B ?"));
    b.title = (m.msg || "") + (m.busy ? "" : "\n点击切换：生图模式（FLUX 生图/改图 + Wan 视频） ↔ H3 模式（有声视频）");
  };
  sb.loadMode = async function () {
    if (document.hidden || sb.mode.busy || !token()) return;
    try { const s = await sb.call("/mediactl/", "status"); sb.mode.mode = s.mode; sb.mode.msg = s.message || ""; } catch (e) { sb.mode.msg = "读取 spark-b 模式失败（" + e.message + "）"; }
    sb.renderMode();
  };
  sb.switchMode = async function () {
    if (sb.mode.busy) return;
    const to = sb.mode.mode === "h3" ? "comfy" : "h3";
    const q = to === "h3" ? "切换到 H3 模式（有声视频）？\n切换期间生图、改图和 Wan 视频会暂停；H3 闲置 10 分钟后会自动切回生图模式。"
                          : "切回生图模式？\nH3 有声视频会停止（正在跑的任务要先完成）。";
    if (!confirm(q)) return;
    sb.mode.busy = true; sb.renderMode();
    try {
      const r = await sb.call("/mediactl/", "mode?to=" + to, "POST");
      sb.mode.mode = r.mode || to; sb.mode.msg = "已切到" + (to === "h3" ? " H3 模式" : "生图模式") + (r.took_s ? "（用时 " + r.took_s + " 秒）" : "");
    } catch (e) { alert("切换失败：" + e.message); }
    sb.mode.busy = false; await sb.loadMode();
  };

  // top-bar buttons next to Open WebUI's "Controls" button; right-edge tab where there is no chat top bar
  sb.ensureButton = function () {
    const logged = !!token();
    const nav = document.querySelector("nav");
    const ctlBtn = nav && nav.querySelector('button[aria-label="Controls"]');
    const group = ctlBtn ? ctlBtn.closest("div.flex-none") : (nav && nav.querySelector("div.flex-none.items-center"));
    let nb = document.getElementById("spark-vb-navbtn"), mb = document.getElementById("spark-vb-modebtn");
    if (group && logged) {
      if (!nb || !group.contains(nb)) {
        if (nb) nb.remove();
        nb = document.createElement("button"); nb.id = "spark-vb-navbtn"; nb.type = "button";
        nb.className = "flex size-6 cursor-pointer items-center justify-center rounded-lg text-gray-500 transition hover:bg-gray-50/40 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-800/40 dark:hover:text-gray-200";
        nb.title = "spark-b 浏览器"; nb.setAttribute("aria-label", "spark-b 浏览器"); nb.innerHTML = CFG.globe;
        nb.onclick = function (e) { e.preventDefault(); e.stopPropagation(); sb.toggle(); };
        let anchor = null;
        if (ctlBtn) { anchor = ctlBtn; while (anchor.parentElement && anchor.parentElement !== group) anchor = anchor.parentElement; }
        if (anchor && anchor.parentElement === group) group.insertBefore(nb, anchor); else group.appendChild(nb);
      }
      if (!mb || !group.contains(mb)) {
        if (mb) mb.remove();
        mb = document.createElement("button"); mb.id = "spark-vb-modebtn"; mb.type = "button";
        mb.onclick = function (e) { e.preventDefault(); e.stopPropagation(); sb.switchMode(); };
        group.insertBefore(mb, nb);
        sb.renderMode(); if (sb.mode.mode === null) sb.loadMode();
      }
      nb.classList.toggle("svb-active", d.classList.contains("on"));
      tab.style.display = "none";
    } else {
      if (nb && !(group && group.contains(nb))) nb.remove();
      if (mb && !(group && group.contains(mb))) mb.remove();
      tab.style.display = logged && !(d.classList.contains("on") && innerWidth < 900) ? "flex" : "none";
    }
  };

  // ---- wiring ---------------------------------------------------------------------------------------------------------
  tab.onclick = sb.toggle;
  $(".svb-x").onclick = sb.close;
  $(".svb-cfg").onclick = function (e) { e.stopPropagation(); sb.toggleSettings(); };
  $(".svb-px").onclick = function (e) { e.stopPropagation(); sb.menuOpen("proxy"); };
  $(".svb-menu").addEventListener("click", function (e) { e.stopPropagation(); sb.menuClick(e); });
  d.addEventListener("click", function (e) { if (!e.target.closest(".svb-menu") && !e.target.closest(".svb-cfg") && !e.target.closest(".svb-px")) sb.menuClose(); });
  $(".svb-new").onclick = function () { sb.newTab("about:blank"); setTimeout(function () { $(".svb-url").focus(); }, 300); };
  $(".svb-back").onclick = function () { sb.nav("back"); };
  $(".svb-fwd").onclick = function () { sb.nav("forward"); };
  $(".svb-reload").onclick = function () { sb.nav("reload"); };
  $(".svb-url").addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); sb.go(e.target.value); e.target.blur(); } });
  $(".svb-url").addEventListener("focus", function (e) { e.target.select(); });
  $(".svb-zh").onclick = function () { const r = $(".svb-type"), on = !r.classList.contains("on"); r.classList.toggle("on", on); $(".svb-zh").classList.toggle("on", on); if (on) r.querySelector("input").focus(); sb.fit(); };
  $(".svb-type").addEventListener("submit", function (e) { e.preventDefault(); sb.typeText(false); });
  $(".svb-enter").onclick = function () { sb.typeText(true); };
  $(".svb-tablist").addEventListener("click", function (e) {
    const t = e.target.closest(".svb-tab"); if (!t || !t.dataset.id) return;
    if (e.target.closest(".svb-tx")) sb.tabCmd("close", t.dataset.id); else sb.tabCmd("activate", t.dataset.id);
  });
  sb.timer = setInterval(sb.keep, 30000);
  sb.tabTimer = setInterval(sb.loadTabs, 2500);
  sb.modeTimer = setInterval(sb.loadMode, 60000);
  const g = $(".svb-grip");
  g.addEventListener("pointerdown", function (e) {
    e.preventDefault(); g.setPointerCapture(e.pointerId); d.classList.add("drag");
    const mv = function (ev) { sb.width = innerWidth - ev.clientX; sb.apply(); };
    const up = function () {
      g.removeEventListener("pointermove", mv); g.removeEventListener("pointerup", up); d.classList.remove("drag");
      LS.set("sparkVbWidth", String(sb.width)); sb.fit();
    };
    g.addEventListener("pointermove", mv); g.addEventListener("pointerup", up);
  });
  window.addEventListener("resize", function () { sb.apply(); sb.fit(); });
  window.addEventListener("pagehide", function () { if (d.classList.contains("on")) sb.release(true); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) { sb.loadMode(); sb.loadTabs(); } });
  let queued = false;
  sb.observer = new MutationObserver(function () {
    if (queued) return; queued = true;
    requestAnimationFrame(function () { queued = false; try { sb.ensureButton(); } catch (e) {} });
  });
  sb.observer.observe(document.body, { childList: true, subtree: true });
  sb.renderChip();
  sb.ensureButton();
  return sb;
}))(CFG);
  if (CFG.action === "close") { sb.close(); return "closed"; }
  sb.open();
  return "opened " + sb.url;
} catch (e) { return "error: " + e; }
"""

PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>spark-b 浏览器</title>
<style>
body{margin:0;font:13px/1.4 system-ui,sans-serif;background:#111;color:#ddd}
.bar{padding:6px 10px;background:#1d2433;display:flex;gap:14px;align-items:center;flex-wrap:wrap}
.bar a{color:#8cf}.tag{padding:1px 8px;border-radius:9px;background:__TAGBG__;color:#fff}
iframe{width:100%;height:__H__px;border:0;display:block;background:#000}
</style></head>
<body>
<div class="bar"><b>spark-b 浏览器</b><span class="tag">__MODE__</span><span>__NOTE__</span><a id="open" target="_blank" rel="noopener">新标签页打开（大窗口）</a></div>
<iframe id="v" allow="clipboard-read; clipboard-write; fullscreen"></iframe>
<script>
(function () {
  // srcdoc iframes inherit Open WebUI's base URL, so the viewer follows whatever host the user reached Open WebUI by
  var host = "__FALLBACK__";
  try { var u = new URL(document.baseURI); if (/^https?:$/.test(u.protocol) && u.hostname) host = u.hostname; } catch (e) {}
  try {
    var ao = location.ancestorOrigins;
    if (ao && ao.length) { var o = new URL(ao[ao.length - 1]); if (o.hostname) host = o.hostname; }
  } catch (e) {}
  var src = "http://" + host + ":__PORT__/novnc/vnc.html?__QUERY__";
  document.getElementById("v").src = src;
  document.getElementById("open").href = src;
})();
</script>
</body></html>"""


class Tools:
    class Valves(BaseModel):
        api: str = Field("http://192.168.100.2:6081", description="spark-b 浏览器控制 API（CX7）")
        gateway_port: int = Field(6080, description="spark-a 上 Caddy 网关端口（/novnc/ 转发到 B）")
        fallback_host: str = Field("10.0.0.11", description="取不到用户访问主机名时的备用地址")
        default_where: str = Field("右侧面板", description="浏览器窗口默认显示位置：右侧面板（页面右侧抽屉）或 对话内")
        login_proxy: str = Field("http://192.168.100.1:7890", description="登录会话窗口的网页代理（按窗口设置，B 本身不存代理）；2026-11-20 起默认 A 的代理")
        height: int = Field(620)

    def __init__(self):
        self.valves = self.Valves()

    async def _api(self, method, path):
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15), trust_env=False) as s:
            async with s.request(method, self.valves.api + path) as r:
                return await r.json(content_type=None)

    def _page(self, host, control, left):
        q = "autoconnect=1&reconnect=1&reconnect_delay=2000&resize=scale&show_dot=1&path=novnc/websockify&view_only=" + ("0" if control else "1")
        note = f"可以直接点击、输入（约 {max(1, (left + 59) // 60)} 分钟后自动恢复只看）" if control else "只看：画面实时同步，不能点击"
        return (PAGE.replace("__TAGBG__", "#c0392b" if control else "#2c7a4b").replace("__MODE__", "可控模式" if control else "只看模式")
                .replace("__NOTE__", note).replace("__H__", str(self.valves.height)).replace("__FALLBACK__", host)
                .replace("__PORT__", str(self.valves.gateway_port)).replace("__QUERY__", q))

    def _host(self, request):
        try:
            h = request.headers.get("x-forwarded-host") or request.headers.get("host") or ""
            h = h.split(",")[0].strip().rsplit(":", 1)[0] if h and not h.startswith("[") else h
            if h and h not in ("localhost", "127.0.0.1", "open-webui"):
                return h
        except Exception:
            pass
        return self.valves.fallback_host

    def _drawer_js(self, host, control, left, action="open"):
        q = "autoconnect=1&reconnect=1&reconnect_delay=2000&resize=scale&show_dot=1&path=novnc/websockify"
        cfg = {"port": self.valves.gateway_port, "query": q, "fallback": host, "proxy": self.valves.login_proxy, "proxies": PROXIES, "globe": GLOBE, "action": action}
        return DRAWER_JS.replace("__CFG__", json.dumps(cfg, ensure_ascii=False))

    async def _show(self, where, st, emitter, request, event_call=None):
        """Returns (inline, panel). The panel is a drawer opened by script in the user's page (content-injected
        Artifacts blocks are dropped in native function-calling mode); if that fails, fall back to an inline embed."""
        control = st.get("mode") == "control"
        left = st.get("control_seconds_left", 0)
        w = str(where or self.valves.default_where)
        inline = not any(k in w for k in ("面板", "右侧", "panel", "artifact", "抽屉")) or any(k in w for k in ("都", "both", "两"))
        panel = any(k in w for k in ("面板", "右侧", "panel", "artifact", "抽屉", "都", "both", "两"))
        if panel:
            ok = False
            if event_call:
                try:
                    res = await asyncio.wait_for(event_call({"type": "execute", "data": {"code": self._drawer_js(self._host(request), control, left)}}), 12)
                    ok = str(res or "").startswith("opened")
                except Exception:
                    ok = False
            if not ok:
                panel, inline = False, True
        if inline and emitter:
            await emitter({"type": "embeds", "data": {"embeds": [self._page(self._host(request), control, left)]}})
        return inline, panel

    async def show_browser_window(self, where: str = "", __event_emitter__=None, __event_call__=None, __request__=None) -> str:
        """
        显示 spark-b 浏览器的实时画面（noVNC），让用户看到网页浏览/自动操作的过程，或自己在里面点击、登录。用户说“打开浏览器窗口”、“让我看看浏览器”、“显示浏览器画面”时调用（用户也可以自己点页面右上角的浏览器按钮）。
        :param where: 显示位置：右侧面板（默认）、对话内、都要；用户没指定就留空
        """
        try:
            st = await self._api("GET", "/status")
        except Exception as e:
            return f"[浏览器窗口] spark-b 浏览器服务连不上（{type(e).__name__}）。请如实告诉用户。"
        inline, panel = await self._show(where, st, __event_emitter__, __request__, __event_call__)
        warn = "" if st.get("vnc") == "active" else "注意：B 上的画面服务（Xvfb/x11vnc）还没运行，窗口会显示连接失败。"
        loc = "、".join([x for x, on in (("对话内", inline), ("页面右侧", panel)) if on])
        mode = "可以直接点击操作" if panel else ("可控模式" if st.get("mode") == "control" else "只看模式")
        tip = "抽屉顶部有地址栏，输入网址回车即可打开（登录会自动保存）；右上角的浏览器按钮可以随时收起/展开。" if panel else ""
        fb = "（右侧抽屉没能打开：用户可能不在这个对话页面，已改为在对话内显示。）" if not panel and "对话" not in str(where or self.valves.default_where) else ""
        return f"[浏览器窗口] 已在{loc}显示 spark-b 浏览器画面（{mode}）。{tip}{fb}{warn}不要说无法显示。"

    async def set_browser_control(self, on: bool, minutes: int = 15, __event_emitter__=None, __event_call__=None, __request__=None) -> str:
        """
        切换 spark-b 浏览器窗口的可控模式。用户需要亲自在浏览器里点击/输入（例如手动过验证码、登录）并要求“打开可控模式/让我来操作”时用 on=true；用户说“恢复只看/关闭控制”时用 on=false。可控模式到时自动恢复只看。
        :param on: true=可控（用户可以点击、输入）；false=只看
        :param minutes: 可控模式持续分钟数（1~60，默认 15）
        """
        try:
            st = await self._api("POST", f"/control?on={1 if on else 0}&minutes={int(minutes)}")
        except Exception as e:
            return f"[浏览器控制] 切换失败，spark-b 浏览器服务连不上（{type(e).__name__}）。"
        await self._show("", st, __event_emitter__, __request__, __event_call__)
        if st.get("mode") == "control":
            return (f"[浏览器控制] 已开启可控模式，{max(1, (st.get('control_seconds_left', 0) + 59) // 60)} 分钟后自动恢复只看；右侧的浏览器窗口可以直接点击输入，"
                    f"大窗口操作请点“新窗口打开”。x11vnc 返回：{st.get('x11vnc')}")
        return f"[浏览器控制] 已恢复只看模式。x11vnc 返回：{st.get('x11vnc')}"

    async def open_login_page(self, url: str, __event_emitter__=None, __event_call__=None, __request__=None) -> str:
        """
        让用户亲自登录某个网站：在 spark-b 的浏览器里打开登录页，并开启 15 分钟可控模式，用户在对话里的窗口中自己输入账号密码、过验证码。登录状态会自动保存，之后 browse 和浏览器自动操作都会带着这个登录。用户说“我要登录 xx”“打开 xx 让我登录”时调用。
        :param url: 要登录的网站地址（登录页或首页），例如 https://www.zhihu.com/signin
        """
        from urllib.parse import quote

        if not url.startswith(("http://", "https://")):
            url = "https://" + url.strip()
        try:
            opened = await self._api("POST", f"/session/open?url={quote(url, safe='')}&proxy={quote(self.valves.login_proxy, safe='')}")
            st = await self._api("POST", "/control?on=1&minutes=15")
        except Exception as e:
            return f"[登录] spark-b 浏览器服务连不上（{type(e).__name__}）。请如实告诉用户。"
        if not opened.get("ok"):
            return f"[登录] 打不开登录页：{opened.get('error')}"
        await self._show("", st, __event_emitter__, __request__, __event_call__)
        warn = f"（页面加载提示：{opened['warning']}）" if opened.get("warning") else ""
        return (f"[登录] 已在 spark-b 浏览器里打开 {opened.get('url')}{warn}，并开启了 15 分钟可控模式。请告诉用户：在右侧的浏览器窗口里自己输入账号密码、完成验证码"
                f"（窗口小可以点“新窗口打开”）；登录状态每 30 秒自动保存，登录完成后说“登录好了”即可。不要替用户输入任何密码。")

    async def save_login(self) -> str:
        """
        保存用户刚才在 spark-b 浏览器里的登录状态（cookie），并列出已保存登录的网站。用户说“登录好了”“保存登录”“看看保存了哪些登录”时调用。
        """
        try:
            r = await self._api("POST", "/session/save")
            s = await self._api("GET", "/session/status")
        except Exception as e:
            return f"[登录] spark-b 浏览器服务连不上（{type(e).__name__}）。"
        saved = (s.get("saved") or {})
        doms = "、".join(saved.get("domains") or []) or "（无）"
        await self._api("POST", "/control?on=0")
        return f"[登录] 已保存登录状态：{saved.get('cookies', 0)} 个 cookie，涉及网站：{doms}。浏览器窗口已恢复只看模式；之后打开这些网站会自动带着登录。"

    async def clear_login(self) -> str:
        """
        清除 spark-b 浏览器里保存的所有登录状态（cookie）。用户说“清除登录”“退出所有登录”时调用。
        """
        try:
            await self._api("POST", "/session/clear")
        except Exception as e:
            return f"[登录] spark-b 浏览器服务连不上（{type(e).__name__}）。"
        return "[登录] 已清除保存的所有登录状态。"
