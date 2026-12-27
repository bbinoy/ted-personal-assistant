import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { liveConvDb } from "../core/convdb.ts";
import { OWNER_CONV } from "../core/convpaths.ts";
import { OWNER_KEY } from "../core/ownerkey.ts";
import { systemZone } from "../core/timezone.ts";
import { completeItem, counts, dueClass, editItem, effectiveStatus, addItem, getItem, hasEvent, isFocus, listItems, TaskError, type Item } from "./store.ts";
import { parseQuick } from "./quickdate.ts";
import { addDays, daysBetween, localOf, parseLocal, showLocal, todayIn, wallToUtc } from "./when.ts";
import { BUCKETS, FOCUS, groupOpen, subGroups, type Bucket } from "./render.ts";

// The owner's open tasks as one web page, rendered by code straight from the store (no model). It is read-only except three actions on each open row: a tick-off button, a pair of date buttons (earlier, later) and a pin button (focus today). It is served on 127.0.0.1 only; `tailscale serve` (never funnel) puts it on the owner's phone.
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

/** What the page shows of a task's date and its date buttons: the words, whether it is late, and whether "earlier" does anything. */
function dateView(it: Item, now: number, zone: string): { due: string; late: boolean; canEarlier: boolean } {
  const today = todayIn(now, zone);
  return { due: it.due ? showLocal(it.due, today) : "", late: dueClass(it, now, zone) === "overdue", canEarlier: stepDate(it.due, "earlier", today) !== undefined };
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

/** The pill bar, one filter group of two rows: "all" (pressed when nothing is selected) then every other pill the shown tasks have with its count, and below it the people on their own single line that scrolls sideways (left out when there are none), so many people do not fill the page. Within a row the most used comes first, ties by label. Without script it does nothing, so the caller leaves it out. */
function pillBar(items: readonly Item[]): string {
  const n = new Map<string, { pill: Pill; count: number }>();
  for (const it of items) for (const p of pillsOf(it)) n.set(p.id, { pill: p, count: (n.get(p.id)?.count ?? 0) + 1 });
  if (!n.size) return "";
  const all = [...n.values()].sort((a, b) => b.count - a.count || a.pill.label.localeCompare(b.pill.label));
  const btns = (xs: typeof all): string => xs.map((x) => `<button type="button" class="pill ${hue(x.pill.id)}" data-p="${esc(x.pill.id)}" aria-pressed="false">${esc(x.pill.label)} <span class="n">${x.count}</span></button>`).join("");
  const people = all.filter((x) => x.pill.id.startsWith("p:"));
  return `<div class="pillbar" role="group" aria-label="Filter tasks"><div class="pills"><button type="button" class="pill all" aria-pressed="true">all</button>${btns(all.filter((x) => !x.pill.id.startsWith("p:")))}</div>${people.length ? `<div class="pills people">${btns(people)}</div>` : ""}</div>`;
}

function row(it: Item, now: number, zone: string, token?: string): string {
  const { due, late, canEarlier } = dateView(it, now, zone);
  const own = pillsOf(it);
  const pills = own.map((p) => p.id);
  const tick = token === undefined ? "" : `<form class="tick" method="post" action="/tasks/${it.id}/done"><input type="hidden" name="token" value="${esc(token)}"><button title="Mark done" aria-label="Mark done: ${esc(it.title)}">&#10003;</button></form>`;
  const step = (dir: Dir, sign: string, off = false): string => `<button name="dir" value="${dir}" title="Move ${dir}" aria-label="Move ${dir}: ${esc(it.title)}"${off ? " disabled" : ""}>${sign}</button>`;
  const pinned = isFocus(it, todayIn(now, zone));
  const pinTitle = pinned ? "Unpin from focus today" : "Pin to focus today";
  const pin = `<form class="pin" method="post" action="/tasks/${it.id}/focus"><input type="hidden" name="token" value="${esc(token ?? "")}"><button name="on" value="${pinned ? 0 : 1}" title="${pinTitle}" aria-label="${pinned ? "Unpin from" : "Pin to"} focus today: ${esc(it.title)}" aria-pressed="${pinned}">&#128204;</button></form>`;
  const move = token === undefined ? "" : `<div class="steps"><form class="step" method="post" action="/tasks/${it.id}/move"><input type="hidden" name="token" value="${esc(token)}">${step("earlier", "&#8249;", !canEarlier)}${step("later", "&#8250;")}</form>${pin}</div>`;
  return `<li class="${[late ? "late" : "", it.urgent ? "urgent" : ""].filter(Boolean).join(" ")}"${token === undefined ? "" : ` data-id="${it.id}" data-due="${esc(it.due ?? "")}"`}${pills.length ? ` data-pills="${esc(JSON.stringify(pills))}"` : ""}>${tick}<div class="b"><span class="t">${esc(it.title)}</span>${due ? ` <span class="d">${esc(due)}</span>` : ""}<br>${move}<span class="m">${own.map((p) => `<span class="tag ${hue(p.id)}" data-p="${esc(p.id)}">${esc(p.label)}</span>`).join("")}</span></div></li>`;
}

const block = (title: string, items: readonly Item[], now: number, zone: string, open: boolean, token?: string): string => {
  if (!items.length) return "";
  const rows = (xs: readonly Item[]): string => xs.map((i) => row(i, now, zone, token)).join("");
  const body = (BUCKETS as readonly string[]).includes(title) ? subGroups(title as Bucket, items, now, zone).map((g) => (g.label ? `<li class="sub">${esc(g.label)}</li>` : "") + rows(g.items)).join("") : rows(items);
  return `<details${open ? " open" : ""}${title === FOCUS ? ' class="focus"' : ""}><summary>${esc(title)} (${items.length})</summary><ul>${body}</ul></details>`;
};

/**
 * The one inline script (allowed by the response's CSP nonce, nothing else may run). Every action (a tick, a date button, a pin, a rename on double click, an add from the Cmd+K / Ctrl+K palette or its + button) goes one way, `act`:
 * into a queue in localStorage with the moment it was made, painted on the page at once, then sent oldest first. It leaves the queue only when the server has it, so what is done while the computer is off or asleep is sent when
 * the page next reaches it: on the next action, on opening or returning to the page, on "online" and on the page's own reload every minute (not while sending or editing, or just after a date button, so a reshuffle does not jump).
 * The token is asked for before sending: the one in a kept page is from before a restart. parseQuick and stepDate are inlined from their own source, so the page shows what the server will do. A pin, an add and anything sent late reload the page.
 * The pill buttons filter the rows client-side (a row shows when it has every selected pill; the selection is kept in localStorage). A reload keeps which sections are open and where it was scrolled (sessionStorage).
 * It registers the service worker (SW below), so an installed app still opens the last copy when the computer is off; a copy older than the reloads says so in the header line. Without script the forms post and the server redirects back.
 */
const SCRIPT = String.raw`(()=>{
try{navigator.serviceWorker.register("/sw.js")}catch(e){}
const H=document.querySelector(".h[data-at]");if(H&&Date.now()-H.dataset.at>150000)H.append(" · offline copy of "+new Date(+H.dataset.at).toLocaleDateString([],{weekday:"short",day:"numeric",month:"short"}));
const S=sessionStorage,K="tasks-page",k=(d)=>d.querySelector("summary").textContent.replace(/ \(\d+\)$/,"");
const save=()=>{try{const o={};document.querySelectorAll("details").forEach((d)=>{o[k(d)]=d.open});S.setItem(K,JSON.stringify({o,y:scrollY}))}catch(e){}};
try{const v=JSON.parse(S.getItem(K)||"null");S.removeItem(K);if(v){document.querySelectorAll("details").forEach((d)=>{if(k(d) in v.o)d.open=v.o[k(d)]});scrollTo(0,v.y)}}catch(e){}
const P=[...document.querySelectorAll("button.pill[data-p]")],A=document.querySelector("button.pill.all"),W="tasks-pills",sel=new Set;
try{const ok=new Set(P.map((b)=>b.dataset.p));JSON.parse(localStorage.getItem(W)||"[]").forEach((x)=>{if(ok.has(x))sel.add(x)})}catch(e){}
const apply=()=>{
document.querySelectorAll("li:not(.sub)").forEach((li)=>{const h=JSON.parse(li.dataset.pills||"[]");li.hidden=![...sel].every((x)=>h.includes(x))});
document.querySelectorAll("details").forEach((d)=>{const n=[...d.querySelectorAll("li:not(.sub)")].filter((li)=>!li.hidden).length,s=d.querySelector("summary");d.hidden=!n;s.textContent=s.textContent.replace(/\(\d+\)$/,"("+n+")");let on=false;[...d.querySelectorAll("li")].reverse().forEach((li)=>{if(li.classList.contains("sub")){li.hidden=!on;on=false}else if(!li.hidden)on=true})});
P.forEach((b)=>b.setAttribute("aria-pressed",sel.has(b.dataset.p)));if(A)A.setAttribute("aria-pressed",!sel.size);
};
const parseQuick=${parseQuick};
const stepDate=${stepDate};
const C=document.getElementById("cmdk"),now=()=>{const d=new Date;return new Date(d-d.getTimezoneOffset()*6e4).toISOString().slice(0,10)};
const day=(s)=>{const[y,m,d]=s.split("-").map(Number);return["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][new Date(s).getUTCDay()]+" "+d+" "+["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][m-1]+(y!==+now().slice(0,4)?" "+y:"")};
const hint=(t)=>{const p=parseQuick(t,now());if(!p.due)return t;const[a,h]=p.due.split("T"),g=(Date.parse(a)-Date.parse(now()))/864e5,r=g===0?"today":g===1?"tomorrow":"";return p.title+" · due "+(r?r+" ("+day(a)+")":day(a))+(h?" at "+h:"")};
let mem=[],q=0,busy=false,again=false;
const queue=()=>{try{return JSON.parse(localStorage.getItem("tasks-queue")||"[]")}catch(e){return mem}};
const keep=(v)=>{mem=v;try{localStorage.setItem("tasks-queue",JSON.stringify(v))}catch(e){}};
const paint=(a)=>{const[,,id,what]=a.path.split("/");
if(id==="add"){let d=document.getElementById("wait");if(!d){d=document.createElement("details");d.id="wait";d.open=true;d.append(document.createElement("summary"),document.createElement("ul"));H.after(d)}
const li=document.createElement("li"),t=document.createElement("span"),b=document.createElement("div");t.className="t";t.textContent=hint(a.f.title);b.className="b";b.append(t);li.append(b);const u=d.querySelector("ul");u.append(li);d.querySelector("summary").textContent="Waiting to be added ("+u.children.length+")";return}
const li=document.querySelector('li[data-id="'+id+'"]');if(!li)return;
if(what==="edit")li.querySelector(".t").textContent=a.f.title;
else if(what==="focus"){const b=li.querySelector(".pin button");b.setAttribute("aria-pressed",a.f.on==="1");b.value=a.f.on==="1"?"0":"1"}
else if(what==="move"){const was=li.dataset.due,to=stepDate(was,a.f.dir,now());if(!to)return;const due=li.dataset.due=to+was.slice(10);
let d=li.querySelector(".d");if(!d){d=document.createElement("span");d.className="d";li.querySelector(".t").after(" ",d)}
d.textContent=day(to)+was.slice(10).replace("T"," ");li.classList.remove("late");li.querySelector('[value="earlier"]').disabled=!stepDate(due,"earlier",now())}
else{const d=li.closest("details"),ul=li.parentNode;li.classList.add("gone");
setTimeout(()=>{li.remove();ul.querySelectorAll("li.sub").forEach((h)=>{const x=h.nextElementSibling;if(!x||x.classList.contains("sub"))h.remove()});if(!ul.querySelector("li:not(.sub)"))d.remove();else apply()},300)}};
const N=document.createElement("span");if(H)H.append(N);
try{if(S.getItem("tasks-lost")){S.removeItem("tasks-lost");N.textContent=" · a change could not be made"}}catch(e){}
const send=async()=>{if(busy||!queue().length)return;busy=true;
const hit=(p,o)=>fetch(p,{cache:"no-store",redirect:"manual",signal:AbortSignal.timeout?AbortSignal.timeout(8000):undefined,...o});
try{const r=await hit("/tasks/token");if(!r.ok)throw 0;const token=await r.text();
for(let a;(a=queue()[0]);){const r=await hit(a.path,{method:"POST",body:new URLSearchParams({...a.f,at:a.at,token})});
if(!r.ok&&r.type!=="opaqueredirect"){if(![400,404,409,413].includes(r.status))throw 0;if(r.status!==404)try{again=true;S.setItem("tasks-lost","1")}catch(e){}}
keep(queue().filter((x)=>x.at!==a.at))}
busy=false;N.textContent="";
if(again&&!document.querySelector("input.edit")&&(!C||C.hidden)){save();location.reload()}else fetch("/tasks").catch(()=>{});
}catch(x){busy=false;again=true;const n=queue().length;N.textContent=" · "+n+(n===1?" change":" changes")+" waiting to sync"}};
const act=(path,f)=>{const l=queue(),a={path,f,at:Math.max(Date.now(),...l.map((x)=>x.at+1))};keep([...l,a]);if(/add$|focus$/.test(path))again=true;if(/move$/.test(path))q=Date.now();paint(a);send()};
if(A){apply();document.addEventListener("click",(e)=>{const b=e.target.closest&&e.target.closest("button.pill,.tag[data-p]");if(!b)return;
if(b===A)sel.clear();else if(sel.has(b.dataset.p))sel.delete(b.dataset.p);else sel.add(b.dataset.p);
try{localStorage.setItem(W,JSON.stringify([...sel]))}catch(x){}
apply();if(sel.size)document.querySelectorAll("details:not([hidden])").forEach((d)=>{d.open=true})})}
if(C){const I=C.querySelector("input"),L=C.querySelector("ul");let m=[],i=0;
const show=()=>{const t=I.value.trim(),n=t.toLowerCase();
m=t?[...document.querySelectorAll("details li:not(.sub)")].filter((li)=>li.querySelector(".t").textContent.toLowerCase().includes(n)).slice(0,8):[];
i=Math.max(0,Math.min(i,m.length-1));
L.replaceChildren(...m.map((li,j)=>{const e=document.createElement("li");e.textContent=li.querySelector(".t").textContent;e.setAttribute("aria-selected",j===i);e.onclick=()=>go(j);return e}),...(t&&!m.length?[Object.assign(document.createElement("li"),{textContent:"Enter to add: "+hint(t),className:"hint"})]:[]))};
const close=()=>{C.hidden=true};
const go=(j)=>{const li=m[j];if(li){close();if(li.hidden&&A)A.click();const d=li.closest("details");d.open=true;li.scrollIntoView({block:"center"});li.animate([{background:"#2e7d6b66"},{background:"transparent"}],1500);return}
const t=I.value.trim();if(!t)return;
close();act("/tasks/add",{title:t})};
const openC=()=>{C.hidden=false;I.value="";i=0;show();I.focus()};
const plus=document.getElementById("plus");if(plus)plus.onclick=openC;
document.addEventListener("keydown",(e)=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="k"){e.preventDefault();if(C.hidden)openC();else close()}else if(!C.hidden&&e.key==="Escape")close()});
C.onclick=(e)=>{if(e.target===C)close()};
I.oninput=()=>{i=0;show()};
I.onkeydown=(e)=>{const n=m.length;if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();if(n){i=(i+(e.key==="ArrowDown"?1:n-1))%n;show()}}else if(e.key==="Enter"){e.preventDefault();go(i)}}}
document.addEventListener("dblclick",(e)=>{const t=e.target.closest&&e.target.closest("li[data-id] .t");if(!t||t.querySelector("input"))return;
const was=t.textContent,f=document.createElement("input");f.className="edit";f.value=was;f.maxLength=200;f.setAttribute("aria-label","Task title");t.replaceChildren(f);f.focus();f.select();let end=false;
const fin=(ok)=>{if(end)return;end=true;const v=f.value.trim();t.textContent=was;if(ok&&v&&v!==was)act("/tasks/"+t.closest("li").dataset.id+"/edit",{title:v})};
f.onkeydown=(k)=>{if(k.key==="Enter"){k.preventDefault();fin(true)}else if(k.key==="Escape"){k.stopPropagation();fin(false)}};f.onblur=()=>fin(true)});
setInterval(()=>{if(busy||document.querySelector("input.edit")||Date.now()-q<20000)return;save();location.reload()},60000);
document.addEventListener("submit",(e)=>{const f=e.target,b=e.submitter;e.preventDefault();
if(!f.closest(".gone"))act(new URL(f.action).pathname,b&&b.name?{[b.name]:b.value}:{})});
if(queue().length){again=true;queue().forEach(paint);send()}
addEventListener("online",send);document.addEventListener("visibilitychange",()=>{if(!document.hidden)send()});
})();`;

/** The look both pages share (the task page and the page of what Ted did): colours that follow light and dark, one column that fits a phone, the header line and the link between the pages. */
export const BASE_CSS = String.raw`:root{color-scheme:light dark;--red:#c62828;--amber:#b26a00}@media(prefers-color-scheme:dark){:root{--red:#ff6b6b;--amber:#ffb74d}}
body{font:16px/1.4 system-ui,sans-serif;max-width:40rem;margin:0 auto;padding:1rem}h1{font-size:1.2rem;margin:.2rem 0}.nav{float:right;font-size:.9rem}.nav a{color:inherit}`;
/** The link in each page's header to the other one. */
export const navLink = (to: "/tasks" | "/done"): string => `<a class="nav" href="${to}">${to === "/done" ? "What was done" : "Tasks"}</a>`;

/** The whole page for one conversation's list at `now` in `zone`. `token` is the tick-off forms' CSRF token; without it a row has no button. `nonce` (the response's CSP nonce) switches the script on; without it only <noscript>'s meta refresh remains. */
export function tasksPage(key: string, now: number, zone: string, token?: string, nonce?: string): string {
  const open = listItems(key, { limit: 200 }, now, zone);
  const done = listItems(key, { status: "done", limit: 200 }, now, zone).filter((i) => (i.doneAt ?? 0) >= now - WEEK * DAY);
  const c = counts(key, now, zone);
  const g = groupOpen(open, now, zone);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><noscript><meta http-equiv="refresh" content="60"></noscript><title>Tasks</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="manifest" href="/tasks.webmanifest"><link rel="apple-touch-icon" href="/icon-192.png"><meta name="theme-color" content="#2e7d6b"><style>
${BASE_CSS}
.h{color:#777;margin-bottom:1rem}summary{font-weight:600;margin:.8rem 0 .3rem}ul{list-style:none;padding:0;margin:0}
li{display:flex;gap:.6rem;align-items:center;padding:.45rem 0 .45rem .5rem;border-top:1px solid #8884;border-left:4px solid transparent}
li.urgent{border-left-color:var(--amber)}li.late{border-left-color:var(--red)}li.late .d{color:var(--red);font-weight:600}li.urgent .m{color:var(--amber);font-weight:600}
.b{flex:1;min-width:0;display:flow-root}form{margin:0}button{font:inherit;min-width:2.6rem;min-height:2.6rem;border:1px solid #8886;border-radius:50%;background:transparent;color:inherit;cursor:pointer;transition:background-color .15s,border-color .15s}
button:hover,button:focus-visible{background:#2e7d6b26;border-color:#2e7d6b}button:active{background:#2e7d6b4d}button:focus-visible{outline:2px solid #2e7d6b;outline-offset:2px}
details.focus{background:#2e7d6b1f;border-left:4px solid #2e7d6b;border-radius:6px;padding:0 .6rem .3rem .6rem;margin-bottom:.5rem}details.focus li:first-child{border-top-color:transparent}
.t input.edit{font:inherit;width:100%;box-sizing:border-box;padding:.1rem .3rem;margin:-.1rem -.3rem;border:0;outline:0;border-radius:.4rem;background:#2e7d6b1f;color:inherit}h1:has(#plus){display:flex;align-items:center}#plus{min-width:2rem;min-height:2rem;width:2rem;height:2rem;margin-left:.5rem;padding:0;display:inline-flex;align-items:center;justify-content:center}#cmdk{position:fixed;inset:0;background:#0003;padding:15vh 1rem 0;animation:cmf .12s ease-out}#cmdk>div{max-width:30rem;margin:0 auto;background:Canvas;color:CanvasText;border:1px solid #8883;border-radius:1rem;padding:.4rem;box-shadow:0 .8rem 2.5rem #0003;animation:cms .16s cubic-bezier(.2,.8,.2,1)}#cmdk input{font:inherit;width:100%;box-sizing:border-box;padding:.6rem .7rem;border:0;outline:0;background:transparent;color:inherit}#cmdk ul:not(:empty){border-top:1px solid #8883;margin-top:.3rem;padding-top:.3rem}#cmdk li{padding:.45rem .7rem;border:0;border-radius:.6rem;cursor:pointer}#cmdk li.hint{color:#777;cursor:default}#cmdk li[aria-selected=true]{background:#2e7d6b26}@keyframes cmf{from{opacity:0}}@keyframes cms{from{opacity:0;transform:translateY(-.5rem) scale(.98)}}@media (prefers-reduced-motion:reduce){#cmdk,#cmdk>div{animation:none}}
li.sub{display:block;border-left-color:transparent;padding:.5rem 0 .1rem .5rem;font-size:.75rem;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#777}li.sub:not(:first-child){margin-top:.3rem}
[hidden]{display:none!important}.pillbar{margin:0 0 .6rem}.pills{display:flex;flex-wrap:wrap;gap:.25rem}.pills.people{flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;scrollbar-width:none;margin-top:.25rem}.pills.people::-webkit-scrollbar{display:none}.pills.people button.pill{flex:none}button.pill{min-width:0;min-height:0;border-radius:.6rem;padding:.2rem .45rem;font-size:.72rem;line-height:1}.c0{--pc:#2e7d6b}.c1{--pc:#4a78b5}.c2{--pc:#8a63b8}.c3{--pc:#c0587a}.c4{--pc:#b07a1e}.c5{--pc:#6b7a89}
button.pill[class*=c],.tag{color:var(--pc);background:color-mix(in srgb,var(--pc) 13%,transparent);border-color:color-mix(in srgb,var(--pc) 30%,transparent)}
button.pill[aria-pressed=true]{background:var(--pc,#2e7d6b);border-color:var(--pc,#2e7d6b);color:#fff}
.m{display:flex;flex-wrap:wrap;gap:.25rem;margin-top:.2rem}.tag{font-size:.72rem;line-height:1;padding:.2rem .45rem;border:1px solid;border-radius:.6rem;cursor:pointer;white-space:nowrap}.pill .n{opacity:.7}
.gone{opacity:0;transition:opacity .3s}.err{display:block;color:var(--red);font-size:.85rem}.d{float:right;margin-left:.5rem;white-space:nowrap}.m:empty{display:none}
.steps{float:right;clear:right;display:flex;gap:.3rem;margin:.15rem 0 0 .5rem}.steps form{display:flex;gap:.3rem}.steps button{min-width:2.4rem;min-height:2.2rem;border-radius:.6rem;font-size:1.2rem;line-height:1;padding:0;border-color:#8884;color:#777}.steps button:disabled{opacity:.3;cursor:default;background:transparent;border-color:#8884}.steps .pin button{font-size:1rem;filter:grayscale(1);opacity:.7}.steps .pin button:disabled{opacity:.3}.steps .pin button[aria-pressed=true]{background:#2e7d6b;border-color:#2e7d6b;filter:none;opacity:1}
</style></head><body><h1>Tasks${nonce && token ? ` <button type="button" id="plus" title="Find or add a task (Cmd+K)" aria-label="Find or add a task"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 2.5v11M2.5 8h11" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button>` : ""}</h1>${navLink("/done")}<div class="h" data-at="${now}">${open.length} open${c.overdue ? `, ${c.overdue} overdue` : ""} · updated ${esc(localOf(now, zone).time)}</div>
${nonce ? pillBar([...open, ...done]) : ""}${BUCKETS.map((b) => block(b, g[b], now, zone, b === "Today" || b === FOCUS, token)).join("")}${open.length ? "" : "<p>Nothing open.</p>"}
${block("Done in the last 7 days", done, now, zone, false)}${nonce && token ? `<div id="cmdk" data-token="${esc(token)}" hidden><div><input type="text" placeholder="Find a task or add one" aria-label="Find a task or add one" maxlength="200" autocomplete="off"><ul></ul></div></div>` : ""}${nonce ? `<script nonce="${nonce}">${SCRIPT}</script>` : ""}</body></html>`;
}

/** The tab icon: a tick in a rounded square, mid-tone colours that read on light and dark tabs. Served by the page itself; nothing is loaded from outside. */
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#2e7d6b"/><path d="M8 17l5.5 5.5L24 10.5" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** Installable as an app (Android's "Install app", iOS "Add to Home Screen"): it opens the task page; the icons are the favicon rendered to PNG (a maskable one too). */
const ICONS: Record<string, Buffer> = Object.fromEntries(["icon-192", "icon-512", "icon-maskable"].map((n) => [`/${n}.png`, readFileSync(new URL(`./${n}.png`, import.meta.url))]));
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
    const icon = ICONS[path];
    if (icon) {
      res.writeHead(200, { ...HEADERS, "content-type": "image/png", "cache-control": "public, max-age=86400" });
      return res.end(req.method === "HEAD" ? undefined : icon);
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
