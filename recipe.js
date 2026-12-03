/* recipe.js – formát receptu (.md s YAML hlavičkou) pro mobilní aplikaci Recepty.
 *
 * DOSLOVNÁ KOPIE funkcí z ../../Recepty.html (stav 2026-11-27), aby mobil i PC četly a zapisovaly
 * soubory úplně stejně. Při změně formátu v Recepty.html je potřeba změnu přenést i sem
 * (a znovu spustit test 06_test/mobil_roundtrip.html).
 *   Recepty.html ř. 200–311  META_KEYS, SECTIONS, TAG_GROUPS, parseRecipe, splitIngredient, serializeRecipe, ingCodes
 *   Recepty.html ř. 384–387  esc, today, stamp, tagClass
 *   Recepty.html ř. 834–855  srcName, recTags
 *   Recepty.html ř. 908–939  ingParts
 *   Recepty.html ř. 953–960  stepCodes, UNITS, inlineMd
 * Na konci souboru jsou doplňky jen pro mobil (filtr bez vazby na DOM, konce řádků, normalizace hledání).
 */
"use strict";

const META_KEYS = ["id","nazev_orig","nazev_cz","zdroj","autor","porce","priprava","peceni","celkem",
  "kcal_porce","bilkoviny_porce","sacharidy_porce","tuky_porce","vyziva_pozn","tagy","stav","datum"];
const SECTIONS = {suroviny:"Suroviny", foto:"Foto", postup:"Postup", tipy:"Tipy"};
const TAG_GROUPS = [["typ_","Typ"],["kuch_","Kuchyně"],["sur_","Suroviny"],["dieta_","Dieta"],["kcal_","Energie"],["bilk_","Bílkoviny"],["cas_","Čas"],["zdroj_","Zdroj"]];

/** md text → objekt receptu. Neznámé sekce se uchovají v extra (nic se neztratí). */
function parseRecipe(text){
  const r = {meta:{}, tags:[], title:"", orig:"", suroviny:[], foto:[], fotoNote:"", postup:[], tipy:[], extra:[]};
  text = text.replace(/\r\n/g,"\n").replace(/^\uFEFF/,"");
  let body = text;
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if(fm){
    body = text.slice(fm[0].length);
    for(const line of fm[1].split("\n")){
      const m = line.match(/^([A-Za-z_]+):\s?(.*)$/); if(!m) continue;
      const k = m[1], v = m[2].trim();
      if(k === "tagy") r.tags = v.replace(/^\[|\]$/g,"").split(",").map(s=>s.trim()).filter(s=>s && s.indexOf("_")>0 && !/_$/.test(s));
      else r.meta[k] = v;
    }
  }
  let sec = null, extraSec = null;
  for(const raw of body.split("\n")){
    const line = raw.trimEnd();
    let m;
    if((m = line.match(/^#\s+(.*)/))){ r.title = m[1].trim(); sec = null; continue; }
    if((m = line.match(/^##\s+(.*)/))){
      const name = m[1].trim(), key = Object.keys(SECTIONS).find(k => SECTIONS[k].toLowerCase() === name.toLowerCase());
      if(key){ sec = key; extraSec = null; }
      else { sec = "extra"; extraSec = {name, lines:[]}; r.extra.push(extraSec); }
      continue;
    }
    if(sec === null){ if((m = line.match(/^\*(.+)\*$/))) r.orig = m[1].trim(); continue; }
    if(sec === "extra"){ extraSec.lines.push(raw); continue; }
    if(!line.trim()) continue;
    if(sec === "suroviny"){
      if((m = line.match(/^\s*[-*]\s+(.*)/))){
        const c = m[1].match(/^\*\*(\d+)(?:\.\d+)?\*\*\s+(.*)$/);   // „**3.1** text“ → krok 3
        for(const t of splitIngredient(c ? c[2] : m[1])) r.suroviny.push({step: c ? +c[1] : null, text: t});
      } else if(r.suroviny.length) r.suroviny[r.suroviny.length-1].text += " " + line.trim();
    } else if(sec === "tipy"){
      if((m = line.match(/^\s*[-*]\s+(.*)/))) r.tipy.push(m[1]);
      else if(r.tipy.length) r.tipy[r.tipy.length-1] += " " + line.trim();
    } else if(sec === "postup"){
      if((m = line.match(/^\s*\d+[.)]\s+(.*)/))) r.postup.push(m[1]);
      else if((m = line.match(/^\s*[-*]\s+(.*)/))) r.postup.push(m[1]);
      else if(r.postup.length) r.postup[r.postup.length-1] += " " + line.trim();
    } else if(sec === "foto"){
      const imgs = [...line.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)];
      if(imgs.length) imgs.forEach(x => r.foto.push({alt:x[1], src:x[2]}));
      else r.fotoNote = (r.fotoNote ? r.fotoNote+" " : "") + line.trim();
    }
  }
  if(!r.title) r.title = r.meta.nazev_cz || "";
  if(!r.orig) r.orig = r.meta.nazev_orig || "";
  return r;
}

/** Jedna surovina = jeden řádek. Řádek typu „1 lžička kmín, 1 lžička oregano, sůl a pepř – mleté“ rozdělí
    na samostatné suroviny (společná přípona za „ – “ se přidá ke každé). Nedělá nic, když řádek obsahuje
    alternativu „/ bez …:“, nebo když by některá část neměla vlastní název (např. „1/4 lžičky sůl + 1/8 lžičky“). */
const QTY_START = /^(\d|[½¼¾⅓⅔⅛]|špetk|hrst|sůl|pepř)/i;
const UNIT_WORDS = /^(lžíce|lžic|lžička|lžičky|lžiček|cups?|ks|oz|lb|g|kg|ml|dl|l|stroužky?|stroužků|snítky?|snítek|lístků|plátky?|plátků|hrnky?|kus|cm)$/i;
function splitIngredient(text){
  if(/\/\s*bez\s+(lepku|sezamu)\s*:/i.test(text)) return [text];
  let body = text, suffix = "";
  const sm = text.match(/^(.*\S)\s+–\s+([^,;+()]+)$/);            // společná přípona „ – nasekané“
  if(sm){ body = sm[1]; suffix = " – " + sm[2].trim(); }
  const parts = []; let depth = 0, cur = "";
  for(let i = 0; i < body.length; i++){                             // dělit jen mimo závorky
    const ch = body[i];
    if(ch === "(") depth++; else if(ch === ")") depth--;
    const sep = depth === 0 && ((ch === "," || ch === ";") && body[i+1] === " " ? 2 : (body.startsWith(" + ", i) ? 3 : 0));
    if(sep && QTY_START.test(body.slice(i + sep))){ parts.push(cur.trim()); cur = ""; i += sep - 1; continue; }
    cur += ch;
  }
  parts.push(cur.trim());
  const named = p => p.replace(/\([^)]*\)/g, "").split(/[\s,]+/).some(w => /\p{L}{3,}/u.test(w) && !UNIT_WORDS.test(w));
  if(parts.length < 2 || !parts.every(named)) return [text];
  return parts.map(p => p + suffix);
}

/** objekt receptu → md text (stejný formát jako šablona). */
function serializeRecipe(r){
  r.meta.nazev_cz = r.title; r.meta.nazev_orig = r.orig;
  const one = s => String(s ?? "").replace(/\s*\n\s*/g," ").trim();
  let out = "---\n";
  const keys = META_KEYS.concat(Object.keys(r.meta).filter(k => !META_KEYS.includes(k)));
  for(const k of keys){
    if(k === "tagy") out += `tagy: [${r.tags.join(", ")}]\n`;
    else out += `${k}: ${one(r.meta[k])}\n`;
  }
  out += "---\n\n";
  out += `# ${one(r.title)}\n`;
  if(r.orig) out += `*${one(r.orig)}*\n`;
  out += `\n## Suroviny\n` + ingCodes(r).map(x => `- ${x.code ? `**${x.code}** ` : ""}${one(x.text)}\n`).join("");
  out += `\n## Foto\n`;
  if(r.foto.length) out += r.foto.map(f => `![${one(f.alt)}](${f.src})\n`).join("");
  else out += (r.fotoNote || "⚠️ doplnit foto") + "\n";
  out += `\n## Postup\n` + r.postup.filter(s=>s.trim()).map((s,i) => `${i+1}. ${one(s)}\n`).join("");
  out += `\n## Tipy\n` + r.tipy.filter(s=>s.trim()).map(s => `- ${one(s)}\n`).join("");
  for(const e of r.extra){ out += `\n## ${e.name}\n` + e.lines.join("\n").replace(/\n+$/,"") + "\n"; }
  return out;
}

/** Suroviny seřazené podle kroku postupu (stabilně, bez kroku na konec) s kódem „krok.pořadí“.
 *  Zároveň srovná pole r.suroviny do tohoto pořadí, aby editor i soubor ukazovaly totéž. */
function ingCodes(r){
  r.suroviny = r.suroviny.filter(x => x.text.trim())
    .map((x, i) => ({x, i})).sort((a, b) => ((a.x.step ?? 1e9) - (b.x.step ?? 1e9)) || (a.i - b.i)).map(o => o.x);
  const cnt = {};
  return r.suroviny.map(x => ({...x, code: x.step ? `${x.step}.${cnt[x.step] = (cnt[x.step] || 0) + 1}` : ""}));
}

const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const today = () => new Date().toISOString().slice(0,10);
const stamp = () => new Date().toISOString().slice(0,16).replace(/[-:]/g,"").replace("T","-");
const tagClass = t => "t-" + (TAG_GROUPS.find(g => t.startsWith(g[0])) || ["x"])[0].replace("_","");

/** Název zdroje pro skupinu hashtagů ZDROJ (tag zdroj_<název>) – počítá se z hlavičky receptu, do souboru se nezapisuje:
    - odkaz na běžný web            → doména bez www (https://www.juliasalbum.com/x → "juliasalbum.com")
    - Instagram / Facebook / TikTok / YouTube → autor (z pole autor, "@" a závorky se odstraní), není-li, tak doména
    - pole zdroj bez odkazu (kuchařka…)       → autor, není-li, tak text ze zdroje
    Název se píše malými písmeny bez diakritiky, mezery → "_". */
function srcName(r){
  const norm = x => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/\s+/g,"_").replace(/[^a-z0-9._-]/g,"").replace(/^[._-]+|[._-]+$/g,"");
  let autor = String((r.meta && r.meta.autor) || "").trim();
  const h = autor.match(/\(@?([^)]+)\)/); if(h) autor = h[1];             // "Clean Eats Daily (@xyz)" → "xyz"
  autor = norm(autor.replace(/^@/,"")); if(/^(neuveden|nezname|nezn|-)$/.test(autor)) autor = "";
  const z = String((r.meta && r.meta.zdroj) || "").trim();
  try{
    const host = new URL(z).hostname.replace(/^www\./i,"").toLowerCase();
    return /^(instagram\.com|facebook\.com|fb\.com|fb\.watch|tiktok\.com|vm\.tiktok\.com|youtube\.com|m\.youtube\.com|youtu\.be)$/.test(host) ? (autor || host) : host;
  }catch(e){ return autor || norm(z); }
}
/** Tagy receptu pro filtry = uložené tagy + virtuální zdroj_<název> (bez duplicit). */
function recTags(r){
  const d = srcName(r), t = r.tags.slice();
  if(d && !t.includes("zdroj_" + d)) t.push("zdroj_" + d);
  return t;
}

/** Zvýrazní v řádku suroviny množství a alternativy („/ bez lepku: …“, „/ bez sezamu: …“). */
function ingParts(line){
  // dělit „ / “ jen mimo závorky – např. „(odložte 1/2 cup / 55 g)“ zůstane v názvu
  const parts = []; let depth = 0, buf = "";
  for(let i = 0; i < line.length; i++){
    const ch = line[i]; if(ch === "(") depth++; else if(ch === ")") depth = Math.max(0, depth - 1);
    if(!depth && line.startsWith(" / ", i)){ parts.push(buf); buf = ""; i += 2; continue; }
    buf += ch;
  }
  parts.push(buf);
  let main = [], alts = [];
  const altRaw = [];   // [druh, text]
  for(const p of parts){
    const m = p.match(/^\s*bez (lepku|sezamu)\s*:\s*(.*)$/i);
    if(m) altRaw.push([m[1].toLowerCase().startsWith("lep") ? "gl" : "se", m[2]]);
    else if(altRaw.length) altRaw[altRaw.length - 1][1] += " / " + p;   // pokračování alternativy (např. „Schär / Jizerka“)
    else main.push(p);
  }
  for(const [k, t] of altRaw) alts.push(`<span class="alt ${k}">${k === "gl" ? "🌾 bez lepku" : "bez sezamu"}: ${esc(t)}</span>`);
  // první část(i) = množství; z poslední části se odtrhne úvodní množství (např. „cca 240 g“, „špetka“)
  const last = main.pop() || "";
  // množství: číslo/zlomek (i „1 1/2“, „3/4“) + jednotka; nebo samotný počet kusů („1 avokádo“)
  const qm = last.match(new RegExp("^((?:cca\\s+)?[\\d½¼¾⅓⅔⅛.,/–\\-\\s]+\\s*" + UNITS + "|špetka|špetku|trochu|hrst|(?:cca\\s+)?\\d+(?:[.,/]\\d+)?(?:\\s*[–-]\\s*\\d+)?(?=\\s+\\D))\\s+(.*)$", "i"));
  const qtys = main.concat(qm ? [qm[1]] : []).map(q => q.trim());
  // sloupec 1 = původní míra (hrnky, lžíce, ks…), sloupec 2 = váha/objem (g, ml…)
  const metric = q => new RegExp("^(?:cca\\s+)?[\\d½¼¾⅓⅔.,–\\-\\s]+\\s*(?:g|kg|dkg|ml|dl|l)$", "i").test(q);
  let orig = "", met = "";
  if(qtys.length >= 2){ orig = qtys.slice(0, -1).join(" / "); met = qtys[qtys.length - 1]; }
  else if(qtys.length === 1){ metric(qtys[0]) ? met = qtys[0] : orig = qtys[0]; }
  const warn = h => h.replace(/⚠️[^<]*/g, s => `<span class="warn">${s}</span>`);
  return {orig, met, name: warn(inlineMd(esc(qm ? qm[2] : last))), alts: alts.join(" ")};
}

/** Kódy surovin použitých v kroku n (např. „3.1–3.5“). */
function stepCodes(r, n){
  const c = ingCodes(structuredClone(r)).filter(x => x.step === n).map(x => x.code);
  return !c.length ? "" : c.length === 1 ? c[0] : `${c[0]}–${c[c.length-1]}`;
}
const UNITS = "(?:g|kg|dkg|ml|dl|l|ks|cm|lb|lžíce|lžic|lžičky|lžička|lžiček|cups?|oz|tbsp|tsp|stroužky?|stroužků|plátky?|plátků|hrnky?|hrnek|snítk[ayu]|snítek|lístk[yů]|hlavičk[ay]|hlaviček|řapík[yů]?|kostk[ay]|plechovk[ay])(?=\\s|$)";
/** Minimální inline markdown pro náhled: **tučně**, *kurzíva*. Vstup už je escapovaný. */
const inlineMd = s => s.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/\*([^*]+)\*/g, "<i>$1</i>");

/* ===================== doplňky pro mobil ===================== */

/** Stejná logika jako matches() v Recepty.html, jen bez vazby na DOM:
 *  q = hledaný text, active = Set vybraných tagů, mode = {in:"or"|"and", between:"and"|"or"}.
 *  Hledání navíc ignoruje diakritiku („cocka“ najde „čočka“). */
const fold = s => String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function recipeMatches(r, q, active, mode){
  q = fold(q).trim();
  if(q){
    const hay = fold(r.title + " " + r.orig + " " + r.suroviny.map(x => x.text).join(" ") + " " + recTags(r).join(" "));
    if(!q.split(/\s+/).every(w => hay.includes(w))) return false;
  }
  const res = [], rt = recTags(r);
  for(const [p] of TAG_GROUPS){
    const want = [...active].filter(t => t.startsWith(p));
    if(!want.length) continue;
    res.push(mode.in === "and" ? want.every(t => rt.includes(t)) : want.some(t => rt.includes(t)));
  }
  if(!res.length) return true;
  return mode.between === "or" ? res.some(Boolean) : res.every(Boolean);
}

/** Konce řádků: soubory v 07_final mají CRLF – při uložení zachovat styl originálu. */
const usesCRLF = text => /\r\n/.test(text);
const withEol = (text, crlf) => crlf ? text.replace(/\r?\n/g, "\r\n") : text;

/** Platný tag = malá písmena bez diakritiky, s prefixem skupiny (parser jiné tagy zahodí). */
function normTag(t){
  return String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/^#/, "").replace(/\s+/g, "_").replace(/[^a-z0-9_.-]/g, "");
}
const tagValid = t => t.indexOf("_") > 0 && !/_$/.test(t);
const tagKnownPrefix = t => TAG_GROUPS.some(([p]) => t.startsWith(p));

/* ---------- Poznámky mimo seznamy (rozšíření jen pro mobil) ----------
 * Recepty z fotek mají často poznámky, které parseRecipe() z PC nečte, takže by se při uložení ztratily:
 *   - mezi „# Název“ a „## Suroviny“ řádky „> ⚠️ ověřit: …“ (CLAUDE.md, odst. 4)      → r.intro
 *   - v sekci Suroviny / Postup / Tipy text před první položkou seznamu,
 *     např. „⚠️ postup ve zdroji chybí – doplnit“                                       → r.notes[sekce]
 * serializeRecipeM() je vrátí na stejné místo. PC aplikace takový soubor čte bez problémů. */
function trimBlankLines(lines){
  let a = 0, b = lines.length;
  while(a < b && !lines[a].trim()) a++;
  while(b > a && !lines[b - 1].trim()) b--;
  return lines.slice(a, b);
}
function extractNotes(text){
  text = String(text).replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  const body = fm ? text.slice(fm[0].length) : text;
  const intro = [], notes = {suroviny: [], postup: [], tipy: []};
  let sec = null, started = false, seenSection = false;
  for(const raw of body.split("\n")){
    const line = raw.trimEnd();
    const h = line.match(/^##\s+(.*)/);
    if(h){
      seenSection = true; started = false;
      sec = Object.keys(SECTIONS).find(k => SECTIONS[k].toLowerCase() === h[1].trim().toLowerCase()) || null;
      continue;
    }
    if(!seenSection){
      if(/^#\s+/.test(line) || /^\*(.+)\*$/.test(line)) continue;   // # Název, *původní název*
      intro.push(line); continue;
    }
    if(!sec || !notes[sec] || started) continue;
    const item = /^\s*[-*]\s+/.test(line) || (sec === "postup" && /^\s*\d+[.)]\s+/.test(line));
    if(item){ started = true; continue; }
    notes[sec].push(line);
  }
  const j = a => trimBlankLines(a).join("\n");
  return {intro: j(intro), notes: {suroviny: j(notes.suroviny), postup: j(notes.postup), tipy: j(notes.tipy)}};
}
function parseRecipeM(text){
  const r = parseRecipe(text), x = extractNotes(text);
  r.intro = x.intro; r.notes = x.notes;
  return r;
}
function serializeRecipeM(r){
  let out = serializeRecipe(r);
  const clean = s => trimBlankLines(String(s || "").replace(/\r\n/g, "\n").split("\n").map(l => l.trimEnd())).join("\n");
  const intro = clean(r.intro);
  if(intro){ const i = out.indexOf("\n## Suroviny\n"); if(i >= 0) out = out.slice(0, i) + "\n" + intro + "\n" + out.slice(i); }
  for(const k of ["suroviny", "postup", "tipy"]){
    const n = clean(r.notes && r.notes[k]);
    if(!n) continue;
    const head = `\n## ${SECTIONS[k]}\n`, i = out.indexOf(head);
    if(i >= 0) out = out.slice(0, i + head.length) + n + "\n" + out.slice(i + head.length);
  }
  return out;
}
