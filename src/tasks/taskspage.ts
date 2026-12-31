import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { liveConvDb } from "../core/convdb.ts";
import { OWNER_CONV } from "../core/convpaths.ts";
import { OWNER_KEY } from "../core/ownerkey.ts";
import { systemZone } from "../core/timezone.ts";
import { icon, UI_CSS } from "../core/ui.ts";
import { completeItem, counts, dueClass, editItem, effectiveStatus, addItem, getItem, hasEvent, isFocus, listItems, TaskError, type Item } from "./store.ts";
import { parseQuick } from "./quickdate.ts";
import { addDays, daysBetween, dueLabel, localOf, parseLocal, todayIn, wallToUtc } from "./when.ts";
import { BUCKETS, FOCUS, groupOpen, subGroups, type Bucket } from "./render.ts";

// The owner's open tasks as one web page, rendered by code straight from the store (no model). It is read-only except the actions on each open row: a tick-off button, a pair of date buttons (earlier, later), a pin button (focus today) and a rename. The look is core/ui.css, shared with the learning cards, plus taskspage.css. It is served on 127.0.0.1 only; `tailscale serve` (never funnel) puts it on the owner's phone.
// ONLY the owner's conversation is read or changed, never a friend's or a group's list: the admin cannot read friends' data and this page is on the admin's devices (CLAUDE.md §5).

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
function row(it: Item, now: number, zone: string, token?: string, dated = false): string {
  const today = todayIn(now, zone);
  const own = pillsOf(it);
  const id = esc(it.title);
  const late = dueClass(it, now, zone) === "overdue";
  const due = !it.due ? "" : dated && it.due.slice(0, 10) >= today ? it.due.slice(11) : dueLabel(it.due, today);
  const form = (cls: string, action: string, buttons: string): string => `<form class="${cls}" method="post" action="/tasks/${it.id}/${action}"><input type="hidden" name="token" value="${esc(token ?? "")}">${buttons}</form>`;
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

const bucket = (b: Bucket, items: readonly Item[], now: number, zone: string, token?: string): string => {
  const rows = subGroups(b, items, now, zone).map((g) => (g.label ? `<li class="sub">${esc(g.label)}</li>` : "") + g.items.map((i) => row(i, now, zone, token, b === "Today" || b === "This week")).join(""));
  return section(b, items.length, rows.join(""), b === "Today" || b === FOCUS, b === FOCUS ? " focus" : "");
};

/**
 * The one inline script (allowed by the response's CSP nonce, nothing else may run). Every action (a tick, a date button, a pin, a rename by its button or a double click, an add from the Cmd+K / Ctrl+K palette or its + button) goes one way, `act`:
 * into a queue in localStorage with the moment it was made, painted on the page at once, then sent oldest first. It leaves the queue only when the server has it, so what is done while the computer is off or asleep is sent when
 * the page next reaches it: on the next action, on opening or returning to the page, on "online" and on the page's own reload every minute (not while sending or editing, or just after a date button, so a reshuffle does not jump).
 * The token is asked for before sending: the one in a kept page is from before a restart. parseQuick, stepDate and dueLabel are inlined from their own source, so the page shows what the server will do. A pin, an add and anything sent late reload the page.
 * A tick waits UNDO_MS in the queue before it is sent, so "Undo" just takes it out again; any other action, or leaving the page, sends it at once (by a beacon when leaving: it stays queued too, and the server never does one twice).
 * The pill buttons filter the rows client-side (a row shows when it has every selected pill; the selection is kept in localStorage). A reload keeps which sections are open and where it was scrolled (sessionStorage).
 * It registers the service worker (SW below), so an installed app still opens the last copy when the computer is off; a copy older than the reloads says so in the header line. Without script the forms post and the server redirects back.
 */
const UNDO_MS = 6000;
const SCRIPT = String.raw`(()=>{
document.documentElement.classList.add("js");
try{navigator.serviceWorker.register("/sw.js")}catch(e){}
const $=(q,e=document)=>e.querySelector(q),$$=(q,e=document)=>[...e.querySelectorAll(q)];
const H=$(".h"),N=document.createElement("span"),note=$("#note"),SUM=$("#sum"),T=$("#toast"),C=$("#cmdk");H.append(N);
if(Date.now()-H.dataset.at>150000)H.append(" · offline copy of "+new Date(+H.dataset.at).toLocaleString([],{weekday:"short",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}));
const S=sessionStorage,K="tasks-page",secs=()=>$$("details");
const save=()=>{try{const o={};secs().forEach((d)=>{o[d.dataset.k]=d.open});S.setItem(K,JSON.stringify({o,y:scrollY,r:$("li.open")?.dataset.id}))}catch(e){}};
const P=$$("button.pill[data-p]"),A=$("button.pill.all"),W="tasks-pills",sel=new Set;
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
P.forEach((b)=>b.setAttribute("aria-pressed",sel.has(b.dataset.p)));if(A)A.setAttribute("aria-pressed",!sel.size)};
const parseQuick=${parseQuick};
const stepDate=${stepDate};
const dueLabel=${dueLabel};
const now=()=>{const d=new Date;return new Date(d-d.getTimezoneOffset()*6e4).toISOString().slice(0,10)};
const hint=(t)=>{const p=parseQuick(t,now());return p.due?p.title+" · "+dueLabel(p.due,now()):t};
const more=(li,on)=>{$$("li.open").forEach((x)=>{if(x!==li)more(x,false)});li.classList.toggle("open",on);$(".more",li).setAttribute("aria-expanded",on)};
let mem=[],q=0,busy=false,again=false,held=0,timer;
const queue=()=>{try{return JSON.parse(localStorage.getItem("tasks-queue")||"[]")}catch(e){return mem}};
const keep=(v)=>{mem=v;try{localStorage.setItem("tasks-queue",JSON.stringify(v))}catch(e){}};
const paint=(a)=>{const[,,id,what]=a.path.split("/");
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
try{if(S.getItem("tasks-lost")){S.removeItem("tasks-lost");N.textContent=" · a change could not be made"}}catch(e){}
const send=async()=>{if(busy||!queue().length||queue()[0].at===held)return;busy=true;
const hit=(p,o)=>fetch(p,{cache:"no-store",redirect:"manual",signal:AbortSignal.timeout?AbortSignal.timeout(8000):undefined,...o});
try{const r=await hit("/tasks/token");if(!r.ok)throw 0;const token=await r.text();
for(let a;(a=queue()[0])&&a.at!==held;){const r=await hit(a.path,{method:"POST",body:new URLSearchParams({...a.f,at:a.at,token})});
if(!r.ok&&r.type!=="opaqueredirect"){if(![400,404,409,413].includes(r.status))throw 0;if(r.status!==404)try{again=true;S.setItem("tasks-lost","1")}catch(e){}}
keep(queue().filter((x)=>x.at!==a.at))}
busy=false;N.textContent="";
if(again&&!held&&!$(".t input")&&(!C||C.hidden)){save();location.reload()}else fetch("/tasks").catch(()=>{});
}catch(x){busy=false;again=true;const n=queue().filter((a)=>a.at!==held).length;N.textContent=n?" · "+n+(n===1?" change":" changes")+" waiting to sync":""}};
const free=()=>{clearTimeout(timer);held=0;if(T)T.hidden=true};
const act=(path,f)=>{free();const l=queue(),a={path,f,at:Math.max(Date.now(),...l.map((x)=>x.at+1))};keep([...l,a]);if(/add$|focus$/.test(path))again=true;if(/move$/.test(path))q=Date.now();
paint(a);const li=/done$/.test(path)&&$('li[data-id="'+path.split("/")[2]+'"]');
if(li&&T){held=a.at;$("span",T).textContent="Done: "+text(li);$("button",T).onclick=()=>{keep(queue().filter((x)=>x.at!==a.at));free();li.classList.remove("gone");apply();send()};T.hidden=false;timer=setTimeout(()=>{free();send()},${UNDO_MS})}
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
close();act("/tasks/add",{title:t})};
const openC=()=>{C.hidden=false;I.value="";i=0;show();I.focus()};
plus.onclick=openC;
document.addEventListener("keydown",(e)=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="k"){e.preventDefault();if(C.hidden)openC();else close()}else if(!C.hidden&&e.key==="Escape")close();else if(!C.hidden&&e.key==="Tab")e.preventDefault()});
C.onclick=(e)=>{if(e.target===C)close()};
I.oninput=()=>{i=0;show()};
I.onkeydown=(e)=>{const n=m.length+1;if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();i=(i+(e.key==="ArrowDown"?1:n-1))%n;show()}else if(e.key==="Enter"){e.preventDefault();go(i)}}}
const edit=(li)=>{const t=$(".t",li);if($("input",t))return;
const was=t.textContent,f=document.createElement("input");f.value=was;f.maxLength=200;f.setAttribute("aria-label","Task title");t.replaceChildren(f);f.focus();f.select();let end=false;
const fin=(ok)=>{if(end)return;end=true;const v=f.value.trim();t.textContent=was;if(ok&&v&&v!==was)act("/tasks/"+li.dataset.id+"/edit",{title:v})};
f.onkeydown=(k)=>{if(k.key==="Enter"){k.preventDefault();fin(true)}else if(k.key==="Escape"){k.stopPropagation();fin(false)}};f.onblur=()=>fin(true)};
document.addEventListener("dblclick",(e)=>{const t=e.target.closest("li[data-id] .t");if(t)edit(t.closest("li"))});
const mouse=matchMedia("(hover:hover) and (pointer:fine)");
document.addEventListener("click",(e)=>{const li=e.target.closest("li[data-id]");if(!li)return;
if(e.target.closest(".ren")){more(li,false);edit(li)}else if(e.target.closest(".more")||(!mouse.matches&&!e.target.closest("button,input"))){more(li,!li.classList.contains("open"));if(li.matches(".open"))li.scrollIntoView({block:"nearest",behavior:"smooth"})}});
setInterval(()=>{if(busy||held||$(".t input")||(C&&!C.hidden)||Date.now()-q<20000)return;save();location.reload()},60000);
document.addEventListener("submit",(e)=>{const f=e.target,b=e.submitter;e.preventDefault();
if(!f.closest(".gone"))act(new URL(f.action).pathname,b&&b.name?{[b.name]:b.value}:{})});
if(queue().length){again=true;queue().forEach(paint);send()}
addEventListener("online",send);document.addEventListener("visibilitychange",()=>{
if(document.hidden&&held){const a=queue().find((x)=>x.at===held);if(a)navigator.sendBeacon(a.path,new URLSearchParams({...a.f,at:a.at,token:C.dataset.token}));free()}
send()});
})();`;

/** The start of both pages of this server: the shared look (core/ui.css), the page's own `css`, and a header with its `title`, the line under it and what stands at its right. */
export const pageHead = (title: string, css: string, line: string, right: string): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><noscript><meta http-equiv="refresh" content="60"></noscript><title>${title}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="manifest" href="/tasks.webmanifest"><link rel="apple-touch-icon" href="/icon-192.png"><meta name="theme-color" content="#0f6c6c" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#062224" media="(prefers-color-scheme: dark)"><style>
${UI_CSS}${css}</style></head><body><main id="app"><header class="top"><div class="hello"><h1>${title}</h1>${line}</div>${right}</header>`;
const CSS = readFileSync(new URL("./taskspage.css", import.meta.url), "utf8");

/** The whole page for one conversation's list at `now` in `zone`. `token` is the tick-off forms' CSRF token; without it a row has no button. `nonce` (the response's CSP nonce) switches the script on; without it only <noscript>'s meta refresh remains. */
export function tasksPage(key: string, now: number, zone: string, token?: string, nonce?: string): string {
  const open = listItems(key, { limit: 200 }, now, zone);
  const done = listItems(key, { status: "done", limit: 200 }, now, zone).filter((i) => (i.doneAt ?? 0) >= now - WEEK * DAY);
  const c = counts(key, now, zone);
  const g = groupOpen(open, now, zone);
  const plus = nonce && token ? `<button type="button" class="icon-btn" id="plus" title="Find or add a task (Cmd+K)" aria-label="Find or add a task">${icon("plus")}</button>` : "";
  const note = !open.length ? "Nothing open." : g.Today.length || g[FOCUS].length ? "" : "Today is clear.";
  return `${pageHead("Tasks", CSS, `<p class="h" data-at="${now}"><span id="sum">${open.length} open${c.overdue ? ` · ${c.overdue} overdue` : ""}</span></p>`, `<a class="link" href="/done">What was done</a>${plus}`)}
${nonce ? pillBar([...open, ...done]) : ""}<p id="note"${note ? "" : " hidden"}>${note}</p>
${BUCKETS.map((b) => bucket(b, g[b], now, zone, token)).join("")}
${section("Done in the last 7 days", done.length, done.map((i) => doneRow(i, now, zone)).join(""), false, " past")}</main>${nonce && token ? `<div id="toast" class="sheet" role="status" hidden><span></span><button type="button">Undo</button></div><div id="cmdk" data-token="${esc(token)}" role="dialog" aria-modal="true" aria-label="Find or add a task" hidden><div class="sheet"><input class="field" type="text" placeholder="Find a task or add one" aria-label="Find a task or add one" maxlength="200" autocomplete="off" enterkeyhint="go"><ul></ul></div></div>` : ""}${nonce ? `<script nonce="${nonce}">${SCRIPT}</script>` : ""}</body></html>`;
}

/** The tab icon: a tick in a rounded square, mid-tone colours that read on light and dark tabs. Served by the page itself; nothing is loaded from outside. */
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#2e7d6b"/><path d="M8 17l5.5 5.5L24 10.5" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** Installable as an app (Android's "Install app", iOS "Add to Home Screen"): it opens the task page; the icons are the favicon rendered to PNG (a maskable one too). */
const APP_ICONS: Record<string, Buffer> = Object.fromEntries(["icon-192", "icon-512", "icon-maskable"].map((n) => [`/${n}.png`, readFileSync(new URL(`./${n}.png`, import.meta.url))]));
const MANIFEST = JSON.stringify({
  id: "/tasks",
  start_url: "/tasks",
  scope: "/",
  name: "Tasks",
  short_name: "Tasks",
  display: "standalone",
  background_color: "#2e7d6b",
  theme_color: "#2e7d6b",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "/icon-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});

/**
 * The service worker, so the page opens when the computer is off or out of reach: each GET of a page (/tasks, /done) or its icon and manifest goes to the network first and its answer is kept in the browser's cache on the
 * device; when the network fails, or has not answered in 4 seconds, the last kept copy is shown (and the network answer, if it comes, still replaces it). Nothing else is touched: a POST always goes to the network
 * (the page's script queues the actions). The copy stays on the device only, like the page itself.
 */
const SW = String.raw`const C="tasks-v1",KEEP=["/tasks","/done","/favicon.svg","/tasks.webmanifest","/icon-192.png","/icon-512.png","/icon-maskable.png"];
self.addEventListener("install",()=>self.skipWaiting());
self.addEventListener("activate",(e)=>e.waitUntil(clients.claim()));
self.addEventListener("fetch",(e)=>{const r=e.request,u=new URL(r.url);if(r.method!=="GET"||u.origin!==location.origin||!KEEP.includes(u.pathname))return;
const net=caches.open(C).then((c)=>fetch(r).then((res)=>{if(res.ok&&res.type==="basic")return c.put(u.pathname,res.clone()).then(()=>res,()=>res);return res}));
e.waitUntil(net.catch(()=>{}));
e.respondWith(caches.match(u.pathname).then((old)=>old?Promise.race([net,new Promise((ok)=>setTimeout(()=>ok(old),4000))]).then((res)=>res.ok?res:old,()=>old):net))});`;

/** default-src 'none' stays. The one script runs only with this response's nonce (no 'unsafe-inline' for scripts, nothing external) and may fetch only from the page's own origin; a response without a nonce runs no script. */
const csp = (nonce?: string): string => `default-src 'none'; ${nonce ? `script-src 'nonce-${nonce}'; connect-src 'self'; worker-src 'self'; ` : ""}img-src 'self'; manifest-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

const HEADERS = {
  "content-security-policy": csp(),
  "cache-control": "no-store",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
};

/** Host: 127.0.0.1 or localhost (bare or on the page's own port), or a tailnet name (what `tailscale serve` forwards, any port). */
function hostAllowed(host: string | undefined, port: number | undefined): boolean {
  const m = /^([a-z0-9.-]+)(?::(\d+))?$/i.exec(host ?? "");
  if (!m) return false;
  const name = m[1]!.toLowerCase();
  if (name === "127.0.0.1" || name === "localhost") return m[2] === undefined || Number(m[2]) === port;
  return name.endsWith(".ts.net");
}

/** The Origin a browser sends from this page: http on the loopback names, https on a tailnet name, always the Host the request came to. */
const ownOrigin = (host: string): string => `${/^(127\.0\.0\.1|localhost)(:|$)/i.test(host) ? "http" : "https"}://${host.toLowerCase()}`;

const BODY_MAX = 4096; // (a title of 200 characters, percent-encoded)
const sameToken = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/** Adds a task with this title to the owner's list (the palette's "Add task"), as the add_task tool does. */
function addTask(title: string, due: string | undefined, now: number): void {
  addItem({ key: OWNER_KEY, zone: systemZone(), by: "owner", origin: "owner", source: "chat", now, why: { text: "added on the task page" } }, { kind: "task", title, due });
}

/** The tick-off: completed by the store function the complete_task tool uses (repeats, events, the journal line), in the owner's conversation only. False when the id is not one of the owner's open tasks. */
function tickOff(id: number, now: number): boolean {
  const it = getItem(OWNER_KEY, id);
  if (it?.doneAt !== undefined && it.doneAt >= now) return true; // (ticked while the computer was off, and done since in another way: a repeating task must not skip a date)
  if (!it || effectiveStatus(it, now) !== "open") return false;
  completeItem({ key: OWNER_KEY, zone: systemZone(), by: "owner", origin: "owner", source: "chat", now, why: { text: "ticked off on the task page" } }, id);
  return true;
}

/** Moves one of the owner's open tasks by `stepDate`'s rule, through the store function the update_task tool uses. Its time stays, its reminder moves by the same days (not into the past, where it would fire at once), and a date after today drops the focus mark. False when the id is not one of the owner's open tasks. */
function moveTask(id: number, dir: Dir, now: number): boolean {
  const zone = systemZone();
  const it = getItem(OWNER_KEY, id);
  if (!it || effectiveStatus(it, now) !== "open") return false;
  const today = todayIn(now, zone);
  const date = stepDate(it.due, dir, today);
  if (!date) return true;
  const old = it.due ? parseLocal(it.due) : undefined;
  const at = it.remindAt !== undefined && old ? localOf(it.remindAt, zone) : undefined; // (a dateless task's reminder has no due to move with)
  const remindAt = at && wallToUtc(zone, addDays(at.date, daysBetween(old!.date, date)), at.time);
  editItem(
    { key: OWNER_KEY, zone, by: "owner", origin: "owner", source: "chat", now, why: { text: "moved on the task page" } },
    id,
    { due: old?.time ? `${date}T${old.time}` : date, ...(remindAt !== undefined && remindAt > Date.now() ? { remindAt } : {}), ...(date > today ? { focus: false } : {}) },
  );
  return true;
}

/** Renames one of the owner's open tasks (a title over the store's limit is refused there). False when the id is not one of the owner's open tasks. */
function renameTask(id: number, title: string, now: number): boolean {
  const it = getItem(OWNER_KEY, id);
  if (!it || effectiveStatus(it, now) !== "open") return false;
  if (it.title !== title) editItem({ key: OWNER_KEY, zone: systemZone(), by: "owner", origin: "owner", source: "chat", now, why: { text: "renamed on the task page" } }, id, { title });
  return true;
}

/** Pins or unpins one of the owner's open tasks (the date stays). Nothing is written, and nothing journalled, when it is already as wanted. False when the id is not one of the owner's open tasks. */
function focusTask(id: number, on: boolean, now: number): boolean {
  const zone = systemZone();
  const it = getItem(OWNER_KEY, id);
  if (!it || effectiveStatus(it, now) !== "open") return false;
  if (isFocus(it, todayIn(now, zone)) === on) return true;
  try {
    editItem({ key: OWNER_KEY, zone, by: "owner", origin: "owner", source: "chat", now, why: { text: on ? "pinned on the task page" : "unpinned on the task page" } }, id, { focus: on });
  } catch (e) {
    if (!(e instanceof TaskError)) throw e;
  }
  return true;
}

/** The second page, what was done on its own (conversation/donepage.ts): `read` renders it for the CSRF token and nonce; `undo` reverses the journal line made at that time, true when it did. */
export interface DonePage {
  read: (token: string, nonce: string) => string;
  undo: (at: number) => Promise<boolean>;
}

/**
 * GET /tasks (the page), GET /done (what was done, when `done` is given), GET /healthz, the app's GET /tasks.webmanifest, /sw.js and icons, HEAD likewise, and the actions POST /tasks/<id>/done, POST /tasks/<id>/move (dir=earlier|later), POST /tasks/add (title=...; adds a task), POST /tasks/<id>/edit (title=...; renames an open task), POST /tasks/<id>/focus (on=1 pins to focus today, on=0 unpins) and POST /done/<at>/undo, each answered with a redirect; GET /tasks/token is the token below; any other path is 404, any other method 405.
 * `read` renders the page for this process's CSRF token; `tick` completes one of the owner's open tasks and says whether it did; `move` moves one's date (false: not an open task of the owner's); `focus` pins or unpins one (false: not an open task of the owner's).
 * A task action may say when it was made (`at`, epoch ms): one made while the computer was off counts for its own day, and one sent again because its answer was lost is not done twice (the history has it).
 * A POST needs the right Host, an Origin equal to the page's own, a form content type, a tiny body and the token; every CSRF failure gets the same 403.
 */
export function tasksPageServer(read: (token: string, nonce: string) => string = (t, n) => tasksPage(OWNER_KEY, Date.now(), systemZone(), t, n), tick: (id: number, now: number) => boolean = tickOff, done?: DonePage, move: (id: number, dir: Dir, now: number) => boolean = moveTask, focus: (id: number, on: boolean, now: number) => boolean = focusTask, add: (title: string, due: string | undefined, now: number) => void = addTask, rename: (id: number, title: string, now: number) => boolean = renameTask): Server {
  const token = randomBytes(32).toString("hex"); // per process: a page from before a restart asks for the new one (GET /tasks/token) before it posts
  return createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]!;
    const send = (status: number, type: string, body: string, extra: Record<string, string> = {}): void => {
      res.writeHead(status, { ...HEADERS, "content-type": `${type}; charset=utf-8`, ...extra });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    const host = req.headers.host;
    if (!hostAllowed(host, req.socket.localPort)) return send(421, "text/plain", "misdirected request"); // (DNS rebinding: a web page may point its own name at 127.0.0.1)
    if (req.method === "POST") {
      const m = /^\/tasks\/(\d{1,9})\/(done|move|focus|edit)$/.exec(path);
      const isAdd = path === "/tasks/add";
      const u = done ? /^\/done\/(\d{1,16})\/undo$/.exec(path) : null;
      if (!m && !u && !isAdd) return send(405, "text/plain", "method not allowed", { allow: "GET, HEAD" });
      const forbidden = (): void => send(403, "text/plain", "forbidden");
      if (req.headers.origin?.toLowerCase() !== ownOrigin(host!)) return forbidden(); // (another website's POST carries its own Origin; none at all is refused too)
      if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return send(415, "text/plain", "unsupported media type");
      const chunks: Buffer[] = [];
      let size = 0;
      let over = false;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > BODY_MAX) over = true;
        else chunks.push(c);
      });
      req.on("end", async () => {
        if (over) return send(413, "text/plain", "too large", { connection: "close" });
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (!sameToken(form.get("token") ?? "", token)) return forbidden();
        if (!liveConvDb(OWNER_CONV)) return send(503, "text/plain", "that cannot be done right now"); // (its database is being repaired: the page keeps the action and sends it again)
        const at = form.get("at");
        if (at !== null && !/^[1-9]\d{11,12}$/.test(at)) return send(400, "text/plain", "bad request");
        const now = at === null || Number(at) > Date.now() + 60_000 ? Date.now() : Number(at); // (a phone's clock may be a little ahead)
        try {
          if (at !== null && !u && hasEvent(OWNER_KEY, now, "owner")) {
            // sent before, and the answer was lost
          } else if (isAdd) {
            const raw = form.get("title")?.trim();
            if (!raw) return send(400, "text/plain", "bad request");
            const { title, due } = parseQuick(raw, todayIn(now, systemZone())); // (the same reader as the palette's preview)
            add(title, due, now);
          } else if (m?.[2] === "move") {
            const dir = form.get("dir");
            if (dir !== "earlier" && dir !== "later") return send(400, "text/plain", "bad request");
            if (!move(Number(m[1]), dir, now)) return send(404, "text/plain", "not found");
          } else if (m?.[2] === "edit") {
            const title = form.get("title")?.trim();
            if (!title) return send(400, "text/plain", "bad request");
            if (!rename(Number(m[1]), title, now)) return send(404, "text/plain", "not found");
          } else if (m?.[2] === "focus") {
            const on = form.get("on");
            if (on !== "1" && on !== "0") return send(400, "text/plain", "bad request");
            if (!focus(Number(m[1]), on === "1", now)) return send(404, "text/plain", "not found");
          } else if (!(m ? tick(Number(m[1]), now) : await done!.undo(Number(u![1])))) return send(404, "text/plain", "not found");
        } catch (e) {
          console.error(`tasks page: ${(e as Error).message}`);
          if (e instanceof TaskError) return send(409, "text/plain", "that cannot be done"); // (refused for good: the page drops it and says so)
          return send(500, "text/plain", "that cannot be done right now");
        }
        send(303, "text/plain", "done", { location: m ? "/tasks" : "/done" });
      });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(405, "text/plain", "method not allowed", { allow: "GET, HEAD, POST" });
    if (path === "/favicon.svg" || path === "/favicon.ico") return send(200, "image/svg+xml", FAVICON, { "cache-control": "public, max-age=86400" }); // (browsers ask for the .ico unasked)
    if (path === "/tasks/token") return send(200, "text/plain", token); // (as readable as the page that carries it: this Host only, and no other origin can read an answer)
    if (path === "/healthz") return send(200, "text/plain", "ok");
    if (path === "/tasks.webmanifest") return send(200, "application/manifest+json", MANIFEST);
    if (path === "/sw.js") return send(200, "text/javascript", SW, { "content-security-policy": "default-src 'none'; connect-src 'self'" }); // (the worker's own CSP: it fetches only this origin)
    const png = APP_ICONS[path];
    if (png) {
      res.writeHead(200, { ...HEADERS, "content-type": "image/png", "cache-control": "public, max-age=86400" });
      return res.end(req.method === "HEAD" ? undefined : png);
    }
    if (path !== "/tasks" && !(done && path === "/done")) return send(404, "text/plain", "not found");
    try {
      const nonce = randomBytes(16).toString("base64"); // per response
      send(200, "text/html", (path === "/done" ? done!.read : read)(token, nonce), { "content-security-policy": csp(nonce) });
    } catch (e) {
      console.error(`tasks page: ${(e as Error).message}`);
      send(500, "text/plain", "the list cannot be read right now");
    }
  });
}

/** Start it on 127.0.0.1 and nowhere else; a port in use is logged and the agent carries on. */
export function startTasksPage(port: number, done?: DonePage): Server {
  const s = tasksPageServer(undefined, undefined, done);
  s.on("error", (e) => console.error(`tasks page: ${e.message}`));
  s.listen(port, "127.0.0.1");
  return s;
}
