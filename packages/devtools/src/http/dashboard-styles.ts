/**
 * Dashboard stylesheet, built to the "Control Plane" mockup: a left rail, a
 * dark ground (#0D1117), cards on #151B23 with #222B37 borders, Inter for text
 * and JetBrains Mono for identifiers. Fonts are named, never fetched: the page
 * loads no external assets, so a machine without them falls back to the
 * system UI and monospace faces.
 */
export const DASHBOARD_STYLES = String.raw`
:root {
  color-scheme: dark;
  --bg:#0D1117; --rail:#0A0E13; --card:#151B23; --inset:#0F141B; --well:#0A0E13;
  --border:#222B37; --row:#1E2631; --control:#2A3441; --seg-on:#1F2C3A; --nav-on:#16202B;
  --text:#E6EDF3; --muted:#9AA7B4; --faint:#8B98A6; --soft:#C9D3DD;
  --teal:#3DD6B5; --teal-dim:#2E5D52; --teal-text:#7FC9B5; --teal-bg:#10302A; --teal-sel:#16302B;
  --amber:#F2A33A; --red:#FF6B6B; --red-text:#FF8A8A; --blue:#6CB6FF; --purple:#B392F0; --steel:#4B6584;
  --sans: Inter, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing:border-box; }
html, body { margin:0; background:var(--bg); }
body { color:var(--text); font-family:var(--sans); font-size:14px; line-height:1.45; }
a { color:var(--muted); text-decoration:none; } a:hover { color:var(--text); }
button { font:inherit; }
.mono, code { font-family:var(--mono); }
code { font-size:12px; color:var(--soft); }
:focus-visible { outline:2px solid var(--blue); outline-offset:2px; }

.app { min-height:100vh; display:flex; flex-wrap:wrap; }

/* ---------- left rail ---------- */
.rail { flex:1 1 220px; max-width:240px; background:var(--rail); border-right:1px solid var(--border); padding:20px 14px; display:flex; flex-direction:column; gap:4px; min-height:100vh; position:sticky; top:0; align-self:flex-start; max-height:100vh; overflow-y:auto; }
.brand { display:flex; align-items:center; gap:10px; padding:4px 10px 20px; }
.brand strong { font-size:15px; display:block; }
.brand .mono { font-size:11px; color:var(--faint); }
.rail a.nav { padding:10px 12px; border-radius:8px; color:var(--muted); display:block; }
.rail a.nav:hover { color:var(--text); }
.rail a.nav.on { background:var(--nav-on); color:var(--text); font-weight:600; }
.rail .sep { height:1px; background:var(--border); margin:10px 10px; }
.rail .status { margin-top:auto; padding:12px; border:1px solid var(--border); border-radius:10px; display:flex; flex-direction:column; gap:6px; font-size:12px; color:var(--muted); }
.rail .status[hidden] { display:none; }
.rail .status .state { font-weight:600; }

/* ---------- page ---------- */
main.page { flex:999 1 560px; min-width:0; padding:24px 32px 40px; display:flex; flex-direction:column; gap:16px; }
main.page.overview { gap:20px; }
.head { display:flex; flex-wrap:wrap; align-items:flex-end; gap:12px 20px; }
.head.center { align-items:center; }
.head .titles { display:flex; flex-direction:column; gap:4px; flex:1 1 320px; min-width:0; }
.head h1 { margin:0; font-size:24px; font-weight:700; }
.head .sub { font-size:13px; color:var(--muted); }
.head .sub.mono { font-size:12px; }
.pill { padding:6px 10px; border-radius:999px; background:var(--teal-bg); color:var(--teal); font-size:12px; font-weight:600; white-space:nowrap; }
.pill.warn { background:#33240F; color:var(--amber); }
.seg { display:flex; flex-wrap:wrap; border:1px solid var(--control); border-radius:8px; overflow:hidden; }
.seg button { min-height:36px; padding:0 12px; border:0; font-size:12px; cursor:pointer; background:var(--card); color:var(--muted); }
.seg.small button { min-height:32px; }
.seg button.on { background:var(--seg-on); color:var(--text); }
.btn { min-height:36px; padding:0 14px; border-radius:8px; border:1px solid var(--control); background:var(--card); color:var(--text); cursor:pointer; display:inline-flex; align-items:center; }
.btn.sm { min-height:32px; padding:0 12px; font-size:12px; background:var(--bg); }
.btn[aria-disabled=true] { color:var(--faint); cursor:not-allowed; }
input[type=search] { min-height:32px; padding:0 10px; border-radius:8px; border:1px solid var(--control); background:var(--bg); color:var(--text); font:inherit; }
label.field { display:flex; align-items:center; gap:8px; font-size:12px; color:var(--muted); }
label.check { display:flex; align-items:center; gap:6px; color:var(--soft); font-size:13px; cursor:pointer; }
.foot { margin:0; font-size:12px; color:var(--faint); }

/* ---------- cards ---------- */
.card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px 18px; display:flex; flex-direction:column; gap:8px; min-width:0; }
.card h2 { margin:0; font-size:15px; font-weight:600; }
.card .cardhead { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
.card .cardhead a { font-size:12px; color:var(--blue); }
.card .cardhead .legend { display:flex; flex-wrap:wrap; gap:12px; font-size:12px; color:var(--muted); }
.row2 { display:flex; flex-wrap:wrap; gap:16px; }
.grow1 { flex:1 1 300px; } .grow2 { flex:2 1 520px; } .grow3 { flex:3 1 600px; } .half { flex:1 1 420px; }
.kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; }
.kpis.tight { grid-template-columns:repeat(auto-fill,minmax(170px,1fr)); }
.kpi { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:14px 16px; display:flex; flex-direction:column; gap:6px; min-width:0; }
.kpis.tight .kpi { gap:4px; }
.kpi .label { font-size:12px; color:var(--muted); }
.kpi .value { display:flex; align-items:baseline; gap:6px; }
.kpi .value strong { font-size:24px; }
.kpis.tight .kpi .value strong { font-size:22px; }
.kpi .value span { font-size:12px; color:var(--muted); }
.kpi .note { font-size:11px; color:var(--faint); }
.kpi svg { display:block; }
.empty { color:var(--muted); font-size:13px; padding:12px 0; }
.muted { color:var(--muted); } .faint { color:var(--faint); }
.ok { color:var(--teal); } .warn { color:var(--amber); } .bad { color:var(--red); } .info { color:var(--blue); }

/* ---------- tables ---------- */
.scroll { overflow-x:auto; }
table { width:100%; border-collapse:collapse; font-size:13px; }
th { text-align:left; color:var(--muted); font-size:12px; font-weight:500; padding:6px 8px; white-space:nowrap; }
td { padding:8px; border-top:1px solid var(--row); vertical-align:top; font-variant-numeric:tabular-nums; }
td.mono, th.mono { font-family:var(--mono); }
td.num, th.num { text-align:right; }
tr.click { cursor:pointer; } tr.click:hover td { background:#18202A; }
.list > div { display:flex; align-items:center; gap:10px; padding:8px 0; border-top:1px solid var(--row); flex-wrap:wrap; }
.dot { width:8px; height:8px; border-radius:50%; flex:none; display:inline-block; }
.chip { display:inline-block; border:1px solid var(--control); border-radius:999px; padding:1px 9px; font-size:11px; color:var(--soft); white-space:nowrap; }
.chip.http, .chip.controller { color:var(--blue); } .chip.graphql, .chip.resolver { color:var(--purple); } .chip.module { color:var(--amber); } .chip.provider { color:var(--teal); }

/* ---------- overview ---------- */
.cells { display:grid; grid-template-columns:repeat(12,minmax(0,1fr)); gap:5px; }
.cells span { aspect-ratio:1; border-radius:4px; }
.legend-line { display:flex; flex-wrap:wrap; gap:14px; font-size:12px; color:var(--muted); }
.stack { font-family:var(--mono); font-size:12px; color:var(--soft); display:flex; flex-direction:column; gap:4px; }

/* ---------- swarm ---------- */
.hosts { display:grid; grid-template-columns:repeat(auto-fill,minmax(260px,1fr)); gap:12px; }
.host { border:1px solid var(--border); border-radius:10px; padding:12px; display:flex; flex-direction:column; gap:10px; background:var(--inset); }
.host .hd { display:flex; justify-content:space-between; gap:8px; }
.host .hd .mono:first-child { font-size:12px; }
.host .hd .mono:last-child { font-size:11px; color:var(--muted); }
.squares { display:flex; flex-wrap:wrap; gap:6px; }
.sq { width:26px; height:26px; border-radius:5px; cursor:pointer; padding:0; border:2px solid transparent; }
.sq.sel { border-color:var(--text); }
.st-busy { background:var(--teal); } .st-idle { background:var(--teal-dim); } .st-full { background:var(--amber); } .st-stale { background:var(--red); } .st-polling { background:var(--steel); }
.badge { align-self:flex-start; padding:4px 10px; border-radius:999px; font-size:12px; font-weight:600; background:var(--bg); }
.kv { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px 12px; font-size:12px; font-family:var(--mono); }
.kv span:nth-child(odd) { color:var(--muted); }
.kv span { word-break:break-all; }
.card h3 { margin:6px 0 0; font-size:13px; color:var(--soft); font-weight:600; }

/* ---------- graph ---------- */
.toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:10px 18px; padding:10px 14px; background:var(--card); border:1px solid var(--border); border-radius:12px; font-size:13px; }
.toolbar .legend { margin-left:auto; display:flex; flex-wrap:wrap; gap:12px; font-size:12px; color:var(--muted); }
.canvas { background:var(--well); border:1px solid var(--border); border-radius:12px; overflow:auto; position:relative; max-height:72vh; min-height:420px; }
.canvas .plane { position:relative; background-image:radial-gradient(#1A222C 1px, transparent 1px); background-size:20px 20px; transform-origin:0 0; }
.canvas svg { position:absolute; left:0; top:0; }
.gnode { position:absolute; width:150px; height:44px; padding:4px 10px; text-align:left; border-radius:8px; cursor:pointer; background:var(--card); border:1px solid var(--control); border-left-width:4px; font-family:var(--mono); color:var(--text); }
.gnode .l { display:block; font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.gnode .m { display:block; font-size:10px; color:var(--faint); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.gnode.on { background:var(--teal-sel); border-color:var(--teal); }
.gnode.dim { opacity:.35; }
.gnode.hit { box-shadow:0 0 0 2px var(--amber); }
.zoom { position:sticky; float:right; right:12px; bottom:12px; display:flex; gap:6px; margin:-48px 12px 12px 0; z-index:2; }
.zoom button { width:36px; height:36px; border-radius:8px; border:1px solid var(--control); background:var(--card); color:var(--text); font-size:18px; cursor:pointer; }
.zoom button.wide { width:auto; padding:0 12px; font-size:12px; }
.check-line { display:flex; gap:10px; font-size:13px; }
.side { display:flex; flex-direction:column; gap:16px; flex:1 1 300px; min-width:0; }
.deps span { display:block; font-family:var(--mono); font-size:12px; cursor:pointer; }

/* ---------- settings ---------- */
.guards { display:flex; flex-wrap:wrap; gap:12px; }
.guards .kpi { flex:1 1 200px; gap:4px; }
.guards .kpi strong { font-size:15px; }
.guards .kpi .note { font-family:var(--mono); }
.panelrow { display:flex; align-items:center; gap:12px; padding:9px 0; border-top:1px solid var(--row); }
.panelrow .txt { flex:1; display:flex; flex-direction:column; gap:2px; }
.panelrow .txt span:first-child { font-weight:500; }
.panelrow .txt span:last-child { font-size:12px; color:var(--muted); }
.panelrow .tag { font-size:11px; }
.switch { position:relative; width:44px; height:26px; flex:none; border-radius:999px; border:0; padding:0; cursor:pointer; background:var(--control); }
.switch[aria-checked=true] { background:var(--teal); }
.switch span { position:absolute; top:3px; left:3px; width:20px; height:20px; border-radius:50%; background:var(--bg); transition:left .12s; }
.switch[aria-checked=true] span { left:21px; }
pre.code { margin:0; padding:14px; background:var(--well); border:1px solid var(--row); border-radius:8px; font-family:var(--mono); font-size:12px; line-height:1.6; color:var(--soft); overflow-x:auto; white-space:pre; }

/* ---------- inspectors (requests, ORM, logs, ...) ---------- */
.stats { display:grid; grid-template-columns:repeat(auto-fill,minmax(170px,1fr)); gap:12px; }
.stat { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:14px 16px; display:flex; flex-direction:column-reverse; justify-content:flex-end; gap:4px; }
.stat b { font-size:22px; }
.stat span { font-size:12px; color:var(--muted); }
.panel { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px 18px; display:flex; flex-direction:column; gap:8px; min-width:0; overflow-x:auto; }
.panel h2 { margin:0; font-size:15px; font-weight:600; display:flex; justify-content:space-between; align-items:center; gap:10px; }
.panel table td:first-child, .panel table td code { font-family:var(--mono); }
.deplist > div { display:flex; flex-wrap:wrap; gap:6px 10px; align-items:center; padding:7px 0; border-top:1px solid var(--row); font-size:13px; }
.row { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
.arrow { color:var(--muted); }
.yes { color:var(--teal); } .no { color:var(--faint); }
.sev-ok { color:var(--teal); } .sev-warn { color:var(--amber); } .sev-bad { color:var(--red); }
.tree { font-family:var(--mono); font-size:12px; }
.tree .node { padding:2px 0; }
.tree .children { margin-left:16px; border-left:1px solid var(--row); padding-left:10px; }
.tree .k { color:var(--muted); } .tree .t { color:var(--faint); font-size:11px; margin-left:6px; }
.redacted { color:var(--amber); }
.mini { font-size:12px; color:var(--muted); background:transparent; border:1px solid var(--control); border-radius:8px; padding:4px 10px; cursor:pointer; margin-right:5px; }
.mini:hover { color:var(--text); }

@media (max-width: 720px) {
  .rail { max-width:none; min-height:auto; position:static; max-height:none; flex-basis:100%; border-right:0; border-bottom:1px solid var(--border); }
  main.page { padding:16px; }
}
`;
