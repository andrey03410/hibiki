// Screenshots and phone-layout audit through headless Chrome (CDP, no dependencies). Task 29.
// node scripts/mobile-audit.mjs <out-dir> <profile> [account=mobile_check] [base=http://127.0.0.1:5174]
//   profile: mobile (320…430 px and 844x390) | desktop (1440, 1024) | all | one size name (m375, land, …)
//   account: storage/accounts/<account>.json with { login, password, userId }; GUEST=1 skips sign-in
//   env: ROUTES=/,/tags filters routes; EXTRA_ROUTES=/share/… replaces them; SHIFTS=1 logs layout shifts;
//        PROBE=<js expression> logs its value per screen; EARLY=<ms> with EARLY_PROBE evaluates right after navigation
// Writes PNGs and audit.json (page width, content past the edge, targets < 40 px, input font < 16 px, CLS).
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [out = join(here, "../storage/verification/mobile-audit"), profile = "mobile", account = "mobile_check", base = "http://127.0.0.1:5174"] = process.argv.slice(2);
const only = process.env.ROUTES?.split(",");
mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const sizes = {
  desktop: [["d1440", 1440, 900, 1, false], ["d1024", 1024, 768, 1, false]],
  mobile: [["m320", 320, 568, 2, true], ["m375", 375, 812, 3, true], ["m390", 390, 844, 3, true], ["m430", 430, 932, 3, true],
    ["m360", 360, 800, 3, true], ["m412", 412, 915, 2.6, true], ["land", 844, 390, 3, true]],
};
const named = [...sizes.desktop, ...sizes.mobile].filter(v => v[0] === profile);
const viewports = named.length ? named : profile === "all" ? [...sizes.desktop, ...sizes.mobile] : profile === "m375" ? [sizes.mobile[1]] : sizes[profile];
const routes = process.env.EXTRA_ROUTES ? process.env.EXTRA_ROUTES.split(",") : ["/", "/?view=cards", "/playlists", "/playlist", "/tags", "/jobs", "/settings", "/share-links", "/player", "/missing-page"];

const dir = mkdtempSync(join(tmpdir(), "hibiki-shots-"));
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--hide-scrollbars", "--autoplay-policy=no-user-gesture-required", "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"] });
const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  chrome.stderr.on("data", d => { buf += d; const m = buf.match(/ws:\/\/[^\s]+/); if (m) resolve(m[0]); });
  setTimeout(() => reject(new Error("chrome did not start")), 15000);
});
const port = new URL(wsUrl).port;
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener("open", r, { once: true }));
let seq = 0; const pending = new Map();
ws.addEventListener("message", e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, m => m.error ? reject(new Error(method + ": " + m.error.message)) : resolve(m.result));
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;

await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
await send("Page.navigate", { url: base + "/" }); await sleep(1500);
const creds = JSON.parse(readFileSync(join(here, "../storage/accounts", account + ".json"), "utf8"));
const login = process.env.GUEST ? 200 : await evaluate(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(${JSON.stringify({ login: creds.login, password: creds.password })})}).then(r=>r.status)`);
if (login !== 200) throw new Error("login " + login);
const firstPlaylist = await evaluate(`fetch('/api/library/overview').then(r=>r.json()).then(d=>d.playlists?.[0]?.id ?? '')`);

const audit = `(() => {
  const vw = document.documentElement.clientWidth;
  const clipped = e => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) { const s = getComputedStyle(p); if (s.overflowX !== 'visible' && p.getBoundingClientRect().right <= innerWidth + 1) return true; } return false; };
  const out = [...document.querySelectorAll('body *')].filter(e => {
    const s = getComputedStyle(e); if (s.visibility === 'hidden' || s.display === 'none') return false;
    const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && (b.right > vw + 1 || b.left < -1)
      && !clipped(e) && !e.closest('[data-scroll-x], .lib-tabs-scroll, .ds-tabs, .lib-facets, .lib-active, .lib-trail, .settings-nav, .ds-seg, [popover]:not(:popover-open), dialog:not([open])');
  }).slice(0, 8).map(e => (e.className?.baseVal ?? e.className ?? e.tagName).toString().slice(0, 50) + '@' + Math.round(e.getBoundingClientRect().right));
  const visible = e => { const b = e.getBoundingClientRect(); const s = getComputedStyle(e); return b.width > 0 && b.height > 0 && s.visibility !== 'hidden' && s.opacity !== '0' && b.bottom > 0 && b.top < innerHeight; };
  const small = [...document.querySelectorAll('button, a[href], summary, input[type=checkbox], select, [role=button]')].filter(visible)
    .filter(e => !e.matches('.item-title, .entry-artist')) // stretched over the row text area (P06)
    .map(e => e.matches('input[type=checkbox]') && e.closest('label') || e) // a checkbox is tapped through its label
    .filter(e => { const b = e.getBoundingClientRect(); return b.width < 40 || b.height < 40; })
    .slice(0, 40).map(e => (e.getAttribute('aria-label') || e.textContent || e.className).toString().trim().slice(0, 28) + ' ' + Math.round(e.getBoundingClientRect().width) + 'x' + Math.round(e.getBoundingClientRect().height));
  const fonts = [...document.querySelectorAll('input:not([type=checkbox]):not([type=range]):not([type=radio]), textarea, select')].filter(visible)
    .filter(e => parseFloat(getComputedStyle(e).fontSize) < 16).map(e => (e.placeholder || e.name || e.type) + ' ' + getComputedStyle(e).fontSize);
  return { innerWidth, scrollWidth: document.documentElement.scrollWidth, overflow: out, smallTargets: small, smallFonts: fonts, shifts: window.__cls ?? 0 };
})()`;
await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__cls=0;window.__shifts=[];try{new PerformanceObserver(l=>{for(const e of l.getEntries()) if(!e.hadRecentInput){window.__cls+=e.value;window.__shifts.push([Math.round(e.startTime),+e.value.toFixed(4),...e.sources.map(s=>(s.node?.className||s.node?.nodeName||'?')+'' +JSON.stringify([s.previousRect.y,s.currentRect.y,s.previousRect.height,s.currentRect.height]))])}}).observe({type:'layout-shift',buffered:true})}catch{}` });

const report = {};
for (const [name, width, height, dpr, mobile] of viewports) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: profile === "desktop" ? 1 : Math.min(dpr, 2), mobile, screenOrientation: width > height ? { type: "landscapePrimary", angle: 90 } : { type: "portraitPrimary", angle: 0 } });
  await send("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "pointer", value: mobile ? "coarse" : "fine" }, { name: "hover", value: mobile ? "none" : "hover" }] });
  for (const route of routes) {
    if (only && !only.includes(route)) continue;
    const path = route === "/playlist" ? (firstPlaylist ? "/playlists/" + firstPlaylist : null) : route;
    if (!path) continue;
    const url = route === "/?view=cards" ? base + "/" : base + path;
    const viewKey = `hibiki:library-view:${creds.userId}`;
    await evaluate(`localStorage.setItem(${JSON.stringify(viewKey)}, ${JSON.stringify(route === "/?view=cards" ? "cards" : "list")})`);
    await send("Page.navigate", { url });
    if (process.env.EARLY) { await sleep(+process.env.EARLY); console.log("early", route, JSON.stringify(await evaluate(process.env.EARLY_PROBE))); }
    await sleep(2600);
    const file = `${name}${route.replace(/[/?=]+/g, "_") || "_root"}.png`;
    const shot = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(out, file), Buffer.from(shot.data, "base64"));
    if (process.env.SHIFTS) console.log(file, JSON.stringify(await evaluate("window.__shifts")));
    if (mobile) report[file] = await evaluate(audit);
    if (process.env.PROBE) console.log(file, JSON.stringify(await evaluate(process.env.PROBE)));
  }
}
if (profile !== "desktop") writeFileSync(join(out, "audit.json"), JSON.stringify(report, null, 1));
ws.close(); chrome.kill("SIGKILL"); await sleep(500); rmSync(dir, { recursive: true, force: true });
console.log(`done: ${Object.keys(report).length} audited, out=${out}`);
process.exit(0);
