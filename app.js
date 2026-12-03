/* app.js – uživatelské rozhraní mobilní aplikace Recepty.
 *  Pohledy (adresa za #):  #/  katalog · #/r/<soubor>  detail · #/r/<soubor>/vareni  režim vaření
 *                          #/r/<soubor>/upravit  úprava · #/nastaveni
 *  Tlačítko / gesto Zpět na Androidu zavírá panely a vrací se mezi pohledy (History API).
 */
"use strict";
const APP_VERSION = "2026-12-03";
const CFG = Object.assign({CLIENT_ID: "", FOLDER_NAME: "26_13_Recepty", SCOPE: "https://www.googleapis.com/auth/drive"}, window.RECEPTY_CONFIG || {});
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const LS = {
  get(k, d){ try{ const v = localStorage.getItem("rm_" + k); return v === null ? d : JSON.parse(v); }catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem("rm_" + k, JSON.stringify(v)); }catch(e){} },
};
const isDevHost = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const mdHtml = s => inlineMd(esc(s)).replace(/⚠️[^<]*/g, x => `<span class="warn">${x}</span>`);
const fileBase = name => name.replace(/\.md$/i, "");

/* ===================== stav ===================== */
const S = {
  recipes: [], byName: new Map(), photos: {}, loaded: false,
  q: sessionStorage.getItem("rm_q") || "",
  active: new Set(LS.get("active", [])),
  mode: Object.assign({in: "or", between: "and"}, LS.get("filterMode", {})),
  sort: LS.get("sort", "az"), layout: LS.get("layout", "list"), fs: LS.get("fs", 1),
  syncing: false, lastSync: LS.get("lastSync", null), done: new Map(),
};
let store = null;

function makeStore(){
  const mode = LS.get("mode", isDevHost && !CFG.CLIENT_ID ? "local" : "drive");
  store = mode === "local" && isDevHost ? new LocalStore("../../") : new DriveStore(CFG);
  if(store.kind === "drive" && CFG.CLIENT_ID) store.loadGis().catch(() => {});
}

/* ===================== drobnosti UI ===================== */
function toast(text, {err = false, ms = 3200, action} = {}){
  const d = document.createElement("div"); d.className = err ? "err" : ""; d.textContent = text;
  if(action){ const b = document.createElement("button"); b.textContent = action.label; b.onclick = () => { d.remove(); action.fn(); }; d.appendChild(b); ms = Math.max(ms, 8000); }
  $("#toast").appendChild(d); setTimeout(() => d.remove(), ms);
}
function status(text = "", off = false){ const s = $("#bStatus"); s.textContent = text; s.classList.toggle("off", off); }
function busy(text){
  const b = document.createElement("div"); b.className = "busy"; b.innerHTML = `<div>${esc(text)}</div>`; document.body.appendChild(b);
  return {set: t => b.firstChild.textContent = t, done: () => b.remove()};
}
function errMsg(e){ return (e && e.message) || String(e); }
function handleErr(e, what = ""){
  console.error(e);
  if(e instanceof AuthError) toast((what ? what + ": " : "") + errMsg(e), {err: true, action: {label: "Přihlásit", fn: () => login().then(() => sync())}});
  else toast((what ? what + ": " : "") + errMsg(e), {err: true, ms: 6000});
}
function applyFont(){ document.documentElement.style.fontSize = (16 * S.fs).toFixed(1) + "px"; }

/* ---------- panel zespodu (filtry, dialogy) – Zpět ho zavře ---------- */
const Sheet = {
  open: false, onClose: null,
  show(html, onClose){
    if(this.open){ const prev = this.onClose; this.onClose = null; prev && prev(); }   // předchozí panel = zrušeno
    const sh = $("#sheet"); sh.innerHTML = html; sh.classList.remove("hidden"); $("#scrim").classList.remove("hidden");
    if(!this.open) history.pushState({sheet: 1}, ""); this.open = true; this.onClose = onClose || null;
    return sh;
  },
  /** fromPop = zavřeno gestem Zpět. Jinak se vrátí položka historie a onClose proběhne až po návratu. */
  close(fromPop){
    if(!this.open) return; this.open = false;
    $("#sheet").classList.add("hidden"); $("#scrim").classList.add("hidden"); $("#sheet").innerHTML = "";
    const cb = this.onClose; this.onClose = null;
    if(fromPop){ cb && cb(); return; }
    afterPop = cb; ignorePop = true; history.back();
  },
};
/** Dialog s tlačítky → Promise s indexem tlačítka (nebo -1 při zavření). */
function ask(title, text, buttons){
  return new Promise(res => {
    let choice = -1;
    const sh = Sheet.show(`<div class="sh"><b>${esc(title)}</b></div><div class="sb ask"><div>${text}</div>
      <div class="btns">${buttons.map((b, i) => `<button class="btn ${i === 0 ? "primary" : ""}" data-i="${i}">${esc(b)}</button>`).join("")}</div></div>`, () => res(choice));
    $$("[data-i]", sh).forEach(b => b.onclick = () => { choice = +b.dataset.i; Sheet.close(); });
  });
}

/* ===================== data a synchronizace ===================== */
function setRecipes(recs){
  S.recipes = recs.map(rec => { let r; try{ r = parseRecipeM(rec.text); }catch(e){ r = parseRecipeM(""); r.title = rec.name; } return {...rec, r}; });
  S.byName = new Map(S.recipes.map(x => [fileBase(x.name), x]));
  S.loaded = true;
}
async function loadCache(){
  if(!store.ns) return;
  setRecipes(await Cache.allRecipes(store.ns));
  S.photos = (await Cache.get(store.ns + "|photos")) || {};
}
async function login(){
  if(store.kind !== "drive") return;
  await store.signIn();
  toast("Přihlášeno" + (store.user ? ": " + store.user : ""));
  route();
}
/** Stáhne seznam receptů a změněné soubory; fotky (náhledy) dotahuje na pozadí. */
async function sync({quiet = false} = {}){
  if(S.syncing || !store.ready) return;
  if(!navigator.onLine){ if(!quiet) toast("Jsi offline – zobrazuji uložené recepty.", {err: true}); return; }
  if(!store.hasToken()){ if(!quiet) toast("Pro načtení z Disku se přihlas.", {action: {label: "Přihlásit", fn: () => login().then(() => sync())}}); return; }
  S.syncing = true; $("#bSync").classList.add("spin"); status("Načítám…");
  try{
    const ns = store.ns, files = await store.listRecipes();
    const cached = new Map((await Cache.allRecipes(ns)).map(c => [c.name, c]));
    const todo = files.filter(f => { const c = cached.get(f.name); return !c || !f.md5 || c.md5 !== f.md5; });
    let n = 0;
    const errs = await pool(todo, 6, async f => {
      const text = await store.readText(f);
      await Cache.putRecipe(ns, {name: f.name, id: f.id, md5: f.md5, modifiedTime: f.modifiedTime, mimeType: f.mimeType, text});
      if(todo.length > 3) status(`Stahuji ${++n}/${todo.length}`);
    });
    const names = new Set(files.map(f => f.name));
    for(const name of cached.keys()) if(!names.has(name)) await Cache.forgetRecipe(ns, name);
    S.photos = await store.listPhotos(); await Cache.set(ns + "|photos", S.photos);
    await loadCache();
    S.lastSync = new Date().toISOString(); LS.set("lastSync", S.lastSync);
    status(""); if(errs.length) toast(`${errs.length} receptů se nepodařilo načíst`, {err: true});
    else if(!quiet && todo.length) toast(`Aktualizováno ${todo.length} receptů`);
    if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    rerenderData();
    prefetchThumbs();
  }catch(e){ status(""); handleErr(e, "Načtení z Disku"); }
  finally{ S.syncing = false; $("#bSync").classList.remove("spin"); }
}

/* ---------- fotky: náhled (t, 480 px) pro katalog, větší (f, 1600 px) pro detail ---------- */
const urlMem = new Map();
function photoMeta(src){ const m = String(src).match(/^foto\/([^/]+)$/); return m ? S.photos[m[1]] : null; }
async function photoUrl(src, size){
  const key = size + "|" + src; if(urlMem.has(key)) return urlMem.get(key);
  const p = photoMeta(src); if(!p) return "";
  const ns = store.ns, hit = await Cache.getPhoto(ns, size, src).catch(() => null);
  if(hit && hit.ver === p.ver && hit.blob){ const u = URL.createObjectURL(hit.blob); urlMem.set(key, u); return u; }
  if(!navigator.onLine || !store.hasToken()) return hit && hit.blob ? URL.createObjectURL(hit.blob) : "";
  try{
    const blob = await resizeImage(await store.photoBlob(p), size === "t" ? 480 : 1600, size === "t" ? 0.78 : 0.85);
    await Cache.putPhoto(ns, size, src, {ver: p.ver, blob});
    const u = URL.createObjectURL(blob); urlMem.set(key, u); return u;
  }catch(e){ if(e instanceof AuthError) throw e; return ""; }
}
let thumbsRunning = false;
async function prefetchThumbs(){
  if(thumbsRunning) return; thumbsRunning = true;
  try{ await pool(S.recipes.filter(x => x.r.foto[0]).map(x => x.r.foto[0].src), 4, async src => { const u = await photoUrl(src, "t"); if(u) $$(`img[data-src="${CSS.escape(src)}"]`).forEach(i => i.src = u); }); }
  catch(e){} finally{ thumbsRunning = false; }
}
const thumbObs = new IntersectionObserver(ents => ents.forEach(e => {
  if(!e.isIntersecting) return; const img = e.target; thumbObs.unobserve(img);
  photoUrl(img.dataset.src, "t").then(u => { if(u) img.src = u; }).catch(() => {});
}), {rootMargin: "400px"});

/* ===================== směrování ===================== */
let ignorePop = false, afterPop = null, leaveGuard = null, cookCleanup = null;
function go(hash, replace = false){
  if(location.hash === hash) return route();
  if(replace) history.replaceState(history.state, "", hash); else history.pushState({app: 1}, "", hash);
  route();
}
window.addEventListener("popstate", async () => {
  if(ignorePop){ ignorePop = false; const f = afterPop; afterPop = null; f && f(); return; }
  if(Sheet.open){ Sheet.close(true); return; }
  if(leaveGuard){
    const g = leaveGuard; leaveGuard = null;
    if(!(await g())){ history.pushState({app: 1}, "", g.hash); leaveGuard = g; return; }
  }
  route();
});
function parseHash(){
  const h = decodeURIComponent(location.hash.replace(/^#\/?/, "")).split("/");
  if(h[0] === "r" && h[1]) return {view: h[2] === "vareni" ? "cook" : h[2] === "upravit" ? "edit" : "detail", name: h[1]};
  if(h[0] === "nastaveni") return {view: "settings"};
  return {view: "catalog"};
}
function setBar(title, {back = false, sync = true, settings = true} = {}){
  $("#bTitle").textContent = title; $("#bBack").classList.toggle("hidden", !back);
  $("#bSync").classList.toggle("hidden", !sync); $("#bSet").classList.toggle("hidden", !settings);
}
function setDock(html){ $("#dock").innerHTML = html || ""; document.body.classList.toggle("nodock", !html); }
function route(){
  if(cookCleanup){ cookCleanup(); cookCleanup = null; }
  leaveGuard = null; document.body.classList.remove("cooking");
  const p = parseHash();
  if(S.view === "catalog" && p.view !== "catalog") S.catScroll = window.scrollY;   // po návratu z detailu stejné místo
  S.view = p.view;
  if(p.view === "settings") return viewSettings();
  if(!store.ready) return viewWelcome();
  if(p.view === "catalog") return viewCatalog();
  const rec = S.byName.get(p.name);
  if(!rec){ if(!S.loaded) return; toast("Recept nenalezen: " + p.name, {err: true}); return go("#/", true); }
  if(p.view === "detail") return viewDetail(rec);
  if(p.view === "cook") return viewCook(rec);
  if(p.view === "edit") return viewEdit(rec);
}
function rerenderData(){
  const p = parseHash();
  if(p.view === "catalog") viewCatalog(true);
  else if(p.view === "detail" || p.view === "settings") route();
}
function backTo(fallback){ if(history.state && history.state.app && history.length > 1) history.back(); else go(fallback, true); }

/* ===================== úvod (nevybraná složka) ===================== */
function viewWelcome(){
  setBar("Recepty", {sync: false}); setDock("");
  const needId = store.kind === "drive" && !CFG.CLIENT_ID;
  $("#view").innerHTML = `<div class="empty"><div class="big">🍲</div>
    <h2>Rodinné recepty</h2>
    ${needId ? `<p>Aplikace ještě není propojená s Google Diskem – v <b>config.js</b> chybí CLIENT_ID (viz návod k nastavení).</p>`
      : `<p>Recepty se čtou ze složky <b>${esc(CFG.FOLDER_NAME)}</b> na tvém Google Disku. Přístup má jen ten, komu je složka nasdílená.</p>
         <button class="btn primary" id="wGo">${store.hasToken() ? "Vybrat složku s recepty" : "Přihlásit se Googlem"}</button>`}
    ${isDevHost ? `<p class="small" style="margin-top:24px">Vývoj na tomto počítači: <button class="btn sm" id="wLocal">Lokální soubory</button></p>` : ""}
  </div>`;
  const w = $("#wGo");
  if(w) w.onclick = async () => {
    try{ if(!store.hasToken()) await store.signIn(); await chooseFolder(); }catch(e){ handleErr(e); }
  };
  const l = $("#wLocal"); if(l) l.onclick = () => { LS.set("mode", "local"); makeStore(); start(); };
}
/** Najde složku s recepty podle názvu; když je jich víc, nechá vybrat. */
async function chooseFolder(name = CFG.FOLDER_NAME){
  const b = busy("Hledám složku „" + name + "“…");
  let list;
  try{ list = await store.findFolders(name); }finally{ b.done(); }
  if(!list.length){ toast(`Složku „${name}“ nevidím. Je nasdílená tomuto účtu Google?`, {err: true, ms: 7000}); return; }
  let pick = list[0];
  if(list.length > 1){
    const i = await ask("Která složka?", `Nalezeno ${list.length} složek „${esc(name)}“:`, list.map(f => f.where || f.id));
    if(i < 0) return; pick = list[i];
  }
  const b2 = busy("Otevírám složku…");
  try{ await store.useFolder(pick); }catch(e){ b2.done(); return handleErr(e); }
  b2.done(); await loadCache(); go("#/", true); sync();
}

/* ===================== katalog ===================== */
function filtered(){
  const list = S.recipes.filter(x => recipeMatches(x.r, S.q, S.active, S.mode));
  if(S.sort === "new") list.sort((a, b) => String(b.r.meta.datum || "").localeCompare(String(a.r.meta.datum || "")) || a.r.title.localeCompare(b.r.title, "cs"));
  else list.sort((a, b) => a.r.title.localeCompare(b.r.title, "cs"));
  return list;
}
function tagLabel(t){ const g = TAG_GROUPS.find(([p]) => t.startsWith(p)); return g ? t.slice(g[0].length) : t; }
function viewCatalog(keepDock){
  setBar("Recepty");
  const v = $("#view");
  v.innerHTML = `<div class="active-tags chips row" id="kAct"></div>
    <div class="kinfo"><span id="kCount"></span><span class="sp"></span>
      <select id="kSort" aria-label="Řazení"><option value="az">A–Z</option><option value="new">nejnovější</option></select>
      <button class="btn sm" id="kLay" aria-label="Zobrazení">${S.layout === "grid" ? "☰" : "▦"}</button></div>
    <ul class="cards ${S.layout}" id="kCards"></ul>`;
  if(!keepDock || !$("#kQ")){
    setDock(`<input class="search" id="kQ" type="search" placeholder="Hledat recept, surovinu…" enterkeyhint="search" autocomplete="off" aria-label="Hledat">
      <button class="btn fbtn" id="kF">Filtry<b id="kFn" class="hidden"></b></button>`);
    const q = $("#kQ"); q.value = S.q;
    let t; q.oninput = () => { clearTimeout(t); t = setTimeout(() => { S.q = q.value; sessionStorage.setItem("rm_q", S.q); drawCards(); }, 120); };
    q.onkeydown = e => { if(e.key === "Enter") q.blur(); };
    $("#kF").onclick = openFilters;
  }
  $("#kSort").value = S.sort; $("#kSort").onchange = e => { S.sort = e.target.value; LS.set("sort", S.sort); drawCards(); };
  $("#kLay").onclick = () => { S.layout = S.layout === "grid" ? "list" : "grid"; LS.set("layout", S.layout); viewCatalog(true); };
  drawCards();
  if(!keepDock) window.scrollTo(0, S.catScroll || 0);
}
function drawCards(){
  const host = $("#kCards"); if(!host) return;
  const list = filtered();
  $("#kCount").textContent = S.recipes.length ? `${list.length} z ${S.recipes.length}` : "";
  const fn = $("#kFn"); if(fn){ fn.textContent = S.active.size; fn.classList.toggle("hidden", !S.active.size); }
  $("#kAct").innerHTML = [...S.active].map(t => `<button class="chip ${tagClass(t)}" data-t="${esc(t)}">#${esc(tagLabel(t))}<span class="x">×</span></button>`).join("");
  $$("#kAct .chip").forEach(c => c.onclick = () => { S.active.delete(c.dataset.t); LS.set("active", [...S.active]); drawCards(); });
  if(!S.recipes.length){
    host.innerHTML = `<li class="empty"><div class="big">📭</div>${store.hasToken() ? "Zatím žádné recepty – načítám z Disku…" : "Recepty ještě nejsou v telefonu."}
      ${store.hasToken() ? "" : `<br><button class="btn primary" id="kLogin">Přihlásit a načíst</button>`}</li>`;
    const b = $("#kLogin"); if(b) b.onclick = () => login().then(() => sync()).catch(e => handleErr(e));
    return;
  }
  if(!list.length){ host.innerHTML = `<li class="empty"><div class="big">🔍</div>Nic nenalezeno.${S.active.size ? `<br><button class="btn" id="kClr">Zrušit filtry</button>` : ""}</li>`;
    const c = $("#kClr"); if(c) c.onclick = () => { S.active.clear(); LS.set("active", []); drawCards(); }; return; }
  host.innerHTML = list.map(x => {
    const r = x.r, m = r.meta, src = r.foto[0] && r.foto[0].src;
    const sub = [m.celkem && "⏱ " + m.celkem, m.kcal_porce && +m.kcal_porce ? m.kcal_porce + " kcal" : ""].filter(Boolean).join(" · ");
    const mini = recTags(r).filter(t => /^(typ_|dieta_)/.test(t)).slice(0, 3);
    return `<li class="card" data-n="${esc(fileBase(x.name))}">
      ${src && photoMeta(src) ? `<img class="th" data-src="${esc(src)}" alt="">` : `<div class="th none">🍽</div>`}
      <div class="tx"><h3>${esc(r.title || x.name)}</h3><div class="sub">${esc(sub)}</div>
      <div class="mini">${mini.map(t => `<span class="chip ${tagClass(t)}">${esc(tagLabel(t))}</span>`).join("")}</div></div></li>`;
  }).join("");
  $$("img[data-src]", host).forEach(i => thumbObs.observe(i));
  $$(".card", host).forEach(c => c.onclick = () => go("#/r/" + encodeURIComponent(c.dataset.n)));
}
function openFilters(){
  const all = new Map();
  S.recipes.forEach(x => recTags(x.r).forEach(t => all.set(t, (all.get(t) || 0) + 1)));
  const expanded = new Set();
  const groupHtml = () => TAG_GROUPS.map(([p, name]) => {
    const ts = [...all.keys()].filter(t => t.startsWith(p)).sort((a, b) => (all.get(b) - all.get(a)) || a.localeCompare(b, "cs"));
    if(!ts.length) return "";
    const lim = expanded.has(p) ? ts.length : 14, show = ts.filter((t, i) => i < lim || S.active.has(t));
    return `<h4>${esc(name)}</h4><div class="chips">${show.map(t => `<button class="chip sel ${tagClass(t)} ${S.active.has(t) ? "on" : ""}" data-t="${esc(t)}">${esc(tagLabel(t))}<span class="n">${all.get(t)}</span></button>`).join("")}
      ${ts.length > lim ? `<button class="more" data-p="${p}">další (${ts.length - lim})…</button>` : ""}</div>`;
  }).join("");
  const sh = Sheet.show(`<div class="sh"><b>Filtry</b><button class="btn sm" id="fX" aria-label="Zavřít">✕</button></div>
    <div class="sb"><h4>Ve skupině</h4><div class="seg" data-k="in"><button data-v="or">stačí jeden tag</button><button data-v="and">všechny tagy</button></div>
      <h4>Mezi skupinami</h4><div class="seg" data-k="between"><button data-v="and">všechny skupiny</button><button data-v="or">stačí jedna</button></div>
      <div id="fG"></div></div>
    <div class="sf"><button class="btn" id="fClr">Zrušit vše</button><button class="btn primary flex" id="fShow"></button></div>`, () => drawCards());
  const upd = () => {
    $$(".seg", sh).forEach(s => $$("button", s).forEach(b => b.classList.toggle("on", S.mode[s.dataset.k] === b.dataset.v)));
    $("#fG", sh).innerHTML = groupHtml();
    $$("#fG .chip", sh).forEach(c => c.onclick = () => { const t = c.dataset.t; S.active.has(t) ? S.active.delete(t) : S.active.add(t); LS.set("active", [...S.active]); c.classList.toggle("on"); count(); });
    $$("#fG .more", sh).forEach(b => b.onclick = () => { expanded.add(b.dataset.p); upd(); });
    count();
  };
  const count = () => { $("#fShow", sh).textContent = `Zobrazit ${S.recipes.filter(x => recipeMatches(x.r, S.q, S.active, S.mode)).length}`; };
  $$(".seg button", sh).forEach(b => b.onclick = () => { S.mode[b.parentElement.dataset.k] = b.dataset.v; LS.set("filterMode", S.mode); upd(); });
  $("#fClr", sh).onclick = () => { S.active.clear(); LS.set("active", []); upd(); };
  $("#fShow", sh).onclick = () => Sheet.close(); $("#fX", sh).onclick = () => Sheet.close();
  upd();
}

/* ===================== detail ===================== */
function ingRows(r, {tick = true} = {}){
  const done = S.done.get(r.meta.id || r.title) || new Set();
  let prev, html = "";
  for(const it of ingCodes(structuredClone(r))){
    const p = ingParts(it.text), grp = prev !== undefined && it.step !== prev; prev = it.step;
    html += `<div class="row ${grp ? "grp" : ""} ${done.has(it.code + it.text) ? "done" : ""}" data-k="${esc(it.code + it.text)}">
      <span class="code">${esc(it.code)}</span><span class="q1">${esc(p.orig)}</span><span class="q2">${esc(p.met)}</span><span class="nm">${p.name}</span>
      ${p.alts ? `<div class="alts">${p.alts}</div>` : ""}</div>`;
  }
  return html ? `<div class="ing" data-tick="${tick ? 1 : 0}">${html}</div>` : `<p class="muted">Bez surovin.</p>`;
}
function bindTicks(host, r){
  const key = r.meta.id || r.title;
  $$(".ing .row", host).forEach(row => row.onclick = () => {
    const set = S.done.get(key) || new Set(); S.done.set(key, set);
    const k = row.dataset.k; set.has(k) ? set.delete(k) : set.add(k); row.classList.toggle("done");
  });
}
function noteHtml(s){
  if(!s || !s.trim()) return "";
  return `<div class="note">${s.split("\n").filter(l => l.trim()).map(l => `<p>${mdHtml(l.replace(/^\s*>\s?/, ""))}</p>`).join("")}</div>`;
}
async function viewDetail(rec){
  const r = rec.r, m = r.meta, name = fileBase(rec.name);
  setBar(r.title || name, {back: true});
  setDock(`<button class="btn primary flex" id="dCook">🍳 Vařit</button>${store.canWrite ? `<button class="btn flex" id="dEdit">✏️ Upravit</button>` : ""}`);
  const meta = [["👥", m.porce], ["🔪", m.priprava && "příprava " + m.priprava], ["🔥", m.peceni], ["⏱", m.celkem && "celkem " + m.celkem]].filter(x => x[1]);
  const nut = m.kcal_porce && +m.kcal_porce ? `<div class="nut"><div><b>${esc(m.kcal_porce)}</b>kcal</div><div><b>${esc(m.bilkoviny_porce || "–")} g</b>bílkoviny</div>
      <div><b>${esc(m.sacharidy_porce || "–")} g</b>sacharidy</div><div><b>${esc(m.tuky_porce || "–")} g</b>tuky</div></div>
      <div class="small muted">na porci${m.vyziva_pozn ? " · " + esc(m.vyziva_pozn) : ""}</div>` : "";
  const remote = String(m.foto_url || "").split(/\s+/).filter(u => /^https:\/\//.test(u));
  const steps = r.postup.filter(s => s.trim());
  let link = esc(m.zdroj || "");
  try{ const u = new URL(m.zdroj); if(/^https?:$/.test(u.protocol)) link = `<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer">${esc(u.hostname.replace(/^www\./, ""))}</a>`; }catch(e){}
  $("#view").innerHTML = `<article class="det">
    <div class="gal" id="dGal">${r.foto.length || remote.length ? r.foto.map((f, i) => `<img data-i="${i}" alt="${esc(f.alt)}">`).join("") + remote.map(u => `<img src="${esc(u)}" referrerpolicy="no-referrer" alt="">`).join("")
      : `<div class="ph">${mdHtml(r.fotoNote || "bez fotky")}</div>`}</div>
    ${r.foto.length + remote.length > 1 ? `<div class="galdots">${[...r.foto, ...remote].map((x, i) => `<i class="${i ? "" : "on"}"></i>`).join("")}</div>` : ""}
    <div class="pad">
      <h1>${esc(r.title)}</h1>${r.orig && r.orig !== r.title ? `<div class="orig">${esc(r.orig)}</div>` : ""}
      ${noteHtml(r.intro)}
      ${meta.length ? `<div class="meta">${meta.map(x => `<span>${x[0]} ${esc(x[1])}</span>`).join("")}</div>` : ""}
      ${nut}
      <h2>Suroviny <span class="hint">klepnutím odškrtneš</span></h2>${noteHtml(r.notes && r.notes.suroviny)}${ingRows(r)}
      <h2>Postup</h2>${noteHtml(r.notes && r.notes.postup)}
      ${steps.length ? `<ol class="steps">${steps.map((s, i) => { const c = stepCodes(r, i + 1); return `<li>${mdHtml(s)}${c ? ` <span class="sc">${esc(c)}</span>` : ""}</li>`; }).join("")}</ol>` : ""}
      ${r.tipy.some(s => s.trim()) || (r.notes && r.notes.tipy) ? `<h2>Tipy</h2>${noteHtml(r.notes && r.notes.tipy)}<ul class="tips">${r.tipy.filter(s => s.trim()).map(s => `<li>${mdHtml(s)}</li>`).join("")}</ul>` : ""}
      ${r.extra.map(e => `<h2>${esc(e.name)}</h2><div class="extra"><pre>${esc(e.lines.join("\n").trim())}</pre></div>`).join("")}
      <div class="chips" style="margin-top:18px">${recTags(r).map(t => `<span class="chip ${tagClass(t)}">#${esc(t)}</span>`).join("")}</div>
      <div class="src">Zdroj: ${link || "–"}${m.autor ? " · " + esc(m.autor) : ""}<br>${esc(rec.name)} · ${esc(m.stav || "")} ${esc(m.datum || "")}</div>
    </div></article>`;
  window.scrollTo(0, 0);
  bindTicks($("#view"), r);
  $("#dCook").onclick = () => go(`#/r/${encodeURIComponent(name)}/vareni`);
  const ed = $("#dEdit"); if(ed) ed.onclick = () => go(`#/r/${encodeURIComponent(name)}/upravit`);
  const gal = $("#dGal");
  gal.onscroll = () => { const i = Math.round(gal.scrollLeft / gal.clientWidth); $$(".galdots i").forEach((d, j) => d.classList.toggle("on", i === j)); };
  for(const img of $$("img[data-i]", gal)){
    const f = r.foto[+img.dataset.i];
    photoUrl(f.src, "t").then(u => { if(u && !img.src) img.src = u; }).catch(() => {});
    photoUrl(f.src, "f").then(u => { if(u) img.src = u; }).catch(() => {});
  }
}

/* ===================== režim vaření ===================== */
async function viewCook(rec){
  const r = rec.r, name = fileBase(rec.name), steps = r.postup.filter(s => s.trim());
  const codes = ingCodes(structuredClone(r)), key = r.meta.id || r.title;
  const pages = steps.length + 2;            // 0 = suroviny, 1..n kroky, n+1 = hotovo
  let i = Math.min(+sessionStorage.getItem("rm_cook_" + name) || 0, pages - 1);
  document.body.classList.add("cooking"); setDock("");
  const v = $("#view");
  v.innerHTML = `<div class="cook"><div class="ck-top"><button class="btn sm" id="cX" aria-label="Zavřít">✕</button><span class="t" id="cT"></span><span class="wl" id="cWl"></span></div>
    <div class="ck-prog"><i id="cP"></i></div><div class="ck-body" id="cB"></div>
    <div class="ck-nav"><button class="btn" id="cPrev">◀ Zpět</button><button class="btn primary" id="cNext">Další ▶</button></div></div>`;
  const ingLi = list => `<ul class="ck-ings">${list.map(x => { const p = ingParts(x.text); const q = [p.orig, p.met].filter(Boolean).join(" / ");
    const done = (S.done.get(key) || new Set()).has(x.code + x.text);
    return `<li class="${done ? "done" : ""}" data-k="${esc(x.code + x.text)}">${q ? `<span class="q">${esc(q)}</span>` : ""}<span>${p.name}${p.alts ? `<br><span class="small">${p.alts}</span>` : ""}</span></li>`; }).join("")}</ul>`;
  const draw = () => {
    sessionStorage.setItem("rm_cook_" + name, i);
    $("#cP").style.width = (100 * i / (pages - 1)) + "%";
    const b = $("#cB");
    if(i === 0){ $("#cT").textContent = "Suroviny"; b.innerHTML = `<h3>${esc(r.title)}</h3>${noteHtml(r.intro)}${ingLi(codes)}`; }
    else if(i <= steps.length){
      $("#cT").textContent = `Krok ${i} / ${steps.length}`;
      const mine = codes.filter(x => x.step === i);
      b.innerHTML = `<div class="ck-step">${mdHtml(steps[i - 1])}</div>${mine.length ? `<h3>Suroviny ke kroku</h3>${ingLi(mine)}` : ""}`;
    } else { $("#cT").textContent = "Hotovo"; b.innerHTML = `<div class="ck-step">🎉 Dobrou chuť!</div>${r.tipy.some(s => s.trim()) ? `<h3>Tipy</h3><ul class="tips">${r.tipy.filter(s => s.trim()).map(s => `<li>${mdHtml(s)}</li>`).join("")}</ul>` : ""}`; }
    b.scrollTop = 0;
    $("#cPrev").disabled = i === 0; $("#cNext").textContent = i === pages - 1 ? "Zavřít" : "Další ▶";
    $$(".ck-ings li", b).forEach(li => li.onclick = () => { const set = S.done.get(key) || new Set(); S.done.set(key, set); const k = li.dataset.k; set.has(k) ? set.delete(k) : set.add(k); li.classList.toggle("done"); });
  };
  const close = () => backTo(`#/r/${encodeURIComponent(name)}`);
  $("#cPrev").onclick = () => { if(i > 0){ i--; draw(); } };
  $("#cNext").onclick = () => { if(i < pages - 1){ i++; draw(); } else { sessionStorage.removeItem("rm_cook_" + name); close(); } };
  $("#cX").onclick = close;
  // přejetí prstem doleva / doprava
  let sx = 0, sy = 0, st = 0;
  const body = $("#cB");
  body.addEventListener("touchstart", e => { const t = e.touches[0]; sx = t.clientX; sy = t.clientY; st = Date.now(); }, {passive: true});
  body.addEventListener("touchend", e => {
    const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
    if(Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy) && Date.now() - st < 800){ if(dx < 0 && i < pages - 1){ i++; draw(); } else if(dx > 0 && i > 0){ i--; draw(); } }
  }, {passive: true});
  // displej nezhasne (Wake Lock)
  let lock = null, alive = true;
  const getLock = async () => {
    try{ if("wakeLock" in navigator && document.visibilityState === "visible"){ lock = await navigator.wakeLock.request("screen"); $("#cWl").textContent = "🔆 displej nezhasne";
      lock.addEventListener("release", () => { if(alive) $("#cWl").textContent = ""; }); } else if(!("wakeLock" in navigator)) $("#cWl").textContent = ""; }
    catch(e){ $("#cWl").textContent = ""; }
  };
  const onVis = () => { if(document.visibilityState === "visible" && alive) getLock(); };
  document.addEventListener("visibilitychange", onVis);
  getLock();
  cookCleanup = () => { alive = false; document.removeEventListener("visibilitychange", onVis); try{ lock && lock.release(); }catch(e){} document.body.classList.remove("cooking"); };
  draw();
}

/* ===================== úprava receptu ===================== */
const META_FORM = [["porce", "Porce"], ["priprava", "Příprava"], ["peceni", "Pečení"], ["celkem", "Celkem"]];
const NUT_FORM = [["kcal_porce", "kcal"], ["bilkoviny_porce", "bílk. g"], ["sacharidy_porce", "sach. g"], ["tuky_porce", "tuky g"]];
async function viewEdit(rec){
  const name = fileBase(rec.name);
  if(!store.canWrite){ toast("Složka je nasdílená jen pro čtení – úpravy nejdou uložit.", {err: true}); return go(`#/r/${encodeURIComponent(name)}`, true); }
  const crlf = usesCRLF(rec.text), baseText = serializeRecipeM(structuredClone(rec.r));
  let cur = structuredClone(rec.r), newPhotos = [];        // newPhotos: {tmp, blob, url, uploaded}
  const draft = await Cache.getDraft(store.ns, rec.name).catch(() => null);
  if(draft && draft.r){
    const when = new Date(draft.t).toLocaleString("cs-CZ", {dateStyle: "short", timeStyle: "short"});
    const changed = draft.base !== rec.md5;
    const i = await ask("Rozpracovaná úprava", `Máš neuloženou úpravu z ${esc(when)}.${changed ? `<br><b class="warn">⚠️ Recept se mezitím na Disku změnil</b> – po pokračování zkontroluj, že nepřepíšeš cizí změny.` : ""}`, ["Pokračovat v úpravě", "Zahodit a začít znovu"]);
    if(i === 0){ cur = draft.r; newPhotos = (draft.newPhotos || []).map(p => ({...p, url: URL.createObjectURL(p.blob)})); }
    else if(i === 1) await Cache.dropDraft(store.ns, rec.name).catch(() => {});
    else return go(`#/r/${encodeURIComponent(name)}`, true);
  }
  setBar("Úprava: " + (cur.title || name), {back: true, sync: false, settings: false});
  setDock(`<button class="btn flex" id="eCancel">Zrušit</button><button class="btn primary flex" id="eSave">💾 Uložit</button>`);
  const v = $("#view");
  const ordering = {suroviny: false, postup: false, tipy: false};
  const allTags = [...new Set(S.recipes.flatMap(x => x.r.tags))].sort((a, b) => a.localeCompare(b, "cs"));

  /** Kopie k uložení: prázdné kroky se vyřadí a suroviny přečíslují (kódy musí ukazovat na správný krok). */
  const prepared = () => {
    const c = structuredClone(cur);
    for(let i = c.postup.length - 1; i >= 0; i--){
      if(String(c.postup[i]).trim()) continue;
      const n = i + 1;
      c.suroviny.forEach(x => { if(x.step === n) x.step = Math.max(1, n - 1); else if(x.step > n) x.step--; });
      c.postup.splice(i, 1);
    }
    return c;
  };
  const textOut = () => { const c = prepared(); c.meta.datum = today(); return withEol(serializeRecipeM(c), crlf); };
  const isDirty = () => newPhotos.length > 0 || serializeRecipeM(prepared()) !== baseText;
  let dT;
  const touch = () => { clearTimeout(dT); dT = setTimeout(() => {
    if(isDirty()) Cache.putDraft(store.ns, rec.name, {r: cur, base: rec.md5, t: Date.now(), newPhotos: newPhotos.map(p => ({tmp: p.tmp, blob: p.blob, uploaded: p.uploaded || null}))}).catch(() => {});
  }, 700); };
  const grow = ta => { if(!CSS.supports("field-sizing", "content")){ ta.style.height = "auto"; ta.style.height = ta.scrollHeight + 2 + "px"; } };

  function render(){
    const sc = window.scrollY;
    // suroviny stabilně podle kroku (jako ingCodes), prázdné nové řádky zůstávají
    cur.suroviny = cur.suroviny.map((x, i) => ({x, i})).sort((a, b) => ((a.x.step ?? 1e9) - (b.x.step ?? 1e9)) || (a.i - b.i)).map(o => o.x);
    const cnt = {}, codes = cur.suroviny.map(x => ({code: !x.text.trim() ? "nová" : x.step ? `${x.step}.${cnt[x.step] = (cnt[x.step] || 0) + 1}` : "bez kroku"}));
    const m = cur.meta;
    const fld = (k, label, type = "text", mode = "") => `<div><label for="f_${k}">${label}</label><input id="f_${k}" type="${type}" ${mode ? `inputmode="${mode}"` : ""} data-meta="${k}" value="${esc(m[k] || "")}"></div>`;
    const sec = (key, title) => `<h2>${title}<span class="sp"></span>${cur[key].length > 1 ? `<button class="btn sm" data-ord="${key}">${ordering[key] ? "Hotovo" : "↕ Pořadí"}</button>` : ""}</h2>
      ${cur.notes && cur.notes[key] ? `<label>Poznámka v sekci</label><textarea data-note="${key}" rows="1">${esc(cur.notes[key])}</textarea>` : ""}`;
    const acts = (key, i) => `<div class="acts"><button data-mv="${key}:${i}:-1" aria-label="Nahoru">↑</button><button data-mv="${key}:${i}:1" aria-label="Dolů">↓</button><button class="del" data-del="${key}:${i}" aria-label="Odebrat">✕</button></div>`;
    v.innerHTML = `<div class="ed">
      <label for="f_title">Název</label><textarea id="f_title" rows="1" data-k="title">${esc(cur.title)}</textarea>
      <label for="f_orig">Původní název</label><textarea id="f_orig" rows="1" data-k="orig">${esc(cur.orig)}</textarea>
      <label for="f_intro">Poznámka pod názvem (např. „&gt; ⚠️ ověřit: …“)</label><textarea id="f_intro" rows="1" data-k="intro">${esc(cur.intro || "")}</textarea>
      <div class="g2">${META_FORM.map(([k, l]) => fld(k, l)).join("")}</div>
      <div class="g4">${NUT_FORM.map(([k, l]) => fld(k, l, "text", "decimal")).join("")}</div>
      ${fld("vyziva_pozn", "Poznámka k výživě")}
      <div class="g2">${fld("zdroj", "Zdroj (odkaz)", "url")}${fld("autor", "Autor")}</div>
      <div class="ro">id: ${esc(m.id || name)} · stav: ${esc(m.stav || "")} · datum: ${esc(m.datum || "")} (při uložení dnešní)</div>

      <h2>Tagy</h2>
      <div class="chips">${cur.tags.map((t, i) => `<button class="chip ${tagClass(t)}" data-tdel="${i}">#${esc(t)}<span class="x">×</span></button>`).join("") || `<span class="muted small">bez tagů</span>`}</div>
      <div class="tagadd"><input id="tAdd" list="tList" type="text" placeholder="přidat tag, např. dieta_bezlepku" autocapitalize="none" autocomplete="off">
        <button class="btn sm" id="tAddB">Přidat</button></div>
      <datalist id="tList">${allTags.filter(t => !cur.tags.includes(t)).map(t => `<option value="${esc(t)}">`).join("")}</datalist>

      ${sec("suroviny", "Suroviny")}
      <div class="${ordering.suroviny ? "ordering" : ""}">${cur.suroviny.map((x, i) => `<div class="erow">
        <div><input class="stp" type="number" inputmode="numeric" min="1" data-step="${i}" value="${x.step ?? ""}" aria-label="Krok"><div class="codehint">${esc(codes[i].code)}</div></div>
        <textarea rows="1" data-ing="${i}">${esc(x.text)}</textarea>${acts("suroviny", i)}</div>`).join("")}</div>
      <button class="add" data-add="suroviny">+ Surovina</button>
      <p class="small muted">Číslo = krok postupu, ve kterém se surovina použije (kód 3.1, 3.2… se dopočítá). Množství: „původní míra / váha surovina“, alternativa „… / bez lepku: …“.</p>

      ${sec("postup", "Postup")}
      <div class="${ordering.postup ? "ordering" : ""}">${cur.postup.map((s, i) => `<div class="erow"><span class="num">${i + 1}</span>
        <textarea rows="1" data-stepx="${i}">${esc(s)}</textarea>${acts("postup", i)}</div>`).join("")}</div>
      <button class="add" data-add="postup">+ Krok</button>

      ${sec("tipy", "Tipy")}
      <div class="${ordering.tipy ? "ordering" : ""}">${cur.tipy.map((s, i) => `<div class="erow"><span class="num">•</span>
        <textarea rows="1" data-tip="${i}">${esc(s)}</textarea>${acts("tipy", i)}</div>`).join("")}</div>
      <button class="add" data-add="tipy">+ Tip</button>

      <h2>Fotky <span class="hint small muted">první = výsledek</span></h2>
      <div class="photos">${cur.foto.map((f, i) => `<div class="p"><img data-pi="${i}" alt="${esc(f.alt)}"><span class="lbl">${i === 0 ? "výsledek" : i + 1}${f.src.startsWith("new:") ? " · nová" : ""}</span>
        <div class="pa"><button data-pm="${i}:-1" aria-label="Dopředu">◀</button><button class="del" data-pdel="${i}" aria-label="Odebrat z receptu">✕</button><button data-pm="${i}:1" aria-label="Dozadu">▶</button></div></div>`).join("")}</div>
      <div class="prow"><label class="btn">📷 Vyfotit<input type="file" accept="image/*" capture="environment" id="pCam"></label>
        <label class="btn">🖼 Z galerie<input type="file" accept="image/*" multiple id="pGal"></label></div>
      <p class="small muted">Fotka se zmenší na max. 1600 px a nahraje se do 07_final/foto až při uložení. Odebrání fotky ji jen vyřadí z receptu, soubor na Disku zůstane.</p>
      ${cur.extra.length ? `<p class="small muted">Další sekce (${cur.extra.map(e => esc(e.name)).join(", ")}) se zachovají beze změny – upravit je jde na PC.</p>` : ""}
    </div>`;
    bind(); window.scrollTo(0, sc);
  }
  function bind(){
    $$("textarea", v).forEach(grow);
    $$("[data-k]", v).forEach(el => el.oninput = () => { cur[el.dataset.k] = el.value; grow(el); touch(); });
    $$("[data-meta]", v).forEach(el => el.oninput = () => { cur.meta[el.dataset.meta] = el.value; touch(); });
    $$("[data-note]", v).forEach(el => el.oninput = () => { cur.notes[el.dataset.note] = el.value; grow(el); touch(); });
    $$("[data-ing]", v).forEach(el => el.oninput = () => { cur.suroviny[+el.dataset.ing].text = el.value; grow(el); touch(); });
    $$("[data-stepx]", v).forEach(el => el.oninput = () => { cur.postup[+el.dataset.stepx] = el.value; grow(el); touch(); });
    $$("[data-tip]", v).forEach(el => el.oninput = () => { cur.tipy[+el.dataset.tip] = el.value; grow(el); touch(); });
    $$("[data-step]", v).forEach(el => el.onchange = () => { const n = parseInt(el.value, 10); cur.suroviny[+el.dataset.step].step = n > 0 ? n : null; touch(); render(); });
    $$("[data-ord]", v).forEach(b => b.onclick = () => { ordering[b.dataset.ord] = !ordering[b.dataset.ord]; render(); });
    $$("[data-mv]", v).forEach(b => b.onclick = () => { const [k, i, d] = b.dataset.mv.split(":"); move(k, +i, +d); });
    $$("[data-del]", v).forEach(b => b.onclick = () => { const [k, i] = b.dataset.del.split(":"); remove(k, +i); });
    $$("[data-add]", v).forEach(b => b.onclick = () => add(b.dataset.add));
    $$("[data-tdel]", v).forEach(b => b.onclick = () => { cur.tags.splice(+b.dataset.tdel, 1); touch(); render(); });
    const addTag = () => {
      const t = normTag($("#tAdd").value); if(!t) return;
      if(!tagValid(t)){ toast("Tag musí mít prefix, např. typ_dezert, sur_banan, dieta_bezlepku.", {err: true}); return; }
      if(!tagKnownPrefix(t)) toast("Neznámý prefix – skupiny: " + TAG_GROUPS.map(g => g[0]).join(" "), {ms: 5000});
      if(!cur.tags.includes(t)) cur.tags.push(t); touch(); render(); $("#tAdd").focus();
    };
    $("#tAddB").onclick = addTag; $("#tAdd").onkeydown = e => { if(e.key === "Enter"){ e.preventDefault(); addTag(); } };
    $$("[data-pm]", v).forEach(b => b.onclick = () => { const [i, d] = b.dataset.pm.split(":").map(Number), j = i + d; if(j < 0 || j >= cur.foto.length) return; [cur.foto[i], cur.foto[j]] = [cur.foto[j], cur.foto[i]]; touch(); render(); });
    $$("[data-pdel]", v).forEach(b => b.onclick = () => { const f = cur.foto.splice(+b.dataset.pdel, 1)[0]; if(f && f.src.startsWith("new:")) newPhotos = newPhotos.filter(p => p.tmp !== f.src); touch(); render(); });
    for(const img of $$("img[data-pi]", v)){
      const f = cur.foto[+img.dataset.pi];
      if(f.src.startsWith("new:")){ const p = newPhotos.find(p => p.tmp === f.src); if(p) img.src = p.url; }
      else photoUrl(f.src, "t").then(u => { if(u) img.src = u; }).catch(() => {});
    }
    const onFiles = async inp => {
      const files = [...inp.files]; inp.value = ""; if(!files.length) return;
      const b = busy("Zpracovávám fotku…");
      try{
        for(const file of files){
          const blob = await resizeImage(file, 1600, 0.85), tmp = "new:" + Date.now() + Math.random().toString(36).slice(2, 6);
          newPhotos.push({tmp, blob, url: URL.createObjectURL(blob)});
          cur.foto.push({alt: cur.foto.length ? "Postup " + cur.foto.length : "Výsledek", src: tmp});
        }
      }catch(e){ toast("Fotku se nepodařilo načíst: " + errMsg(e), {err: true}); }
      finally{ b.done(); }
      touch(); render();
    };
    $("#pCam").onchange = e => onFiles(e.target); $("#pGal").onchange = e => onFiles(e.target);
  }
  /** Posun kroku postupu přečísluje i suroviny, které na kroky odkazují. */
  function move(k, i, d){
    const arr = cur[k], j = i + d; if(j < 0 || j >= arr.length) return;
    if(k === "postup"){ const a = i + 1, b = j + 1; cur.suroviny.forEach(x => { if(x.step === a) x.step = b; else if(x.step === b) x.step = a; }); }
    [arr[i], arr[j]] = [arr[j], arr[i]]; touch(); render();
  }
  async function remove(k, i){
    if(k === "postup"){
      const n = i + 1, used = cur.suroviny.filter(x => x.step === n).length;
      if(used){ const a = await ask("Odebrat krok " + n + "?", `Ke kroku patří ${used} surovin(y) – přesunou se ke kroku ${Math.max(1, n - 1)}.`, ["Odebrat krok", "Ponechat"]); if(a !== 0) return; }
      cur.suroviny.forEach(x => { if(x.step === n) x.step = Math.max(1, n - 1); else if(x.step > n) x.step--; });
    }
    cur[k].splice(i, 1); touch(); render();
  }
  function add(k){
    if(k === "suroviny"){ const last = cur.suroviny[cur.suroviny.length - 1]; cur.suroviny.push({step: last ? last.step : 1, text: ""}); }
    else cur[k].push("");
    render();
    const tas = $$(k === "suroviny" ? "[data-ing]" : k === "postup" ? "[data-stepx]" : "[data-tip]", v); const ta = tas[tas.length - 1];
    if(ta){ ta.focus(); ta.scrollIntoView({block: "center"}); }
  }

  async function save(){
    if(store.kind === "drive" && !store.hasToken()){
      try{ await store.signIn(); }catch(e){ return handleErr(e, "Přihlášení"); }       // hned po kliknutí (okno Google)
    }
    if(!String(cur.title || "").trim()) return toast("Recept musí mít název.", {err: true});
    if(!isDirty()){ toast("Žádná změna k uložení."); return; }
    const out = textOut();
    if(store.kind === "local"){
      Sheet.show(`<div class="sh"><b>Náhled uložení (lokální režim)</b><button class="btn sm" id="xX">✕</button></div>
        <div class="sb"><p class="small">V lokálním režimu se nic neukládá. Na Disk by se do 07_final/${esc(rec.name)} zapsal tento text:</p><pre>${esc(out)}</pre></div>`);
      $("#xX").onclick = () => Sheet.close(); return;
    }
    if(!navigator.onLine) return toast("Jsi offline – uložení počká, až budeš online (úprava zůstává rozpracovaná).", {err: true, ms: 6000});
    const ok = await ask("Uložit změny?", `„${esc(cur.title)}“ se přepíše v <b>07_final</b>. Stávající verze se předtím zkopíruje do <b>08_kos</b>.`, ["Uložit", "Zpět k úpravám"]);
    if(ok !== 0) return;
    let b = busy("Ukládám…"), force = false;
    try{
      try{ await store.checkConflict(rec); }
      catch(e){
        if(!(e instanceof ConflictError)) throw e;
        b.done();
        const c = await ask("Recept se mezitím změnil", `Na Disku je novější verze (změna z PC nebo od Clauda, ${esc(new Date(e.current.modifiedTime).toLocaleString("cs-CZ"))}).
          <br>Uložením tvé verze se ta novější zkopíruje do 08_kos (neztratí se).`, ["Přesto uložit moji verzi", "Zahodit moje úpravy", "Zpět k úpravám"]);
        if(c === 1){ await Cache.dropDraft(store.ns, rec.name).catch(() => {}); leaveGuard = null; await sync({quiet: true}); return go(`#/r/${encodeURIComponent(name)}`, true); }
        if(c !== 0) return;
        force = true; b = busy("Ukládám…");
      }
      // 1) nové fotky → 07_final/foto/<id>_NN.jpg
      for(const p of newPhotos){
        if(!p.uploaded){
          const pname = await store.nextPhotoName(name), up = await store.uploadPhoto(pname, p.blob);
          p.uploaded = up.name; S.photos[up.name] = {id: up.id, ver: up.ver};
          await Cache.putPhoto(store.ns, "f", "foto/" + up.name, {ver: up.ver, blob: p.blob}).catch(() => {});
          await Cache.putPhoto(store.ns, "t", "foto/" + up.name, {ver: up.ver, blob: await resizeImage(p.blob, 480, 0.78)}).catch(() => {});
        }
        cur.foto.forEach(f => { if(f.src === p.tmp) f.src = "foto/" + p.uploaded; });
      }
      if(newPhotos.length) Cache.set(store.ns + "|photos", S.photos).catch(() => {});
      // 2) text receptu (záloha staré verze do 08_kos + přepis)
      const text = textOut();
      const res = await store.saveRecipe(rec, text, {force});
      await Cache.putRecipe(store.ns, {...res.file, text});
      await Cache.dropDraft(store.ns, rec.name).catch(() => {});
      newPhotos = []; leaveGuard = null;
      await loadCache();
      toast(`Uloženo ✓ Původní verze: 08_kos/${res.backup}`, {ms: 5000});
      go(`#/r/${encodeURIComponent(name)}`, true);
    }catch(e){ handleErr(e, "Uložení"); touch(); }
    finally{ b.done(); }
  }

  $("#eSave").onclick = save;
  $("#eCancel").onclick = async () => { if(!(await guard())) return; leaveGuard = null; backTo(`#/r/${encodeURIComponent(name)}`); };
  const guard = async () => {
    if(!isDirty()) { Cache.dropDraft(store.ns, rec.name).catch(() => {}); return true; }
    const i = await ask("Odejít bez uložení?", "Úprava zůstane rozpracovaná v telefonu – při dalším otevření úprav ji můžeš dokončit.", ["Odejít", "Zůstat"]);
    return i === 0;
  };
  guard.hash = location.hash; leaveGuard = guard;
  render(); window.scrollTo(0, 0);
}

/* ===================== nastavení ===================== */
function viewSettings(){
  setBar("Nastavení", {back: true, settings: false});
  setDock("");
  const d = store.kind === "drive";
  const last = S.lastSync ? new Date(S.lastSync).toLocaleString("cs-CZ", {dateStyle: "short", timeStyle: "short"}) : "nikdy";
  $("#view").innerHTML = `<div class="set">
    ${d ? `<section><h2>Účet Google</h2>
      ${!CFG.CLIENT_ID ? `<p class="warn">V config.js chybí CLIENT_ID – přihlášení zatím nefunguje (viz návod k nastavení).</p>` :
        store.hasToken() ? `<p>Přihlášen: <b>${esc(store.user || "účet Google")}</b></p><div class="btns"><button class="btn" id="sOut">Odhlásit</button></div>`
        : `<p>${store.user ? "Naposledy: " + esc(store.user) + " – " : ""}nepřihlášen (recepty v telefonu lze číst i tak).</p><div class="btns"><button class="btn primary" id="sIn">Přihlásit se</button></div>`}
    </section>
    <section><h2>Složka s recepty</h2>
      <p>${store.ids ? `<b>${esc(store.ids.rootName)}</b><br><span class="small muted">${esc(store.ids.where || "")}${store.ids.canEdit === false ? " · jen pro čtení" : ""}</span>` : "nevybrána"}</p>
      <input type="text" id="sName" value="${esc(store.ids ? store.ids.rootName : CFG.FOLDER_NAME)}" aria-label="Název složky">
      <div class="btns"><button class="btn" id="sFind">Najít a použít složku</button></div>
      <p class="small muted">Musí obsahovat 07_final (recepty a foto) a 08_kos (zálohy). Pro zkoušky lze vybrat testovací kopii.</p>
    </section>` : ""}
    <section><h2>Synchronizace</h2>
      <p>Zdroj: <b>${esc(store.label)}</b> · receptů v telefonu: <b>${S.recipes.length}</b><br><span class="small muted">naposledy načteno: ${esc(last)}</span></p>
      <div class="btns"><button class="btn" id="sSync">⟳ Obnovit z Disku</button></div>
    </section>
    <section><h2>Zobrazení</h2>
      <p>Velikost písma: <b>${Math.round(S.fs * 100)} %</b></p>
      <div class="btns"><button class="btn" id="sFm">A−</button><button class="btn" id="sFp">A+</button><button class="btn" id="sF0">100 %</button></div>
    </section>
    <section id="sInst" class="hidden"><h2>Instalace</h2><p>Přidá aplikaci Recepty na plochu telefonu.</p><div class="btns"><button class="btn primary" id="sInstB">Nainstalovat</button></div></section>
    ${isDevHost ? `<section><h2>Vývoj (jen na tomto počítači)</h2><p>Režim dat: <b>${d ? "Google Disk" : "lokální soubory"}</b></p>
      <div class="btns"><button class="btn" id="sMode">Přepnout na ${d ? "lokální soubory" : "Google Disk"}</button></div></section>` : ""}
    <section><h2>O aplikaci</h2>
      <p class="small">Recepty ${esc(APP_VERSION)} · data jen na tvém Google Disku (07_final, zálohy v 08_kos), v telefonu offline kopie pro čtení. Aplikace nic nemaže.</p></section>
  </div>`;
  const on = (id, fn) => { const el = $("#" + id); if(el) el.onclick = fn; };
  on("sIn", () => login().then(() => sync()).catch(e => handleErr(e)));
  on("sOut", () => { store.signOut(); toast("Odhlášeno"); viewSettings(); });
  on("sFind", async () => { try{ if(!store.hasToken()) await store.signIn(); await chooseFolder($("#sName").value.trim() || CFG.FOLDER_NAME); }catch(e){ handleErr(e); } });
  on("sSync", () => sync());
  const fs = f => { S.fs = Math.min(1.4, Math.max(0.85, Math.round(f * 100) / 100)); LS.set("fs", S.fs); applyFont(); viewSettings(); };
  on("sFm", () => fs(S.fs - 0.05)); on("sFp", () => fs(S.fs + 0.05)); on("sF0", () => fs(1));
  on("sMode", () => { LS.set("mode", d ? "local" : "drive"); makeStore(); start(); });
  if(installEvt){ $("#sInst").classList.remove("hidden"); on("sInstB", async () => { installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; viewSettings(); }); }
}

/* ===================== start ===================== */
let installEvt = null;
window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); installEvt = e; });
window.addEventListener("online", () => { status(""); sync({quiet: true}); });
window.addEventListener("offline", () => status("offline", true));
$("#bBack").onclick = () => history.back();
$("#bSet").onclick = () => go("#/nastaveni");
$("#bSync").onclick = async () => {
  if(store.kind === "drive" && !store.hasToken()){ try{ await store.signIn(); }catch(e){ return handleErr(e, "Přihlášení"); } }
  sync();
};
$("#scrim").onclick = () => Sheet.close();

async function start(){
  applyFont();
  await loadCache().catch(e => console.error(e));
  if(!navigator.onLine) status("offline", true);
  route();
  if(store.ready && (store.kind === "local" || store.hasToken())) sync({quiet: true});
}
function registerSW(){
  if(!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("sw.js").then(reg => {
    const ask = w => toast("Je k dispozici nová verze aplikace.", {action: {label: "Načíst", fn: () => w.postMessage("skipWaiting")}});
    if(reg.waiting && navigator.serviceWorker.controller) ask(reg.waiting);
    reg.addEventListener("updatefound", () => { const w = reg.installing; w && w.addEventListener("statechange", () => { if(w.state === "installed" && navigator.serviceWorker.controller) ask(w); }); });
  }).catch(e => console.warn("SW", e));
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if(!reloaded){ reloaded = true; location.reload(); } });
}
makeStore();
start();
registerSW();
