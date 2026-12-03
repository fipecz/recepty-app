/* store.js – data mobilní aplikace Recepty.
 *
 *  Cache       – offline kopie v telefonu (IndexedDB): texty receptů, zmenšené fotky, rozpracované úpravy.
 *  DriveStore  – Google Drive API v3 (ostrý provoz). Přihlášení přes Google Identity Services, token jen v paměti.
 *  LocalStore  – čtení z lokálního serveru (vývoj a testy na PC, jen čtení).
 *
 *  Obě úložiště mají stejné rozhraní: listRecipes, readText, listPhotos, photoBlob (+ DriveStore: saveRecipe, uploadPhoto…).
 *  Na Disku se NIC NEMAŽE ani nepřesouvá do koše: uložení = kopie staré verze do 08_kos + přepis souboru v 07_final.
 */
"use strict";

class AuthError extends Error { constructor(m){ super(m || "Je potřeba se přihlásit ke Google Disku."); this.name = "AuthError"; } }
class ConflictError extends Error { constructor(cur){ super("Recept se mezitím na Disku změnil."); this.name = "ConflictError"; this.current = cur; } }

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Spustí fn nad položkami s nejvýš n souběžnými úlohami. */
async function pool(items, n, fn){
  let i = 0; const errs = [];
  await Promise.all(Array.from({length: Math.min(n, items.length)}, async () => {
    while(i < items.length){ const it = items[i++]; try{ await fn(it); }catch(e){ errs.push(e); if(e instanceof AuthError) throw e; } }
  }));
  return errs;
}

/** Zmenší obrázek (JPEG) na max. delší stranu v px; respektuje orientaci z EXIF. */
async function resizeImage(blob, max, quality = 0.82){
  const bmp = await createImageBitmap(blob, {imageOrientation: "from-image"});
  const sc = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * sc)), h = Math.max(1, Math.round(bmp.height * sc));
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  c.getContext("2d").drawImage(bmp, 0, 0, w, h); bmp.close && bmp.close();
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error("Obrázek nejde převést")), "image/jpeg", quality));
}

/* ===================== Cache (IndexedDB) ===================== */
const Cache = (() => {
  let dbp = null;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const rq = indexedDB.open("recepty-mobil", 1);
    rq.onupgradeneeded = () => {
      const d = rq.result;
      d.createObjectStore("recipes", {keyPath: "key"});   // key = ns|název souboru
      d.createObjectStore("photos", {keyPath: "key"});    // key = ns|velikost|foto/x.jpg
      d.createObjectStore("drafts", {keyPath: "key"});    // rozpracované úpravy
      d.createObjectStore("kv");
    };
    rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
  }));
  async function run(store, mode, fn){
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode), st = t.objectStore(store); let rq = fn(st);
      t.oncomplete = () => res(rq && "result" in rq ? rq.result : undefined);
      t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  }
  const range = ns => IDBKeyRange.bound(ns + "|", ns + "|￿");
  return {
    allRecipes: ns => run("recipes", "readonly", st => st.getAll(range(ns))),
    putRecipe: (ns, rec) => run("recipes", "readwrite", st => st.put({...rec, ns, key: ns + "|" + rec.name})),
    /** Odebere jen offline kopii v telefonu (soubor na Disku zmizel nebo byl přejmenován). */
    forgetRecipe: (ns, name) => run("recipes", "readwrite", st => st.delete(ns + "|" + name)),
    getPhoto: (ns, size, src) => run("photos", "readonly", st => st.get(`${ns}|${size}|${src}`)),
    putPhoto: (ns, size, src, rec) => run("photos", "readwrite", st => st.put({...rec, key: `${ns}|${size}|${src}`})),
    getDraft: (ns, name) => run("drafts", "readonly", st => st.get(ns + "|" + name)),
    putDraft: (ns, name, d) => run("drafts", "readwrite", st => st.put({...d, key: ns + "|" + name})),
    dropDraft: (ns, name) => run("drafts", "readwrite", st => st.delete(ns + "|" + name)),
    get: k => run("kv", "readonly", st => st.get(k)),
    set: (k, v) => run("kv", "readwrite", st => st.put(v, k)),
  };
})();

/* ===================== LocalStore (vývoj) ===================== */
/** Čte 07_final přes lokální server spuštěný v kořeni projektu (python -m http.server --bind 127.0.0.1). */
class LocalStore {
  constructor(base){ this.base = base; this.ns = "local"; this.kind = "local"; this.canWrite = true; }   // úpravy jen jako náhled – nic se nezapisuje
  get label(){ return "Lokální soubory (vývoj)"; }
  get ready(){ return true; }
  hasToken(){ return true; }
  async list(dir){
    const r = await fetch(this.base + dir, {cache: "no-store"});
    if(!r.ok) throw new Error(`Lokální server: ${dir} → ${r.status}`);
    return [...(await r.text()).matchAll(/href="([^"?#]+)"/gi)].map(m => decodeURIComponent(m[1])).filter(n => !n.endsWith("/"));
  }
  async listRecipes(){
    return (await this.list("07_final/")).filter(n => /\.md$/i.test(n) && !n.startsWith("_")).map(name => ({name, id: name, md5: null, modifiedTime: null}));
  }
  async readText(f){
    const r = await fetch(this.base + "07_final/" + encodeURIComponent(f.name), {cache: "no-store"});
    if(!r.ok) throw new Error(`${f.name}: ${r.status}`);
    return r.text();
  }
  async listPhotos(){
    const out = {};
    try{ for(const n of await this.list("07_final/foto/")) out[n] = {id: n, ver: ""}; }catch(e){}
    return out;
  }
  async photoBlob(p){
    const r = await fetch(this.base + "07_final/foto/" + encodeURIComponent(p.id));
    if(!r.ok) throw new Error(`foto ${p.id}: ${r.status}`);
    return r.blob();
  }
}

/* ===================== DriveStore (Google Disk) ===================== */
const DRIVE = "https://www.googleapis.com/drive/v3", UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const FOLDER = "application/vnd.google-apps.folder";
const qs = s => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");

class DriveStore {
  constructor(cfg){
    this.cfg = cfg; this.kind = "drive";
    this.token = null; this.exp = 0; this.tc = null; this.pending = null;
    try{ this.ids = JSON.parse(localStorage.getItem("rm_drive") || "null"); }catch(e){ this.ids = null; }
    this.user = localStorage.getItem("rm_user") || "";
  }
  get ns(){ return this.ids ? this.ids.root : null; }
  get label(){ return "Google Disk"; }
  get ready(){ return !!this.ids; }
  /** Čtenář sdílené složky (bez práva zápisu) úpravy nevidí. */
  get canWrite(){ return !this.ids || this.ids.canEdit !== false; }
  hasToken(){ return !!this.token && Date.now() < this.exp - 60000; }

  /* ---------- přihlášení ---------- */
  loadGis(){
    if(this.gisP) return this.gisP;
    return this.gisP = new Promise((res, rej) => {
      if(window.google && google.accounts && google.accounts.oauth2) return res();
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client"; s.async = true;
      s.onload = () => res(); s.onerror = () => { this.gisP = null; rej(new Error("Nepodařilo se načíst přihlášení Google (jsi online?).")); };
      document.head.appendChild(s);
    });
  }
  /** Musí se volat přímo z kliknutí (otevírá okno Google). */
  signIn(){
    if(!this.cfg.CLIENT_ID) return Promise.reject(new Error("V config.js chybí CLIENT_ID – viz návod k nastavení."));
    if(!(window.google && google.accounts && google.accounts.oauth2)){ this.loadGis(); return Promise.reject(new Error("Přihlášení se ještě načítá – zkus to za pár sekund znovu.")); }
    if(!this.tc){
      this.tc = google.accounts.oauth2.initTokenClient({
        client_id: this.cfg.CLIENT_ID, scope: this.cfg.SCOPE,
        callback: resp => {
          const p = this.pending; this.pending = null; if(!p) return;
          if(resp.error) return p.rej(new AuthError("Přihlášení se nezdařilo: " + resp.error));
          if(!google.accounts.oauth2.hasGrantedAllScopes(resp, this.cfg.SCOPE)) return p.rej(new AuthError("Bez povolení přístupu k Disku aplikace nemůže recepty číst ani ukládat."));
          this.token = resp.access_token; this.exp = Date.now() + (+resp.expires_in || 3600) * 1000; p.res();
        },
        error_callback: err => {
          const p = this.pending; this.pending = null; if(!p) return;
          p.rej(new AuthError(err && err.type === "popup_closed" ? "Přihlášení bylo zavřeno." : "Přihlašovací okno se neotevřelo (blokování oken?)."));
        },
      });
    }
    return new Promise((res, rej) => {
      this.pending = {res, rej};
      this.tc.requestAccessToken({prompt: this.user ? "" : "consent", login_hint: this.user || undefined});
    }).then(async () => {
      try{ const a = await this.api("/about", {params: {fields: "user(displayName,emailAddress)"}}); this.user = a.user.emailAddress || ""; this.userName = a.user.displayName || ""; localStorage.setItem("rm_user", this.user); }catch(e){}
    });
  }
  signOut(){
    try{ if(this.token && window.google) google.accounts.oauth2.revoke(this.token, () => {}); }catch(e){}
    this.token = null; this.exp = 0; this.user = ""; localStorage.removeItem("rm_user");
  }

  /* ---------- API ---------- */
  async api(path, {method = "GET", params = {}, body, headers = {}, base = DRIVE, as = "json"} = {}){
    if(!this.hasToken()) throw new AuthError();
    const url = new URL(base + path);
    for(const [k, v] of Object.entries({supportsAllDrives: true, ...params})) if(v !== undefined && v !== null) url.searchParams.set(k, v);
    for(let attempt = 0; ; attempt++){
      let r;
      try{ r = await fetch(url, {method, body, headers: {...headers, Authorization: "Bearer " + this.token}}); }
      catch(e){ if(attempt < 2){ await sleep(800 * (attempt + 1)); continue; } throw new Error("Bez připojení k internetu."); }
      if(r.status === 401){ this.token = null; throw new AuthError("Přihlášení vypršelo – přihlas se znovu."); }
      if((r.status === 429 || r.status >= 500 || (r.status === 403 && /rate|quota/i.test(await r.clone().text()))) && attempt < 3){ await sleep(700 * 2 ** attempt); continue; }
      if(!r.ok){
        let msg = r.status + ""; try{ const j = await r.json(); msg += " – " + ((j.error && j.error.message) || ""); }catch(e){}
        throw new Error("Google Disk: " + msg);
      }
      return as === "json" ? r.json() : as === "text" ? r.text() : as === "blob" ? r.blob() : r;
    }
  }
  async listAll(q, fields){
    const out = []; let pageToken;
    do{
      const r = await this.api("/files", {params: {q, fields: `nextPageToken,files(${fields})`, pageSize: 1000, pageToken, includeItemsFromAllDrives: true}});
      out.push(...r.files); pageToken = r.nextPageToken;
    }while(pageToken);
    return out;
  }
  async child(parent, name, folder = true){
    const f = await this.listAll(`'${qs(parent)}' in parents and name='${qs(name)}' and trashed=false` + (folder ? ` and mimeType='${FOLDER}'` : ""), "id,name");
    return f[0] || null;
  }
  async ensureFolder(parent, name){
    return (await this.child(parent, name)) || this.api("/files", {method: "POST", params: {fields: "id,name"},
      headers: {"Content-Type": "application/json"}, body: JSON.stringify({name, mimeType: FOLDER, parents: [parent]})});
  }

  /* ---------- složka s recepty ---------- */
  /** Složky daného názvu, ke kterým má účet přístup (vlastní i sdílené), s názvem nadřazené složky. */
  async findFolders(name){
    const list = await this.listAll(`name='${qs(name)}' and mimeType='${FOLDER}' and trashed=false`, "id,name,parents,ownedByMe,owners(displayName)");
    for(const f of list){
      f.where = f.ownedByMe ? "Můj disk" : "Sdíleno se mnou" + (f.owners && f.owners[0] ? ` (${f.owners[0].displayName})` : "");
      try{ if(f.parents && f.parents[0]){ const p = await this.api("/files/" + f.parents[0], {params: {fields: "name"}}); f.where += " › " + p.name; } }catch(e){}
    }
    return list;
  }
  async useFolder(root){
    const fin = await this.child(root.id, "07_final");
    if(!fin) throw new Error(`Ve složce „${root.name}“ chybí podsložka 07_final.`);
    const foto = await this.child(fin.id, "foto"), kos = await this.child(root.id, "08_kos");
    let canEdit = true;
    try{ const c = await this.api("/files/" + fin.id, {params: {fields: "capabilities(canAddChildren,canEdit)"}}); canEdit = !!(c.capabilities && (c.capabilities.canAddChildren || c.capabilities.canEdit)); }catch(e){}
    this.ids = {root: root.id, rootName: root.name, where: root.where || "", final: fin.id, foto: foto ? foto.id : null, kos: kos ? kos.id : null, canEdit};
    localStorage.setItem("rm_drive", JSON.stringify(this.ids));
  }
  saveIds(){ localStorage.setItem("rm_drive", JSON.stringify(this.ids)); }

  /* ---------- čtení ---------- */
  async listRecipes(){
    const files = await this.listAll(`'${qs(this.ids.final)}' in parents and trashed=false and mimeType!='${FOLDER}'`, "id,name,md5Checksum,modifiedTime,mimeType");
    return files.filter(f => /\.md$/i.test(f.name) && !f.name.startsWith("_"))
      .map(f => ({name: f.name, id: f.id, md5: f.md5Checksum || f.modifiedTime, modifiedTime: f.modifiedTime, mimeType: f.mimeType}));
  }
  readText(f){ return this.api("/files/" + f.id, {params: {alt: "media"}, as: "text"}); }
  async listPhotos(){
    const out = {};
    if(!this.ids.foto){ const f = await this.child(this.ids.final, "foto"); if(!f) return out; this.ids.foto = f.id; this.saveIds(); }
    for(const f of await this.listAll(`'${qs(this.ids.foto)}' in parents and trashed=false and mimeType!='${FOLDER}'`, "id,name,md5Checksum,modifiedTime"))
      out[f.name] = {id: f.id, ver: f.md5Checksum || f.modifiedTime};
    return out;
  }
  photoBlob(p){ return this.api("/files/" + p.id, {params: {alt: "media"}, as: "blob"}); }
  meta(id){ return this.api("/files/" + id, {params: {fields: "id,name,md5Checksum,modifiedTime,mimeType"}}); }

  /* ---------- zápis ---------- */
  /** Aktuální stav souboru na Disku; ConflictError, když se liší od verze, ze které úprava vychází. */
  async checkConflict(f){
    const cur = await this.meta(f.id);
    if((cur.md5Checksum || cur.modifiedTime) !== f.md5) throw new ConflictError(cur);
    return cur;
  }
  async freeName(parent, base, ext){
    for(let i = -1; i < 26; i++){
      const name = base + (i < 0 ? "" : "_" + "abcdefghijklmnopqrstuvwxyz"[i]) + ext;
      if(!(await this.child(parent, name, false))) return name;
    }
    return base + "_" + Date.now() + ext;
  }
  /** Uloží novou verzi receptu: 1) kontrola, že se soubor mezitím nezměnil (force = přeskočit),
   *  2) kopie aktuální verze z Disku do 08_kos/<id>_<stamp>.md, 3) přepis souboru v 07_final. */
  async saveRecipe(f, text, {force = false} = {}){
    const cur = force ? await this.meta(f.id) : await this.checkConflict(f);
    if(!this.ids.kos){ this.ids.kos = (await this.ensureFolder(this.ids.root, "08_kos")).id; this.saveIds(); }
    const bakName = await this.freeName(this.ids.kos, f.name.replace(/\.md$/i, "") + "_" + stamp(), ".md");
    const bak = await this.api(`/files/${f.id}/copy`, {method: "POST", params: {fields: "id,name"},
      headers: {"Content-Type": "application/json"}, body: JSON.stringify({name: bakName, parents: [this.ids.kos]})});
    const type = cur.mimeType && /^text\//.test(cur.mimeType) ? cur.mimeType : "text/markdown";
    const up = await this.api("/files/" + f.id, {base: UPLOAD, method: "PATCH", params: {uploadType: "media", fields: "id,name,md5Checksum,modifiedTime,mimeType"},
      headers: {"Content-Type": type + "; charset=utf-8"}, body: new Blob([text], {type})});
    return {file: {name: up.name, id: up.id, md5: up.md5Checksum || up.modifiedTime, modifiedTime: up.modifiedTime, mimeType: up.mimeType}, backup: bak.name};
  }
  /** Další volný název fotky <id>_NN.jpg (podle stavu na Disku). */
  async nextPhotoName(id){
    if(!this.ids.foto){ this.ids.foto = (await this.ensureFolder(this.ids.final, "foto")).id; this.saveIds(); }
    const files = await this.listAll(`'${qs(this.ids.foto)}' in parents and name contains '${qs(id + "_")}' and trashed=false`, "name");
    const re = new RegExp("^" + id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "_(\\d+)\\.", "i");
    const max = files.reduce((m, f) => { const x = f.name.match(re); return x ? Math.max(m, +x[1]) : m; }, 0);
    return `${id}_${String(max + 1).padStart(2, "0")}.jpg`;
  }
  async uploadPhoto(name, blob){
    if(!this.ids.foto){ this.ids.foto = (await this.ensureFolder(this.ids.final, "foto")).id; this.saveIds(); }
    const b = "rm" + Math.random().toString(36).slice(2), meta = {name, parents: [this.ids.foto], mimeType: "image/jpeg"};
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: image/jpeg\r\n\r\n`, blob, `\r\n--${b}--`]);
    const f = await this.api("/files", {base: UPLOAD, method: "POST", params: {uploadType: "multipart", fields: "id,name,md5Checksum,modifiedTime"},
      headers: {"Content-Type": "multipart/related; boundary=" + b}, body});
    return {id: f.id, name: f.name, ver: f.md5Checksum || f.modifiedTime};
  }
}
