import { readFileSync } from "node:fs";
import { icon, PUP_ART, PUP_JS, UI_CSS } from "../core/ui.ts";
import { counts, dueClass, isFocus, listItems, type Item } from "./store.ts";
import { parseQuick } from "./quickdate.ts";
import { dueLabel, localOf, todayIn } from "./when.ts";
import { BUCKETS, FOCUS, groupOpen, subGroups, type Bucket } from "./render.ts";

// One conversation's open tasks as a web page, rendered by code straight from the store (no model). It is read-only except the actions on each open row (tick off, earlier, later, pin, rename) and an add.
// modules/tasks/pageserver.ts serves it under the conversation's own secret link, behind its PIN; `base` is that link's path, and every address in the page starts with it.
// The look is core/ui.css, shared with the learning cards, plus taskspage.css.

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const KIND = { task: "task", i_owe: "I owe", owed_to_me: "waiting on" } as const;
const WEEK = 7; // the "done" window, in days
const DAY = 86_400_000;

export type Dir = "earlier" | "later";

/**
 * Where a date button takes a task due on `due` (a date, or a date with a time; undefined when none) when today is `today`, as a date; undefined when the button does nothing. Today is the minimum:
 * no date or a past date: today (either button); today: later is tomorrow, earlier does nothing; a future date: one day later or earlier.
 * Pure and self-contained, like parseQuick: the page's script is built from this function's own source, so a move made while the computer is off shows the date the server will give it.
 */
export function stepDate(due: string | undefined, dir: Dir, today: string): string | undefined {
  const date = due?.slice(0, 10);
  const plus = (d: string, n: number): string => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
  if (!date || date < today) return today;
  if (dir === "later") return plus(date, 1);
  return date > today ? plus(date, -1) : undefined;
}

/** A filter pill: `id` is what a row's data-pills holds and the script matches on, `label` what the button says. */
interface Pill {
  id: string;
  label: string;
}

/** What a task can be filtered by: its free tags, and the typed fields the row also shows (kind, person, from mail or meeting, reminder, repeats, urgent). */
function pillsOf(it: Item): Pill[] {
  return [
    ...(it.tags ?? []).map((t) => ({ id: `t:${t}`, label: t })),
    ...(it.kind !== "task" ? [{ id: `k:${it.kind}`, label: KIND[it.kind] }] : []),
    ...(it.person ? [{ id: `p:${it.person}`, label: it.person }] : []),
    ...(it.sourceKind === "mail" || it.sourceKind === "meeting" ? [{ id: `s:${it.sourceKind}`, label: `from ${it.sourceKind}` }] : []),
    ...(it.remindAt !== undefined ? [{ id: "r:reminder", label: "reminder" }] : []),
    ...(it.repeat ? [{ id: "r:repeats", label: "repeats" }] : []),
    ...(it.urgent ? [{ id: "r:urgent", label: "urgent" }] : []),
  ];
}

/** A pill's colour class (c0..c5): the same for the same pill everywhere, from its id. */
const hue = (id: string): string => `c${[...id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % 6}`;

/** The pill bar, one filter group in two parts: "all" (pressed when nothing is selected) then every other pill the shown tasks have with its count, and after them the people (left out when there are none). On a phone it is one line that scrolls sideways, so many pills do not fill the page. Within a group the most used comes first, ties by label. Without script it does nothing, so the caller leaves it out. */
function pillBar(items: readonly Item[]): string {
  const n = new Map<string, { pill: Pill; count: number }>();
  for (const it of items) for (const p of pillsOf(it)) n.set(p.id, { pill: p, count: (n.get(p.id)?.count ?? 0) + 1 });
  if (!n.size) return "";
  const all = [...n.values()].sort((a, b) => b.count - a.count || a.pill.label.localeCompare(b.pill.label));
  const btns = (xs: typeof all): string => xs.map((x) => `<button type="button" class="pill chip ${hue(x.pill.id)}" data-p="${esc(x.pill.id)}" aria-pressed="false">${esc(x.pill.label)} <span class="n">${x.count}</span></button>`).join("");
  const people = all.filter((x) => x.pill.id.startsWith("p:"));
  return `<div class="pillbar" role="group" aria-label="Filter tasks"><div class="pills"><button type="button" class="pill chip all" aria-pressed="true">all</button>${btns(all.filter((x) => !x.pill.id.startsWith("p:")))}</div>${people.length ? `<div class="pills people">${btns(people)}</div>` : ""}</div>`;
}

/** An open row. `dated`: the heading above it already names its day, so only its time is said. */
function row(it: Item, now: number, zone: string, base: string, token?: string, dated = false): string {
  const today = todayIn(now, zone);
  const own = pillsOf(it);
  const id = esc(it.title);
  const late = dueClass(it, now, zone) === "overdue";
  const due = !it.due ? "" : dated && it.due.slice(0, 10) >= today ? it.due.slice(11) : dueLabel(it.due, today);
  const form = (cls: string, action: string, buttons: string): string => `<form class="${cls}" method="post" action="${base}/${it.id}/${action}"><input type="hidden" name="token" value="${esc(token ?? "")}">${buttons}</form>`;
  // A date button says the day it leads to; "earlier" stays in its place when it does nothing, so the buttons do not move under the thumb.
  const step = (dir: Dir, first: string, last: string): string => {
    const to = dir === "earlier" && !((it.due ?? "").slice(0, 10) > today) ? undefined : stepDate(it.due, dir, today); // (with no date or a past one both ways lead to today: one button is enough)
    return `<button name="dir" value="${dir}" title="Move ${dir}" aria-label="Move ${dir}: ${id}"${to ? "" : " disabled"}>${first}<span class="l">${to ? dueLabel(to, today) : "Earlier"}</span>${last}</button>`;
  };
  const pinned = isFocus(it, today);
  const actions = `${form("step", "move", step("earlier", icon("back"), "") + step("later", "", icon("chev")))}${form("pin", "focus", `<button name="on" value="${pinned ? 0 : 1}" title="${pinned ? "Unpin from focus today" : "Pin to focus today"}" aria-label="${pinned ? "Unpin from" : "Pin to"} focus today: ${id}" aria-pressed="${pinned}">${icon("pin")}<span class="l">Focus</span></button>`)}<button type="button" class="ren" title="Rename" aria-label="Rename: ${id}">${icon("pen")}</button>`;
  return `<li class="${[late ? "late" : "", it.urgent ? "urgent" : ""].filter(Boolean).join(" ")}"${token === undefined ? "" : ` data-id="${it.id}" data-due="${esc(it.due ?? "")}"`}${pillData(own)}>${token === undefined ? "" : form("tick", "done", `<button title="Mark done" aria-label="Mark done: ${id}">${icon("check")}</button>`)}<div class="b"><span class="t">${id}</span><div class="m">${due ? `<span class="d">${esc(due)}</span>` : ""}${tagsOf(own)}</div></div>${token === undefined ? "" : `<button type="button" class="more" aria-expanded="false" aria-label="Actions: ${id}">${icon("dots")}</button><div class="steps">${actions}</div>`}</li>`;
}

/** A done row: a mark, the words and the day it was done. */
const doneRow = (it: Item, now: number, zone: string): string =>
  `<li class="fin"${pillData(pillsOf(it))}><span class="mark r">${icon("check")}</span><span class="t w">${esc(it.title)}</span><span class="soon">${dueLabel(localOf(it.doneAt!, zone).date, todayIn(now, zone))}</span></li>`;

const pillData = (own: readonly Pill[]): string => (own.length ? ` data-pills="${esc(JSON.stringify(own.map((p) => p.id)))}"` : "");
const tagsOf = (own: readonly Pill[]): string => own.map((p) => `<span class="tag ${hue(p.id)}" data-p="${esc(p.id)}">${esc(p.label)}</span>`).join("");

/** A section: its name, how many, and (filled in by the script, seen while it is closed) its first titles. */
const section = (title: string, n: number, rows: string, open: boolean, cls = ""): string =>
  n ? `<details class="sec${cls}" data-k="${esc(title)}"${open ? " open" : ""}><summary>${title === FOCUS ? `${icon("pin")}Focus today` : esc(title)} <span class="n">${n}</span><span class="peek"></span></summary><ul class="sheet list">${rows}</ul></details>` : "";

const bucket = (b: Bucket, items: readonly Item[], now: number, zone: string, base: string, token?: string): string => {
  const rows = subGroups(b, items, now, zone).map((g) => (g.label ? `<li class="sub">${esc(g.label)}</li>` : "") + g.items.map((i) => row(i, now, zone, base, token, b === "Today" || b === "This week")).join(""));
  return section(b, items.length, rows.join(""), b === "Today" || b === FOCUS, b === FOCUS ? " focus" : "");
};

/**
 * The one inline script (allowed by the response's CSP nonce, nothing else may run). Every action (a tick, a date button, a pin, a rename by its button or a double click, an add from the Cmd+K / Ctrl+K palette or its + button) goes one way, `act`:
 * into a queue in localStorage with the moment it was made, painted on the page at once, then sent oldest first. It leaves the queue only when the server has it, so what is done while the computer is off or asleep is sent when
 * the page next reaches it: on the next action, on opening or returning to the page, on "online" and on the page's own reload every minute (not while sending or editing, or just after a date button, so a reshuffle does not jump).
 * What it keeps in the browser is named by the link (B), so two conversations' pages on one device do not mix. The token is asked for before sending: the one in a kept page is from before a restart (a refusal there means the page is locked or its link replaced: it reloads, and the queue waits for the PIN). parseQuick, stepDate and dueLabel are inlined from their own source, so the page shows what the server will do. A pin, an add and anything sent late reload the page.
 * A tick waits UNDO_MS in the queue before it is sent, so "Undo" just takes it out again; any other action, or leaving the page, sends it at once (by a beacon when leaving: it stays queued too, and the server never does one twice).
 * The pill buttons filter the rows client-side (a row shows when it has every selected pill; the selection is kept in localStorage). A reload keeps which sections are open and where it was scrolled (sessionStorage).
 * It registers the service worker (SW below), so an installed app still opens the last copy when the computer is off; a copy older than the reloads says so in the header line. Without script the forms post and the server redirects back.
 */
const UNDO_MS = 6000;
const SCRIPT = String.raw`(()=>{
${PUP_JS}document.documentElement.classList.add("js");
const B=document.body.dataset.base;
try{navigator.serviceWorker.register(B+"/sw.js",{scope:B})}catch(e){}
const $=(q,e=document)=>e.querySelector(q),$$=(q,e=document)=>[...e.querySelectorAll(q)];
const H=$(".h"),N=document.createElement("span"),note=$("#note"),SUM=$("#sum"),T=$("#toast"),C=$("#cmdk"),pup=PUP.el(),spot=$("#pup");H.append(N);spot.append(pup);
if(Date.now()-H.dataset.at>150000)H.append(" · offline copy of "+new Date(+H.dataset.at).toLocaleString([],{weekday:"short",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}));
const S=sessionStorage,K=B+"#page",secs=()=>$$("details");
const save=()=>{try{const o={};secs().forEach((d)=>{o[d.dataset.k]=d.open});S.setItem(K,JSON.stringify({o,y:scrollY,r:$("li.open")?.dataset.id}))}catch(e){}};
const P=$$("button.pill[data-p]"),A=$("button.pill.all"),W=B+"#pills",sel=new Set;
try{const ok=new Set(P.map((b)=>b.dataset.p));JSON.parse(localStorage.getItem(W)||"[]").forEach((x)=>{if(ok.has(x))sel.add(x)})}catch(e){}
const text=(li)=>$(".t",li).textContent;
const apply=()=>{let shown=0,today=0;
secs().forEach((d)=>{const rows=$$("li:not(.sub)",d),left=rows.filter((li)=>!li.classList.contains("gone")),ul=$("ul",d);
rows.forEach((li)=>{const h=JSON.parse(li.dataset.pills||"[]");li.hidden=li.classList.contains("gone")||![...sel].every((x)=>h.includes(x))});
const vis=rows.filter((li)=>!li.hidden);shown+=vis.length;if(d.matches(".focus,[data-k=Today]"))today+=left.length;
d.hidden=!vis.length;$(".n",d).textContent=vis.length;$(".peek",d).textContent=vis.slice(0,3).map(text).join(", ");
let on=false;[...ul.children].reverse().forEach((li)=>{if(li.classList.contains("sub")){li.hidden=!on;on=false}else if(!li.hidden)on=true});
let lead=true;[...ul.children].forEach((li)=>{if(!li.hidden){li.classList.toggle("lead",lead);lead=li.classList.contains("sub")}})});
const open=$$("li[data-id]:not(.gone)"),late=open.filter((li)=>li.classList.contains("late")).length;
SUM.textContent=open.length+" open"+(late?" · "+late+" overdue":"");
note.textContent=sel.size?(shown?"":"Nothing matches these filters."):!open.length?"Nothing open.":today?"":"Today is clear.";note.hidden=!note.textContent;
pup.dataset.glad=+(!sel.size&&!today);PUP.schedule();
P.forEach((b)=>b.setAttribute("aria-pressed",sel.has(b.dataset.p)));if(A)A.setAttribute("aria-pressed",!sel.size)};
const parseQuick=${parseQuick};
const stepDate=${stepDate};
const dueLabel=${dueLabel};
const now=()=>{const d=new Date;return new Date(d-d.getTimezoneOffset()*6e4).toISOString().slice(0,10)};
const hint=(t)=>{const p=parseQuick(t,now());return p.due?p.title+" · "+dueLabel(p.due,now()):t};
const more=(li,on)=>{$$("li.open").forEach((x)=>{if(x!==li)more(x,false)});li.classList.toggle("open",on);$(".more",li).setAttribute("aria-expanded",on)};
let mem=[],q=0,busy=false,again=false,held=0,timer;
const queue=()=>{try{return JSON.parse(localStorage.getItem(B+"#queue")||"[]")}catch(e){return mem}};
const keep=(v)=>{mem=v;try{localStorage.setItem(B+"#queue",JSON.stringify(v))}catch(e){}};
const paint=(a)=>{const[id,what]=a.path.split("/");
if(id==="add"){let d=$("#wait");if(!d){d=document.createElement("details");d.id="wait";d.className="sec";d.dataset.k="Waiting to be added";d.open=true;d.innerHTML='<summary>Waiting to be added <span class="n"></span><span class="peek"></span></summary><ul class="sheet list"></ul>';note.before(d)}
const li=document.createElement("li"),t=document.createElement("span");li.className="fin";t.className="t";t.textContent=hint(a.f.title);li.append(t);$("ul",d).append(li);apply();return}
const li=$('li[data-id="'+id+'"]');if(!li)return;
if(what==="edit")$(".t",li).textContent=a.f.title;
else if(what==="focus"){const b=$(".pin button",li);b.setAttribute("aria-pressed",a.f.on==="1");b.value=a.f.on==="1"?"0":"1";more(li,false)}
else if(what==="move"){const was=li.dataset.due,to=stepDate(was,a.f.dir,now());if(!to)return;const due=li.dataset.due=to+was.slice(10);
let d=$(".d",li);if(!d){d=document.createElement("span");d.className="d";$(".m",li).prepend(d)}
d.textContent=dueLabel(due,now());li.classList.remove("late");
["earlier","later"].forEach((x)=>{const b=$('[value="'+x+'"]',li),n=(x==="later"||to>now())&&stepDate(due,x,now());b.disabled=!n;$(".l",b).textContent=n?dueLabel(n,now()):"Earlier"})}
else{more(li,false);li.classList.add("gone");setTimeout(apply,450)}};
try{if(S.getItem(B+"#lost")){S.removeItem(B+"#lost");N.textContent=" · a change could not be made"}}catch(e){}
const send=async()=>{if(busy||!queue().length||queue()[0].at===held)return;busy=true;
const hit=(p,o)=>fetch(B+"/"+p,{cache:"no-store",redirect:"manual",signal:AbortSignal.timeout?AbortSignal.timeout(8000):undefined,...o});
try{const r=await hit("token");if(r.status===401||r.status===404)return location.reload();if(!r.ok)throw 0;const token=await r.text();
for(let a;(a=queue()[0])&&a.at!==held;){const r=await hit(a.path,{method:"POST",body:new URLSearchParams({...a.f,at:a.at,token})});
if(!r.ok&&r.type!=="opaqueredirect"){if(![400,404,409,413].includes(r.status))throw 0;if(r.status!==404)try{again=true;S.setItem(B+"#lost","1")}catch(e){}}
keep(queue().filter((x)=>x.at!==a.at))}
busy=false;N.textContent="";
if(again&&!held&&!$(".t input")&&(!C||C.hidden)){save();location.reload()}else fetch(B).catch(()=>{});
}catch(x){busy=false;again=true;const n=queue().filter((a)=>a.at!==held).length;N.textContent=n?" · "+n+(n===1?" change":" changes")+" waiting to sync":""}};
const free=()=>{clearTimeout(timer);held=0;pup.classList.remove("near");if(T)T.hidden=true};
const act=(path,f)=>{free();const l=queue(),a={path,f,at:Math.max(Date.now(),...l.map((x)=>x.at+1))};keep([...l,a]);if(/add$|focus$/.test(path))again=true;if(/move$/.test(path))q=Date.now();
paint(a);const li=/done$/.test(path)&&$('li[data-id="'+path.split("/")[0]+'"]');
if(li&&T){held=a.at;$("span",T).textContent="Done: "+text(li);$("button",T).onclick=()=>{keep(queue().filter((x)=>x.at!==a.at));free();li.classList.remove("gone");apply();send()};T.hidden=false;pup.classList.toggle("near",spot.getBoundingClientRect().top<0);PUP.react("cheer");timer=setTimeout(()=>{free();send()},${UNDO_MS})}
send()};
apply();
try{const v=JSON.parse(S.getItem(K)||"null");S.removeItem(K);if(v){secs().forEach((d)=>{if(d.dataset.k in v.o)d.open=v.o[d.dataset.k]});const li=v.r&&$('li[data-id="'+v.r+'"]');if(li)more(li,true);scrollTo(0,v.y)}}catch(e){}
const on=P.find((b)=>sel.has(b.dataset.p));if(on){const bar=on.closest(".pillbar");bar.scrollLeft=on.offsetLeft-bar.offsetLeft-60}
if(A)document.addEventListener("click",(e)=>{const b=e.target.closest("button.pill,.tag[data-p]");if(!b)return;
if(b===A)sel.clear();else if(sel.has(b.dataset.p))sel.delete(b.dataset.p);else sel.add(b.dataset.p);
try{localStorage.setItem(W,JSON.stringify([...sel]))}catch(x){}
apply();if(sel.size)secs().forEach((d)=>{if(!d.hidden)d.open=true})});
if(C){const I=$("input",C),L=$("ul",C),plus=$("#plus");let m=[],i=0;
const show=()=>{const t=I.value.trim(),n=t.toLowerCase();
m=t?$$("details li:not(.sub):not(.gone)").filter((li)=>text(li).toLowerCase().includes(n)).slice(0,8):[];
i=Math.max(0,Math.min(i,m.length));
const item=(s,j,...pre)=>{const e=document.createElement("li"),x=document.createElement("span");x.textContent=s;e.append(...pre,x);e.setAttribute("aria-selected",j===i);e.onclick=()=>go(j);return e};
const tip=document.createElement("li");tip.className="tip";tip.textContent="Dates are understood: fix bike tomorrow 3pm";
L.replaceChildren(...(t?[...m.map((li,j)=>item(text(li),j)),item("Add: "+hint(t),m.length,$("svg",plus).cloneNode(true))]:[tip]))};
const close=()=>{C.hidden=true;plus.focus({preventScroll:true})};
const go=(j)=>{const li=m[j];if(li){close();if(li.hidden&&A)A.click();li.closest("details").open=true;li.scrollIntoView({block:"center"});li.animate([{background:"#2fc4ae55"},{background:"transparent"}],1500);return}
const t=I.value.trim();if(!t)return;
close();act("add",{title:t})};
const openC=()=>{C.hidden=false;I.value="";i=0;show();I.focus()};
plus.onclick=openC;
document.addEventListener("keydown",(e)=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="k"){e.preventDefault();if(C.hidden)openC();else close()}else if(!C.hidden&&e.key==="Escape")close();else if(!C.hidden&&e.key==="Tab")e.preventDefault()});
C.onclick=(e)=>{if(e.target===C)close()};
I.oninput=()=>{i=0;show()};
I.onkeydown=(e)=>{const n=m.length+1;if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();i=(i+(e.key==="ArrowDown"?1:n-1))%n;show()}else if(e.key==="Enter"){e.preventDefault();go(i)}}}
const edit=(li)=>{const t=$(".t",li);if($("input",t))return;
const was=t.textContent,f=document.createElement("input");f.value=was;f.maxLength=200;f.setAttribute("aria-label","Task title");t.replaceChildren(f);f.focus();f.select();let end=false;
const fin=(ok)=>{if(end)return;end=true;const v=f.value.trim();t.textContent=was;if(ok&&v&&v!==was)act(li.dataset.id+"/edit",{title:v})};
f.onkeydown=(k)=>{if(k.key==="Enter"){k.preventDefault();fin(true)}else if(k.key==="Escape"){k.stopPropagation();fin(false)}};f.onblur=()=>fin(true)};
document.addEventListener("dblclick",(e)=>{const t=e.target.closest("li[data-id] .t");if(t)edit(t.closest("li"))});
const mouse=matchMedia("(hover:hover) and (pointer:fine)");
document.addEventListener("click",(e)=>{const li=e.target.closest("li[data-id]");if(!li)return;
if(e.target.closest(".ren")){more(li,false);edit(li)}else if(e.target.closest(".more")||(!mouse.matches&&!e.target.closest("button,input"))){more(li,!li.classList.contains("open"));if(li.matches(".open"))li.scrollIntoView({block:"nearest",behavior:"smooth"})}});
setInterval(()=>{if(busy||held||$(".t input")||(C&&!C.hidden)||Date.now()-q<20000)return;save();location.reload()},60000);
document.addEventListener("submit",(e)=>{const f=e.target,b=e.submitter;e.preventDefault();
if(!f.closest(".gone"))act(new URL(f.action).pathname.slice(B.length+1),b&&b.name?{[b.name]:b.value}:{})});
if(queue().length){again=true;queue().forEach(paint);send()}
addEventListener("online",send);document.addEventListener("visibilitychange",()=>{
if(document.hidden&&held){const a=queue().find((x)=>x.at===held);if(a)navigator.sendBeacon(B+"/"+a.path,new URLSearchParams({...a.f,at:a.at,token:C.dataset.token}));free()}
send()});
})();`;

/** The start of every page of this link: the shared look (core/ui.css) and the page's own `css`. Search engines are told not to list it (the server says so in a header too). `live`: without script it refreshes itself. */
const pageStart = (title: string, css: string, base: string, live: boolean): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark">${live ? '<noscript><meta http-equiv="refresh" content="60"></noscript>' : ""}<meta name="robots" content="noindex, nofollow, noarchive"><title>${title}</title><link rel="icon" href="${esc(base)}/favicon.svg" type="image/svg+xml"><link rel="manifest" href="${esc(base)}/manifest.webmanifest"><link rel="apple-touch-icon" href="${esc(base)}/icon-192.png"><meta name="theme-color" content="#0f6c6c" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#062224" media="(prefers-color-scheme: dark)"><style>
${UI_CSS}${css}</style></head><body data-base="${esc(base)}"><main id="app">`;
/** The start of the two pages behind the PIN, with a header: the `title`, the line under it and what stands at its right and left. */
export const pageHead = (title: string, css: string, base: string, line: string, right: string, left = ""): string => `${pageStart(title, css, base, true)}<header class="top">${left}<div class="hello"><h1>${title}</h1>${line}</div>${right}</header>`;
/** The link in each page's header to the other one. */
export const navLink = (href: string, label: string): string => `<a class="link" href="${esc(href)}">${label}</a>`;
const CSS = readFileSync(new URL("./taskspage.css", import.meta.url), "utf8");

/** The whole page for one conversation's list at `now` in `zone`, served at `base`; `done`: link to the page of what was done. `token` is the tick-off forms' CSRF token; without it a row has no button. `nonce` (the response's CSP nonce) switches the script on; without it only <noscript>'s meta refresh remains. */
export function tasksPage(key: string, now: number, zone: string, token?: string, nonce?: string, base = ""): string {
  const open = listItems(key, { limit: 200 }, now, zone);
  const done = listItems(key, { status: "done", limit: 200 }, now, zone).filter((i) => (i.doneAt ?? 0) >= now - WEEK * DAY);
  const c = counts(key, now, zone);
  const g = groupOpen(open, now, zone);
  const plus = nonce && token ? `<button type="button" class="icon-btn" id="plus" title="Find or add a task (Cmd+K)" aria-label="Find or add a task">${icon("plus")}</button>` : "";
  const note = !open.length ? "Nothing open." : g.Today.length || g[FOCUS].length ? "" : "Today is clear.";
  return `${pageHead("Tasks", CSS, base, `<p class="h" data-at="${now}"><span id="sum">${open.length} open${c.overdue ? ` · ${c.overdue} overdue` : ""}</span></p>`, `${navLink(`${base}/done`, "What was done")}${plus}`, nonce ? '<span id="pup"></span>' : "")}
${nonce ? pillBar([...open, ...done]) : ""}<p id="note"${note ? "" : " hidden"}>${note}</p>
${BUCKETS.map((b) => bucket(b, g[b], now, zone, base, token)).join("")}
${section("Done in the last 7 days", done.length, done.map((i) => doneRow(i, now, zone)).join(""), false, " past")}</main>${nonce && token ? `<div id="toast" class="sheet" role="status" hidden><span></span><button type="button">Undo</button></div><div id="cmdk" data-token="${esc(token)}" role="dialog" aria-modal="true" aria-label="Find or add a task" hidden><div class="sheet"><input class="field" type="text" placeholder="Find a task or add one" aria-label="Find a task or add one" maxlength="200" autocomplete="off" enterkeyhint="go"><ul></ul></div></div>` : ""}${nonce ? `${PUP_ART}<script nonce="${nonce}">${SCRIPT}</script>` : ""}</body></html>`;
}

// What only the PIN page has.
const LOCK_CSS = `#app{max-width:400px;padding-top:calc(var(--st) + 14vh)}h1{font-size:28px;margin-bottom:8px}p{margin:0 0 18px;color:var(--on)}label{display:block;margin-bottom:14px;font-size:14px;font-weight:600}.field{margin-top:6px;font-size:22px;letter-spacing:.25em}.btn{margin-top:6px}.err{padding:12px 16px;border-radius:14px;background:var(--sheet);color:var(--warn);font-weight:600}.n{margin-top:20px;font-size:14px}`;

/** The page that asks for the PIN: chosen by whoever opens the link first ("unset"), asked for after that ("set"); "dead" after too many wrong ones; "gone": the link opens nothing (any more). It holds nothing of the conversation's and has no script. */
export function lockPage(base: string, state: "unset" | "set" | "dead" | "gone", problem?: string): string {
  const field = (name: string, label: string, auto: string): string => `<label>${label}<input class="field" name="${name}" type="password" inputmode="numeric" pattern="[0-9]{4,6}" minlength="4" maxlength="6" required autocomplete="${auto}"${name === "pin" ? " autofocus" : ""}></label>`;
  const form = (fields: string, button: string): string => `${problem ? `<p class="err" role="alert">${esc(problem)}</p>` : ""}<form method="post" action="${esc(base)}/pin">${fields}<button class="btn primary wide">${button}</button></form>`;
  const body = {
    unset: `<h1>Choose a PIN</h1><p>This page needs a PIN of 4 to 6 digits. It is asked for on every new device, and again after 30 days. In a group, everyone uses the same one.</p>${form(field("pin", "PIN", "new-password") + field("again", "PIN again", "new-password"), "Set PIN")}<p class="n">Do not send the PIN in the chat this link was posted in. If you forget it, ask there for a new link.</p>`,
    set: `<h1>Enter the PIN</h1>${form(field("pin", "PIN", "current-password"), "Unlock")}<p class="n">Never set one, or forgot it? Ask in the chat for a new link: the old one stops working and you choose a new PIN.</p>`,
    dead: "<h1>Locked</h1><p>There were too many wrong PINs, so this link takes no more. Ask in the chat for a new link and choose a new PIN there.</p>",
    gone: "<h1>This link does not work</h1><p>It may have been replaced. Ask in the chat for the task page.</p>",
  }[state];
  return `${pageStart("Tasks", LOCK_CSS, base, false)}${body}</main></body></html>`;
}
