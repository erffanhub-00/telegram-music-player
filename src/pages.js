// Public player UI. Modern, minimal, mobile-first. Playlists, favorites and
// the queue live in the visitor's browser (localStorage); songs and metadata
// come from the Worker API.
const STYLE = `
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  :root {
    --bg: #0e1016; --surface: #171b26; --surface2: #1f2433; --line: #2a3042;
    --text: #f2f4fa; --muted: #9aa3b8; --accent: #7c5cff; --accent2: #00c2a8;
  }
  body {
    margin: 0; color: var(--text);
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background:
      radial-gradient(900px 420px at 85% -10%, rgba(124,92,255,.22), transparent 60%),
      radial-gradient(700px 380px at -10% 0%, rgba(0,194,168,.12), transparent 55%),
      var(--bg);
    min-height: 100vh;
  }
  main { max-width: 760px; margin: 0 auto; padding: 28px 16px 190px; }
  header { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  h1 { font-size: 30px; margin: 0; letter-spacing: -.5px; }
  h1 .dot { color: var(--accent); }
  .stats { color: var(--muted); font-size: 13px; }
  .searchbar {
    display: flex; align-items: center; gap: 10px; margin-top: 18px;
    background: rgba(23,27,38,.88); border: 1px solid var(--line);
    border-radius: 16px; padding: 0 14px; backdrop-filter: blur(8px);
  }
  .searchbar:focus-within { border-color: var(--accent); }
  .searchbar svg { flex: none; color: var(--muted); }
  input[type=search] {
    flex: 1; padding: 15px 0; border: 0; outline: 0; background: transparent;
    color: inherit; font-size: 16px; min-width: 0;
  }
  #clearSearch { display: none; }
  @media (max-width: 560px) {
    main { padding: 14px 12px 150px; }
    h1 { font-size: 26px; }
    .chip { padding: 7px 12px; font-size: 13px; }
    .track { padding: 10px; gap: 10px; }
    .cover { width: 44px; height: 44px; }
  }
  .toolbar { display: flex; gap: 8px; margin-top: 14px; flex-wrap: wrap; align-items: center; }
  .chip {
    border: 1px solid var(--line); background: var(--surface); color: var(--muted);
    padding: 8px 14px; border-radius: 999px; font: inherit; font-size: 14px; cursor: pointer;
  }
  .chip.on { background: linear-gradient(135deg, var(--accent), var(--accent2)); border-color: transparent; color: #fff; font-weight: 650; }
  .chip.danger { color: #ff8fa3; }
  select {
    margin-inline-start: auto; background: var(--surface); color: var(--text);
    border: 1px solid var(--line); border-radius: 999px; padding: 8px 12px; font: inherit; font-size: 14px;
  }
  .resultline { color: var(--muted); font-size: 13px; margin: 16px 2px 4px; }
  .track {
    display: flex; align-items: center; gap: 12px; width: 100%; text-align: start;
    padding: 10px; margin-top: 8px; border: 1px solid transparent; border-radius: 16px;
    background: rgba(23,27,38,.78); color: inherit; cursor: pointer; font: inherit;
    transition: background .15s, border-color .15s;
  }
  .track:hover { background: var(--surface2); }
  .track.active { border-color: var(--accent); background: var(--surface2); }
  .cover {
    width: 52px; height: 52px; border-radius: 12px; object-fit: cover; flex: none;
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    display: flex; align-items: center; justify-content: center;
    font-size: 20px; font-weight: 700; color: #fff;
  }
  .pillbtn { background: var(--accent); color: #fff; border: 0; border-radius: 999px;
    white-space: normal; text-align: center; line-height: 1.35; flex: 1 1 auto;
    padding: 8px 16px; font-size: 14px; cursor: pointer; }
  .bar { height: 8px; background: var(--surface2); border-radius: 999px; overflow: hidden; margin: 6px 0; }
  .bar > div { height: 100%; background: linear-gradient(90deg, var(--accent), var(--accent2)); transition: width .5s; }
  .tabs { display: flex; gap: 6px; margin-top: 16px; background: var(--surface);
    border: 1px solid var(--line); border-radius: 999px; padding: 4px; width: fit-content; }
  .tab { border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 14px;
    padding: 8px 20px; border-radius: 999px; cursor: pointer; }
  .tab.on { background: linear-gradient(135deg, var(--accent), var(--accent2)); color: #fff; font-weight: 650; }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: 18px;
    padding: 16px; margin-top: 14px; }
  .card h3 { margin: 0 0 10px; font-size: 15px; }
  .badge { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12px;
    background: var(--surface2); color: var(--muted); border: 1px solid var(--line); }
  .badge.live { color: #35e0c0; border-color: rgba(0,194,168,.45); }
  .chanrow { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 10px 0;
    border-top: 1px solid var(--line); }
  .chanrow:first-of-type { border-top: 0; }
  .meta { min-width: 0; flex: 1; }
  .track .meta { display: flex; flex-direction: column; gap: 1px; overflow: hidden; }
  .track .title, .track .sub, .track .info { display: block; }
  .chanrow .pillbtn { flex: 1 1 130px; }
  #settings, #cacheTab { max-width: 720px; margin: 0 auto; }
  #cacheTab .smallbtn { flex: 0 0 auto; padding: 7px 14px; font-size: 13px; }
  #cacheTab .cache-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
  #cacheTab .cache-actions .pillbtn { flex: 1 1 150px; }
  .toggle-row { display: flex; align-items: center; gap: 10px; padding: 10px 0; cursor: pointer; }
  .toggle-row input { width: 20px; height: 20px; accent-color: var(--accent); flex: none; }
  #settings .searchbar { flex-wrap: wrap; }
  #settings .searchbar input { min-width: 0; }
  #settings .searchbar .pillbtn { flex: none; }
  .chanrow label.meta { flex: 1 1 100%; display: flex; gap: 8px; align-items: center; }
  .chanrow label.meta select { flex: 1; }
  @media (max-width: 560px) {
    .chanrow .pillbtn { flex: 1 1 100%; }
    .track .iconbtn { width: 36px; height: 36px; }
  }
  .title { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .track.active .title { color: var(--accent); }
  .sub { color: var(--muted); font-size: 13px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .info { color: #6f6f80; font-size: 12px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .iconbtn {
    border: 0; background: transparent; color: var(--muted); cursor: pointer;
    width: 38px; height: 38px; border-radius: 999px; flex: none;
    display: inline-flex; align-items: center; justify-content: center; font: inherit;
  }
  .iconbtn:hover { background: var(--surface2); color: var(--text); }
  .iconbtn.on { color: var(--accent); }
  .empty { color: var(--muted); text-align: center; margin-top: 48px; line-height: 2; }
  .queuebox {
    margin-top: 22px; border: 1px solid var(--line); border-radius: 16px;
    padding: 12px 14px; background: rgba(23,27,38,.78); display: none;
  }
  .queuebox h2 { font-size: 14px; margin: 0 0 8px; color: var(--muted); font-weight: 600; }
  .qrow { display: flex; align-items: center; gap: 8px; padding: 6px 0; font-size: 14px; }
  .qrow span { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .player {
    position: fixed; inset-inline: 0; bottom: 0; z-index: 10;
    background: rgba(16,16,23,.92); backdrop-filter: blur(14px);
    border-top: 1px solid var(--line);
    padding: 12px 16px calc(12px + env(safe-area-inset-bottom));
  }
  .player-inner { max-width: 760px; margin: 0 auto; }
  .nowrow { display: flex; align-items: center; gap: 12px; }
  .nowcover { width: 48px; height: 48px; border-radius: 12px; object-fit: cover; flex: none;
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    display: flex; align-items: center; justify-content: center; font-weight: 700; color: #fff; }
  .now { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .nowinfo { color: var(--muted); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .seekrow { display: flex; align-items: center; gap: 10px; margin-top: 8px; direction: ltr; }
  .times { color: var(--muted); font-size: 12px; min-width: 38px; text-align: center; }
  input[type=range] { flex: 1; accent-color: var(--accent); height: 28px; }
  .controls { display: flex; align-items: center; justify-content: center; gap: 6px; margin-top: 2px; direction: ltr; }
  .controls button {
    border: 0; border-radius: 999px; background: transparent; color: var(--text);
    width: 44px; height: 44px; cursor: pointer; font: inherit; font-size: 13px;
    display: inline-flex; align-items: center; justify-content: center; position: relative;
  }
  .controls button:hover { background: var(--surface2); }
  .controls button.on { color: var(--accent); }
  .controls button .badge {
    position: absolute; top: 4px; inset-inline-end: 4px; font-size: 9px;
    background: var(--accent); color: #fff; border-radius: 999px; padding: 1px 4px;
  }
  #play {
    width: 58px; height: 58px; color: #fff;
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    box-shadow: 0 8px 24px rgba(124,92,255,.40);
  }
  #volume { flex: none; width: 90px; }
  @media (max-width: 560px) { #volume { display: none; } h1 { font-size: 25px; } }
  .sheet {
    position: fixed; inset: 0; background: rgba(0,0,0,.55); z-index: 20;
    display: none; align-items: flex-end; justify-content: center;
  }
  .sheet.open { display: flex; }
  .sheet-card {
    background: var(--surface); border: 1px solid var(--line); width: 100%;
    max-width: 520px; border-radius: 20px 20px 0 0; padding: 18px;
    max-height: 75vh; overflow: auto;
  }
  .sheet-card h2 { font-size: 16px; margin: 0 0 6px; }
  .sheet-card .sub { margin-bottom: 12px; white-space: normal; }
  .sheet button.row, .sheet a.row {
    display: flex; width: 100%; align-items: center; gap: 10px; text-align: start;
    background: transparent; border: 0; color: inherit; font: inherit;
    padding: 12px 8px; border-radius: 12px; cursor: pointer;
  }
  .sheet button.row:hover, .sheet a.row:hover { background: var(--surface2); }
  .sheet a.row { text-decoration: none; }
  .sheet input[type=text] {
    width: 100%; padding: 12px 14px; border-radius: 12px; border: 1px solid var(--line);
    background: var(--bg); color: inherit; font: inherit; font-size: 16px;
  }
  .primary {
    width: 100%; margin-top: 12px; padding: 13px; border: 0; border-radius: 14px;
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    color: #fff; font: inherit; font-weight: 650; cursor: pointer;
  }
`;

const ICONS = `
<svg width="0" height="0" style="position:absolute">
  <symbol id="i-search" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12Zm4.5 10.5L21 21"/></symbol>
  <symbol id="i-play" viewBox="0 0 24 24"><path fill="currentColor" d="M8 5v14l11-7z"/></symbol>
  <symbol id="i-pause" viewBox="0 0 24 24"><path fill="currentColor" d="M7 5h4v14H7zM13 5h4v14h-4z"/></symbol>
  <symbol id="i-next" viewBox="0 0 24 24"><path fill="currentColor" d="M6 6l8 6-8 6zM16 6h2v12h-2z"/></symbol>
  <symbol id="i-prev" viewBox="0 0 24 24"><path fill="currentColor" d="M18 6l-8 6 8 6zM6 6h2v12H6z"/></symbol>
  <symbol id="i-back10" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M4 10a8 8 0 1 1-1 6"/><path fill="currentColor" d="M3 4v6h6z"/><text x="12" y="16" font-size="7" text-anchor="middle" fill="currentColor">10</text></symbol>
  <symbol id="i-fwd10" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M20 10a8 8 0 1 0 1 6"/><path fill="currentColor" d="M21 4v6h-6z"/><text x="12" y="16" font-size="7" text-anchor="middle" fill="currentColor">10</text></symbol>
  <symbol id="i-shuffle" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M3 7h4l10 10h4m0 0-3-3m3 3-3 3M3 17h4l2.5-2.5M14.5 9.5 17 7h4m0 0-3-3m3 3-3 3"/></symbol>
  <symbol id="i-repeat" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M17 3l3 3-3 3M20 6H8a4 4 0 0 0-4 4v1M7 21l-3-3 3-3M4 18h12a4 4 0 0 0 4-4v-1"/></symbol>
  <symbol id="i-heart" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M12 20.5S4 15.5 4 9.8A4.6 4.6 0 0 1 12 7a4.6 4.6 0 0 1 8 2.8c0 5.7-8 10.7-8 10.7Z"/></symbol>
  <symbol id="i-heart-fill" viewBox="0 0 24 24"><path fill="currentColor" d="M12 20.5S4 15.5 4 9.8A4.6 4.6 0 0 1 12 7a4.6 4.6 0 0 1 8 2.8c0 5.7-8 10.7-8 10.7Z"/></symbol>
  <symbol id="i-plus" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 5v14M5 12h14"/></symbol>
  <symbol id="i-x" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></symbol>
  <symbol id="i-list" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/></symbol>
  <symbol id="i-download" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v11m0 0 4-4m-4 4-4-4M5 20h14"/></symbol>
  <symbol id="i-external" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M14 5h5v5M19 5l-7 7M19 14v5H5V5h5"/></symbol>
  <symbol id="i-trash" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 7h16M9 7V5h6v2m-8 0 1 13h8l1-13"/></symbol>
</svg>`;

export const PLAYER_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0e1016">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="apple-touch-icon" href="/icon.svg">
<title>Music Player</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%23ff3b5c'/%3E%3Cstop offset='1' stop-color='%23ff7a59'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' rx='14' fill='url(%23g)'/%3E%3Cpath d='M26 44V20l18-4v22' fill='none' stroke='white' stroke-width='4' stroke-linejoin='round'/%3E%3Ccircle cx='21' cy='44' r='6' fill='white'/%3E%3Ccircle cx='39' cy='38' r='6' fill='white'/%3E%3C/svg%3E">
<style>${STYLE}</style></head>
<body>${ICONS}<main>
<header><h1>My Music<span class="dot">.</span></h1><span class="stats" id="stats"></span></header>
<nav class="tabs">
  <button id="tabPlayer" class="tab on">Player</button>
  <button id="tabCache" class="tab">Cache</button>
  <button id="tabSettings" class="tab">Settings</button>
  <button id="installBtn" class="tab" style="display:none">Install app</button>
</nav>
<button id="resumeBtn" class="pillbtn" style="display:none;width:100%;margin-top:10px;padding:14px">▶ Resume music</button>
<section id="settings" style="display:none">
  <div id="settingsBody">
    <div class="searchbar" style="margin-top:10px">
      <input type="text" id="channelInput" placeholder="Channel ID (-100…), @name or post link" style="flex:1;background:none;border:0;color:var(--text);font-size:16px;outline:none">
      <button id="addChannelBtn" class="pillbtn">Add channel</button>
    </div>
    <div id="settingsMsg" class="meta" style="margin-top:10px"></div>
    <div id="importsList" style="margin-top:12px"></div>
    <button id="cancelImportBtn" class="pillbtn" style="margin-top:10px;display:none;background:#2a3042">Cancel running scan</button>
  </div>
</section>

<section id="cacheTab" style="display:none">
  <div id="cacheBody" style="margin-top:12px"></div>
</section>

<div id="playerTab">
<div class="searchbar">
  <svg width="20" height="20"><use href="#i-search"/></svg>
  <input type="search" id="search" placeholder="Search title, artist, caption…" autocomplete="off">
  <button class="iconbtn" id="clearSearch" title="Clear"><svg width="18" height="18"><use href="#i-x"/></svg></button>
</div>

<div class="toolbar" id="views"></div>
<div class="resultline" id="resultline"></div>
<div id="list"></div>

<div class="queuebox" id="queuebox">
  <h2>Up next <button class="iconbtn" id="clearQueue" title="Clear queue" style="float:right;width:28px;height:28px"><svg width="15" height="15"><use href="#i-trash"/></svg></button></h2>
  <div id="queuelist"></div>
</div>
</div>
</main>

<div class="player"><div class="player-inner">
  <div class="nowrow">
    <div class="nowcover" id="nowcover">♪</div>
    <div class="meta">
      <div class="now" id="now" dir="auto">No song selected</div>
      <div class="nowinfo" id="nowinfo" dir="auto">Pick a song to play</div>
    </div>
    <button class="iconbtn" id="nowFav" title="Favorite"><svg width="20" height="20"><use href="#i-heart"/></svg></button>
  </div>
  <div class="seekrow">
    <span class="times" id="cur">0:00</span>
    <input type="range" id="seek" min="0" max="100" value="0" step="0.1">
    <span class="times" id="dur">0:00</span>
  </div>
  <div class="controls">
    <button id="shuffle" title="Shuffle"><svg width="20" height="20"><use href="#i-shuffle"/></svg></button>
    <button id="prev" title="Previous"><svg width="22" height="22"><use href="#i-prev"/></svg></button>
    <button id="back10" title="Back 10 seconds"><svg width="22" height="22"><use href="#i-back10"/></svg></button>
    <button id="play" title="Play"><svg width="26" height="26"><use id="playIcon" href="#i-play"/></svg></button>
    <button id="fwd10" title="Forward 10 seconds"><svg width="22" height="22"><use href="#i-fwd10"/></svg></button>
    <button id="next" title="Next"><svg width="22" height="22"><use href="#i-next"/></svg></button>
    <button id="repeat" title="Repeat"><svg width="20" height="20"><use href="#i-repeat"/></svg></button>
    <button id="speed" title="Playback speed">1×</button>
    <input type="range" id="volume" min="0" max="1" step="0.05" title="Volume">
  </div>
</div></div>
<audio id="audio" preload="metadata"></audio>

<div class="sheet" id="sheet"><div class="sheet-card" id="sheetCard"></div></div>

<script>
var audio = document.getElementById('audio');
var listEl = document.getElementById('list');
var allTracks = [], viewTracks = [], currentId = null, playOrder = [];
var channels = []; // [{chat_id,title,username}]
var shuffle = false, repeatMode = 0; // 0 off, 1 all, 2 one
var view = 'all'; // all | favorites | playlist:<name>
var sortMode = 'newest';
var queue = [];

var store = {
  get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
};
var favorites = store.get('favorites', []);
if (!Array.isArray(favorites)) favorites = [];
var playlists = store.get('playlists', {}); // name -> [trackId]
if (!playlists || typeof playlists !== 'object' || Array.isArray(playlists)) playlists = {};
Object.keys(playlists).forEach(function (name) {
  if (!Array.isArray(playlists[name])) delete playlists[name];
});

function fmt(s) {
  if (!isFinite(s) || s == null) return '0:00';
  s = Math.floor(s);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function fmtSize(b) { return b ? (b / 1000000).toFixed(1) + ' MB' : ''; }
function fmtFormat(t) {
  var name = t.file_name || '';
  var ext = name.includes('.') ? name.split('.').pop().toUpperCase() : '';
  if (ext) return ext;
  return (t.mime_type || '').split('/').pop().toUpperCase();
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function norm(s) {
  return String(s || '').toLowerCase()
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/ة/g, 'ه')
    .replace(/[ً-ٰٟ]/g, '').replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ').trim();
}
function byId(id) { return allTracks.find(function (t) { return t.id === id; }); }
function isFav(id) { return favorites.includes(id); }

var loadInFlight = null;
function load(force) {
  if (loadInFlight && !force) return loadInFlight;
  loadInFlight = doLoad(force).finally(function () { loadInFlight = null; });
  return loadInFlight;
}
async function doLoad(force) {
  var opts = force ? { cache: 'no-store' } : undefined;
  fetch('/api/channels', opts).then(function (r) { return r.json(); })
    .then(function (d) { channels = d.channels || []; renderViews(); }).catch(function () {});
  var res;
  try { res = await fetch('/api/tracks', opts); } catch (e) { res = null; }
  if (!res || !res.ok) { listEl.innerHTML = '<p class="empty">Could not load songs.</p>'; return; }
  allTracks = (await res.json()).tracks;
  var totalSec = allTracks.reduce(function (a, t) { return a + (t.duration || 0); }, 0);
  document.getElementById('stats').textContent =
    allTracks.length + ' songs · ' + Math.floor(totalSec / 3600) + 'h ' +
    Math.floor((totalSec % 3600) / 60) + 'm';
  renderViews();
  render();
  restorePlayback();
}

var userPaused = false;
function savePlayback() {
  if (!currentId) return;
  store.set('playback', { id: currentId, time: audio.currentTime || 0,
    playing: !userPaused && !audio.ended, order: playOrder });
}
async function restorePlayback() {
  var saved = store.get('playback', null);
  if (!saved || !byId(saved.id) || currentId) return;
  var order = Array.isArray(saved.order)
    ? saved.order.filter(function (id) { return byId(id); }) : [];
  userPaused = !saved.playing;
  // Load paused and seek first, so playback does not start at 0:00 and a
  // stray timeupdate cannot overwrite the saved position before the seek.
  await playTrack(saved.id, order.length ? order : undefined, false);
  var seekTo = function () { try { audio.currentTime = saved.time || 0; } catch (e) {} };
  if (audio.readyState >= 1) seekTo();
  else audio.addEventListener('loadedmetadata', seekTo, { once: true });
  if (!saved.playing) return;
  try { await audio.play(); } catch (e) { showResume(); }
}
function showResume() {
  var b = document.getElementById('resumeBtn');
  if (b) b.style.display = 'block';
  notifyResume();
}
async function notifyResume() {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    var reg = await navigator.serviceWorker.ready;
    var t = byId(currentId);
    await reg.showNotification('Resume music?', {
      body: t ? t.title : 'Tap Play to continue where you left off.',
      icon: '/icon.svg', tag: 'resume-music',
      actions: [{ action: 'play', title: '▶ Play' }],
    });
  } catch (e) {}
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'resume-play') {
      userPaused = false;
      document.getElementById('resumeBtn').style.display = 'none';
      audio.play();
    }
  });
}
document.addEventListener('visibilitychange', function () {
  var saved = store.get('playback', null);
  if (!document.hidden && saved && saved.playing && audio.paused && !userPaused) {
    audio.play().catch(showResume);
  }
});
window.addEventListener('pageshow', function () {
  var saved = store.get('playback', null);
  if (saved && saved.playing && audio.paused && !userPaused && currentId) {
    audio.play().catch(showResume);
  }
});

function currentViewTracks() {
  var base;
  if (view.startsWith('channel:')) {
    var prefix = view.slice(8) + ':';
    base = allTracks.filter(function (t) { return String(t.id).startsWith(prefix); });
  } else if (view === 'favorites') base = allTracks.filter(function (t) { return isFav(t.id); });
  else if (view.startsWith('playlist:')) {
    var ids = playlists[view.slice(9)] || [];
    base = ids.map(byId).filter(Boolean);
  } else base = allTracks.slice();
  base = base.filter(function (t) { return !hiddenIds.includes(t.id); });

  var q = norm(document.getElementById('search').value);
  if (q) {
    var tokens = q.split(' ').filter(Boolean);
    base = base.map(function (t) {
      var title = norm(t.title), artist = norm(t.performer);
      var hay = title + ' ' + artist + ' ' + norm(t.caption) + ' ' + norm(t.file_name);
      var score = 0;
      for (var i = 0; i < tokens.length; i++) {
        if (!hay.includes(tokens[i])) return null;
        if (title.startsWith(tokens[i])) score += 5;
        else if (title.includes(tokens[i])) score += 3;
        else if (artist.includes(tokens[i])) score += 2;
        else score += 1;
      }
      return { t: t, score: score };
    }).filter(Boolean)
      .sort(function (a, b) { return b.score - a.score; })
      .map(function (x) { return x.t; });
    return base;
  }

  if (sortMode === 'title') base.sort(function (a, b) { return String(a.title).localeCompare(String(b.title)); });
  else if (sortMode === 'artist') base.sort(function (a, b) { return String(a.performer || '').localeCompare(String(b.performer || '')); });
  else if (sortMode === 'duration') base.sort(function (a, b) { return (b.duration || 0) - (a.duration || 0); });
  return base;
}

function coverHtml(t, cls) {
  if (t.has_cover) return '<img class="' + cls + '" loading="lazy" src="/cover/' + encodeURIComponent(t.id) + '" alt="">';
  return '<div class="' + cls + '">' + esc(String(t.title || '♪').trim().charAt(0) || '♪') + '</div>';
}
function channelLink(t) {
  var m = String(t.id).match(/^-100(\d+):(\d+)$/);
  if (m) return 'https://t.me/c/' + m[1] + '/' + m[2];
  m = String(t.id).match(/^@([A-Za-z0-9_]+):(\d+)$/);
  if (m) return 'https://t.me/' + m[1] + '/' + m[2];
  return null;
}
function infoLine(t) {
  return [fmt(t.duration), fmtSize(t.file_size), fmtFormat(t)].filter(Boolean).join(' · ');
}

function renderViews() {
  var el = document.getElementById('views');
  var chips = [
    { key: 'all', label: 'All songs' },
    { key: 'favorites', label: '♥ Favorites (' + favorites.length + ')' },
  ];
  channels.forEach(function (c) {
    var count = allTracks.filter(function (t) {
      return String(t.id).startsWith(c.chat_id + ':');
    }).length;
    if (count) chips.push({ key: 'channel:' + c.chat_id, label: (c.title || c.username || 'Channel') + ' (' + count + ')' });
  });
  Object.keys(playlists).forEach(function (name) {
    chips.push({ key: 'playlist:' + name, label: name + ' (' + playlists[name].length + ')' });
  });
  el.innerHTML = chips.map(function (c) {
    return '<button class="chip' + (view === c.key ? ' on' : '') + '" data-view="' + esc(c.key) + '">' + esc(c.label) + '</button>';
  }).join('') +
    '<button class="chip" id="newPlaylist">+ Playlist</button>' +
    (view.startsWith('playlist:')
      ? '<button class="chip danger" id="deletePlaylist">Delete playlist</button>' : '') +
    '<select id="sort" title="Sort">' +
    [['newest', 'Newest'], ['title', 'Title'], ['artist', 'Artist'], ['duration', 'Longest']]
      .map(function (o) {
        return '<option value="' + o[0] + '"' + (sortMode === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select>';

  el.querySelectorAll('[data-view]').forEach(function (b) {
    b.addEventListener('click', function () { view = b.dataset.view; renderViews(); render(); });
  });
  document.getElementById('newPlaylist').addEventListener('click', function () { openNewPlaylist(); });
  var del = document.getElementById('deletePlaylist');
  if (del) del.addEventListener('click', function () {
    delete playlists[view.slice(9)];
    store.set('playlists', playlists);
    view = 'all'; renderViews(); render();
  });
  document.getElementById('sort').addEventListener('change', function (e) {
    sortMode = e.target.value; render();
  });
}

function render() {
  viewTracks = currentViewTracks();
  var q = document.getElementById('search').value.trim();
  document.getElementById('resultline').textContent = q
    ? viewTracks.length + ' result' + (viewTracks.length === 1 ? '' : 's') + ' for "' + q + '"'
    : '';
  if (!viewTracks.length) {
    listEl.innerHTML = '<p class="empty">' +
      (q ? 'No songs match your search.' : 'Nothing here yet.<br>Forward a song to the bot or add songs to this list.') +
      '</p>';
  } else {
    listEl.innerHTML = viewTracks.map(function (t) {
      return '<div class="track' + (t.id === currentId ? ' active' : '') + '" data-id="' + esc(t.id) + '" role="button" tabindex="0">' +
        coverHtml(t, 'cover') +
        '<span class="meta">' +
          '<span class="title" dir="auto">' + esc(t.title) + '</span>' +
          '<span class="sub" dir="auto">' + esc(t.performer || 'Unknown artist') + '</span>' +
          '<span class="info" dir="auto">' + esc(infoLine(t)) + '</span>' +
        '</span>' +
        '<button class="iconbtn fav' + (isFav(t.id) ? ' on' : '') + '" data-fav="' + esc(t.id) + '" title="Favorite">' +
          '<svg width="19" height="19"><use href="#i-heart' + (isFav(t.id) ? '-fill' : '') + '"/></svg></button>' +
        '<button class="iconbtn" data-delete="' + esc(t.id) + '" title="Delete song">' +
          '<svg width="19" height="19"><use href="#i-trash"/></svg></button>' +
        '<button class="iconbtn" data-add="' + esc(t.id) + '" title="More options">' +
          '<svg width="19" height="19"><use href="#i-plus"/></svg></button>' +
      '</div>';
    }).join('');
    listEl.querySelectorAll('.track').forEach(function (el) {
      el.addEventListener('click', function (e) {
        if (e.target.closest('button')) return;
        playTrack(el.dataset.id, viewTracks.map(function (t) { return t.id; }));
      });
    });
    listEl.querySelectorAll('[data-fav]').forEach(function (b) {
      b.addEventListener('click', function () { toggleFav(b.dataset.fav); });
    });
    listEl.querySelectorAll('[data-add]').forEach(function (b) {
      b.addEventListener('click', function () { openAddSheet(b.dataset.add); });
    });
    listEl.querySelectorAll('[data-delete]').forEach(function (b) {
      b.addEventListener('click', function () { deleteSong(b.dataset.delete); });
    });
  }
  renderQueue();
}

function renderQueue() {
  var box = document.getElementById('queuebox');
  box.style.display = queue.length ? 'block' : 'none';
  document.getElementById('queuelist').innerHTML = queue.map(function (id, i) {
    var t = byId(id);
    if (!t) return '';
    return '<div class="qrow"><span dir="auto">' + esc(t.title) +
      (t.performer ? ' — ' + esc(t.performer) : '') + '</span>' +
      '<button class="iconbtn" data-qdel="' + i + '" title="Remove" style="width:30px;height:30px">' +
      '<svg width="15" height="15"><use href="#i-x"/></svg></button></div>';
  }).join('');
  document.querySelectorAll('[data-qdel]').forEach(function (b) {
    b.addEventListener('click', function () { queue.splice(Number(b.dataset.qdel), 1); renderQueue(); });
  });
}

function toggleFav(id) {
  favorites = isFav(id) ? favorites.filter(function (x) { return x !== id; }) : favorites.concat(id);
  store.set('favorites', favorites);
  renderViews(); render(); syncNowFav();
}

var hiddenIds = store.get('hiddenIds', []);
if (!Array.isArray(hiddenIds)) hiddenIds = [];
function deleteSong(id) {
  if (!confirm('Delete this song from the player?')) return;
  function purgeCache() {
    if (window.caches) caches.open('songs-v1')
      .then(function (c) { return c.delete('/stream/' + encodeURIComponent(id)); })
      .catch(function () {});
  }
  function hideLocally(message) {
    purgeCache();
    if (!hiddenIds.includes(id)) { hiddenIds.push(id); store.set('hiddenIds', hiddenIds); }
    render();
    if (message) alert(message);
  }
  var token = localStorage.getItem('settingsToken');
  if (!token) return hideLocally();
  fetch('/api/admin/delete-track', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: id }),
  }).then(function (r) {
    if (r.ok) { purgeCache(); return load(true); }
    if (r.status === 401) localStorage.removeItem('settingsToken');
    // Expired/invalid settings token: hide here and say so, instead of
    // silently leaving the song in the list.
    hideLocally('Settings link expired, so the song was only hidden on this device. ' +
      'Send /settings to the bot for a fresh link to delete it for everyone.');
  }).catch(function () {
    hideLocally('Could not reach the server, so the song was only hidden on this device.');
  });
}
var fillingCache = {};
async function fillSongCache(id, url) {
  if (fillingCache[id]) return;
  fillingCache[id] = true;
  // Wait a few seconds: if the user skips quickly, do not download the
  // whole song just to cache it.
  // Wait until the song is fully buffered so caching reuses the browser
  // cache instead of downloading the song a second time.
  for (var i = 0; i < 120; i++) {
    await new Promise(function (r) { setTimeout(r, 5000); });
    if (currentId !== id) { fillingCache[id] = false; return; }
    if (audio.duration && audio.buffered.length &&
        audio.buffered.end(audio.buffered.length - 1) >= audio.duration - 1) break;
    if (i === 119) { fillingCache[id] = false; return; }
  }
  try {
    if (currentId !== id) return;
    var settings = await caches.open('cache-settings');
    var flag = await settings.match('/__enabled');
    if (flag && (await flag.text()) === '0') return;
    var res = await fetch(url);
    if (!res.ok) return;
    var cache = await caches.open('songs-v1');
    await cache.put(url, res);
  } catch (e) {} finally { delete fillingCache[id]; }
}
async function playTrack(id, order, autoplay) {
  var t = byId(id);
  if (!t) return false;
  if (autoplay !== false) userPaused = false;
  currentId = id;
  if (order) playOrder = order;
  var url = '/stream/' + encodeURIComponent(id);
  var src = url;
  try {
    var cache = await caches.open('songs-v1');
    var hit = await cache.match(url);
    if (hit) src = URL.createObjectURL(await hit.blob());
    else fillSongCache(id, url);
  } catch (e) {}
  if (currentId !== id) return false;
  if (window.__blobUrl) URL.revokeObjectURL(window.__blobUrl);
  window.__blobUrl = src.startsWith('blob:') ? src : null;
  audio.src = src;
  audio.playbackRate = speeds[speedIdx];
  if (autoplay !== false) audio.play().catch(function () {});
  document.getElementById('now').textContent = t.title;
  document.getElementById('nowinfo').textContent =
    (t.performer || 'Unknown artist') + ' · ' + infoLine(t);
  var nc = document.getElementById('nowcover');
  if (t.has_cover) {
    nc.outerHTML = '<img class="nowcover" id="nowcover" src="/cover/' + encodeURIComponent(id) + '" alt="">';
  } else {
    nc.outerHTML = '<div class="nowcover" id="nowcover">' + esc(String(t.title || '♪').charAt(0)) + '</div>';
  }
  document.title = t.title + (t.performer ? ' — ' + t.performer : '');
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title, artist: t.performer || '',
      artwork: t.has_cover ? [{ src: '/cover/' + encodeURIComponent(id), sizes: '512x512', type: 'image/jpeg' }] : [],
    });
  }
  syncNowFav();
  render();
  return true;
}
function syncNowFav() {
  var b = document.getElementById('nowFav');
  b.classList.toggle('on', !!currentId && isFav(currentId));
  b.querySelector('use').setAttribute('href', currentId && isFav(currentId) ? '#i-heart-fill' : '#i-heart');
}

async function playFromQueue() {
  while (queue.length) {
    if (await playTrack(queue.shift())) { renderQueue(); return true; }
  }
  renderQueue();
  return false;
}
function step(dir) {
  if (dir > 0 && queue.length) {
    return playFromQueue().then(function (ok) { if (!ok) step(1); });
  }
  var order = playOrder.length ? playOrder : viewTracks.map(function (t) { return t.id; });
  if (!order.length) return;
  if (shuffle && order.length > 1) {
    var next;
    do { next = order[Math.floor(Math.random() * order.length)]; } while (next === currentId);
    return playTrack(next);
  }
  var i = order.indexOf(currentId);
  if (i < 0) return playTrack(dir > 0 ? order[0] : order[order.length - 1]);
  playTrack(order[(i + dir + order.length) % order.length]);
}

// Sheets (add to playlist / new playlist)
var sheet = document.getElementById('sheet');
var sheetCard = document.getElementById('sheetCard');
function closeSheet() { sheet.classList.remove('open'); }
sheet.addEventListener('click', function (e) { if (e.target === sheet) closeSheet(); });

function openAddSheet(id) {
  var t = byId(id);
  if (!t) return;
  var names = Object.keys(playlists);
  sheetCard.innerHTML =
    '<h2 dir="auto">' + esc(t.title) + '</h2><div class="sub" dir="auto">' + esc(t.performer || '') + ' · ' + esc(infoLine(t)) + '</div>' +
    '<button class="row" id="sheetQueue"><svg width="18" height="18"><use href="#i-list"/></svg> Play next (queue)</button>' +
    '<a class="row" href="/download/' + encodeURIComponent(id) + '"><svg width="18" height="18"><use href="#i-download"/></svg> Download as file</a>' +
    '<button class="row" id="sheetDelete" style="color:#ff8fa3"><svg width="18" height="18"><use href="#i-trash"/></svg> Delete song</button>' +
    (channelLink(t)
      ? '<a class="row" href="' + channelLink(t) + '" target="_blank" rel="noopener"><svg width="18" height="18"><use href="#i-external"/></svg> View in Telegram channel</a>'
      : '') +
    names.map(function (name) {
      var has = playlists[name].includes(id);
      return '<button class="row" data-pl="' + esc(name) + '">' +
        '<svg width="18" height="18"><use href="#i-' + (has ? 'x' : 'plus') + '"/></svg> ' +
        (has ? 'Remove from ' : 'Add to ') + esc(name) + '</button>';
    }).join('') +
    '<button class="row" id="sheetNew"><svg width="18" height="18"><use href="#i-plus"/></svg> New playlist…</button>';
  sheet.classList.add('open');
  document.getElementById('sheetDelete').addEventListener('click', function () {
    closeSheet(); deleteSong(id);
  });
  document.getElementById('sheetQueue').addEventListener('click', function () {
    queue.push(id); renderQueue(); closeSheet();
  });
  sheetCard.querySelectorAll('[data-pl]').forEach(function (b) {
    b.addEventListener('click', function () {
      var name = b.dataset.pl;
      playlists[name] = playlists[name].includes(id)
        ? playlists[name].filter(function (x) { return x !== id; })
        : playlists[name].concat(id);
      store.set('playlists', playlists);
      renderViews(); render(); closeSheet();
    });
  });
  document.getElementById('sheetNew').addEventListener('click', function () { openNewPlaylist(id); });
}

function openNewPlaylist(addId) {
  if (typeof addId !== 'string') addId = null;
  sheetCard.innerHTML =
    '<h2>New playlist</h2><div class="sub">Give it a name.</div>' +
    '<input type="text" id="plName" placeholder="Playlist name" maxlength="60">' +
    '<button class="primary" id="plCreate">Create</button>';
  sheet.classList.add('open');
  var input = document.getElementById('plName');
  input.focus();
  function create() {
    var name = input.value.trim();
    if (!name || ['__proto__', 'constructor', 'prototype'].includes(name)) return;
    if (!playlists[name]) playlists[name] = [];
    if (addId && !playlists[name].includes(addId)) playlists[name].push(addId);
    store.set('playlists', playlists);
    view = 'playlist:' + name;
    renderViews(); render(); closeSheet();
  }
  document.getElementById('plCreate').addEventListener('click', create);
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') create(); });
}

// Controls
var speeds = [1, 1.25, 1.5, 2, 0.75], speedIdx = 0;
document.getElementById('resumeBtn').addEventListener('click', function () {
  this.style.display = 'none'; userPaused = false; audio.play();
});
document.getElementById('play').addEventListener('click', function () {
  userPaused = !audio.paused;
  if (!currentId) { if (viewTracks.length) playTrack(viewTracks[0].id, viewTracks.map(function (t) { return t.id; })); return; }
  if (audio.paused) audio.play(); else audio.pause();
});
document.getElementById('next').addEventListener('click', function () { step(1); });
document.getElementById('prev').addEventListener('click', function () {
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  step(-1);
});
document.getElementById('back10').addEventListener('click', function () {
  audio.currentTime = Math.max(0, audio.currentTime - 10);
});
document.getElementById('fwd10').addEventListener('click', function () {
  if (audio.duration) audio.currentTime = Math.min(audio.duration, audio.currentTime + 10);
});
document.getElementById('shuffle').addEventListener('click', function (e) {
  shuffle = !shuffle; e.currentTarget.classList.toggle('on', shuffle);
});
document.getElementById('repeat').addEventListener('click', function (e) {
  repeatMode = (repeatMode + 1) % 3;
  e.currentTarget.classList.toggle('on', repeatMode > 0);
  var badge = e.currentTarget.querySelector('.badge');
  if (repeatMode === 2 && !badge) {
    badge = document.createElement('span'); badge.className = 'badge'; badge.textContent = '1';
    e.currentTarget.appendChild(badge);
  } else if (badge) badge.remove();
});
document.getElementById('speed').addEventListener('click', function (e) {
  speedIdx = (speedIdx + 1) % speeds.length;
  audio.playbackRate = speeds[speedIdx];
  e.currentTarget.textContent = speeds[speedIdx] + '×';
});
var volume = document.getElementById('volume');
var savedVolume = Number(store.get('volume', 1));
volume.value = isFinite(savedVolume) ? Math.min(1, Math.max(0, savedVolume)) : 1;
audio.volume = Number(volume.value);
volume.addEventListener('input', function () {
  audio.volume = Number(volume.value);
  store.set('volume', Number(volume.value));
});
document.getElementById('nowFav').addEventListener('click', function () {
  if (currentId) toggleFav(currentId);
});
document.getElementById('clearQueue').addEventListener('click', function () { queue = []; renderQueue(); });

audio.addEventListener('play', function () {
  document.getElementById('playIcon').setAttribute('href', '#i-pause');
});
audio.addEventListener('pause', function () {
  document.getElementById('playIcon').setAttribute('href', '#i-play');
  savePlayback();
});
audio.addEventListener('ended', function () {
  if (repeatMode === 2) { audio.currentTime = 0; audio.play(); return; }
  if (queue.length) {
    playFromQueue().then(function (ok) { if (!ok) step(1); });
    return;
  }
  var order = playOrder.length ? playOrder : viewTracks.map(function (t) { return t.id; });
  var i = order.indexOf(currentId);
  if (repeatMode === 0 && i === order.length - 1 && !shuffle) { userPaused = true; savePlayback(); return; }
  step(1);
});
var lastSave = 0;
audio.addEventListener('timeupdate', function () {
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); savePlayback(); }
  document.getElementById('cur').textContent = fmt(audio.currentTime);
  document.getElementById('dur').textContent = fmt(audio.duration);
  var seek = document.getElementById('seek');
  if (audio.duration && document.activeElement !== seek) {
    seek.value = (audio.currentTime / audio.duration) * 100;
  }
});
document.getElementById('seek').addEventListener('input', function (e) {
  if (audio.duration) audio.currentTime = (Number(e.target.value) / 100) * audio.duration;
});

var searchEl = document.getElementById('search');
searchEl.addEventListener('input', function () {
  document.getElementById('clearSearch').style.display = searchEl.value ? 'inline-flex' : 'none';
  render();
});
document.getElementById('clearSearch').addEventListener('click', function () {
  searchEl.value = '';
  document.getElementById('clearSearch').style.display = 'none';
  render(); searchEl.focus();
});
document.addEventListener('keydown', function (e) {
  if (e.target.matches('input, select, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); document.getElementById('play').click(); }
  else if (e.key === 'ArrowRight') audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10);
  else if (e.key === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 10);
  else if (e.key === 'n') step(1);
  else if (e.key === 'p') step(-1);
});
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', function () { userPaused = false; audio.play(); });
  navigator.mediaSession.setActionHandler('pause', function () { userPaused = true; audio.pause(); });
  navigator.mediaSession.setActionHandler('nexttrack', function () { step(1); });
  navigator.mediaSession.setActionHandler('previoustrack', function () { step(-1); });
  try {
    navigator.mediaSession.setActionHandler('seekbackward', function () {
      audio.currentTime = Math.max(0, audio.currentTime - 10);
    });
    navigator.mediaSession.setActionHandler('seekforward', function () {
      if (audio.duration) audio.currentTime = Math.min(audio.duration, audio.currentTime + 10);
    });
  } catch (e) {}
}
load();

// ---------- Settings panel (owner only, token from bot /settings link) ----------
(function () {
  var hashMatch = location.hash.match(/settings=([0-9]+\.[a-f0-9]+)/);
  if (hashMatch) {
    localStorage.setItem('settingsToken', hashMatch[1]);
    history.replaceState(null, '', location.pathname);
  }
  var token = localStorage.getItem('settingsToken') || '';
  var panel = document.getElementById('settings');
  var timer = null;
  function headers() { return { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' }; }
  function msg(text) { document.getElementById('settingsMsg').textContent = text; }

  function fmtMB(bytes) { return (bytes / 1048576).toFixed(1) + ' MB'; }

  // ---------- Cache tab ----------
  // Played songs are stored by the service worker in 'songs-v1'.
  // Toggle: 'cache-settings' entry '/__enabled' absent (or not "0") = on.
  async function cacheEnabled() {
    try {
      var c = await caches.open('cache-settings');
      var hit = await c.match('/__enabled');
      if (!hit) return true;
      return (await hit.text()).trim() !== '0';
    } catch (e) { return true; }
  }
  async function setCacheEnabled(on) {
    var c = await caches.open('cache-settings');
    if (on) await c.delete('/__enabled');
    else await c.put('/__enabled', new Response('0'));
  }
  function cachedTrackId(request) {
    try {
      var path = new URL(request.url).pathname;
      return decodeURIComponent(path.slice('/stream/'.length));
    } catch (e) { return ''; }
  }
  async function renderCache() {
    var el = document.getElementById('cacheBody');
    if (!el) return;
    if (!allTracks.length && !window.__cacheLoadTried) { window.__cacheLoadTried = true; try { await load(); } catch (e) {} }
    var requests = [], enabled = true, estimate = '';
    try {
      var songCache = await caches.open('songs-v1');
      requests = await songCache.keys();
    } catch (e) {}
    enabled = await cacheEnabled();
    try {
      if (navigator.storage && navigator.storage.estimate) {
        var est = await navigator.storage.estimate();
        estimate = 'Browser storage: ' + fmtMB(est.usage || 0) +
          (est.quota ? ' of ' + fmtMB(est.quota) : '');
      }
    } catch (e) {}

    var entries = requests.map(function (req) {
      var id = cachedTrackId(req);
      return { req: req, id: id, track: byId(id) || null };
    });
    var totalSize = entries.reduce(function (n, e) {
      return n + (e.track ? (e.track.file_size || 0) : 0);
    }, 0);

    // Per-channel breakdown: track id is "<channelId>:<messageId>".
    var byChannel = {};
    entries.forEach(function (e) {
      var key = e.id.split(':')[0] || '';
      if (!byChannel[key]) byChannel[key] = { count: 0, size: 0 };
      byChannel[key].count += 1;
      byChannel[key].size += e.track ? (e.track.file_size || 0) : 0;
    });
    function channelTitle(key) {
      var c = channels.find(function (x) { return String(x.chat_id) === key; });
      return c ? (c.title || c.username || 'Channel') : 'Other';
    }

    var html = '<div class="card"><h3>Song cache</h3>' +
      '<div class="meta">' + entries.length + ' songs · ' + fmtMB(totalSize) + '</div>' +
      (estimate ? '<div class="meta">' + esc(estimate) + '</div>' : '') +
      '<label class="toggle-row"><input type="checkbox" id="cacheToggle"' +
      (enabled ? ' checked' : '') + '><span>Cache played songs</span></label>' +
      '<div class="cache-actions">' +
      '<button class="pillbtn" id="clearSongCache" style="background:#2a3042">Clear song cache</button>' +
      '<button class="pillbtn" id="clearAppCache" style="background:#2a3042">Clear app cache</button>' +
      '</div></div>';

    var channelKeys = Object.keys(byChannel);
    if (channelKeys.length) {
      html += '<div class="card"><h3>By channel</h3>' + channelKeys.map(function (key) {
        var g = byChannel[key];
        return '<div class="chanrow"><div class="meta"><b dir="auto">' +
          esc(channelTitle(key)) + '</b>' +
          '<div class="sub">' + g.count + ' songs · ' + fmtMB(g.size) + '</div></div>' +
          '<button class="pillbtn smallbtn" data-clear-channel="' + esc(key) +
          '" style="background:#2a3042">Clear</button></div>';
      }).join('') + '</div>';
    }

    html += '<div class="card"><h3>Cached songs</h3>';
    if (!entries.length) {
      html += '<div class="meta">Nothing cached yet. Play a song and it is saved here.</div>';
    } else {
      html += entries.map(function (e) {
        var t = e.track;
        return '<div class="chanrow"><div class="meta"><b dir="auto">' +
          esc(t ? t.title : e.id) + '</b>' +
          '<div class="sub" dir="auto">' +
          esc(t ? (t.performer || 'Unknown artist') : 'Not in library') +
          (t && t.file_size ? ' · ' + fmtMB(t.file_size) : '') + '</div></div>' +
          '<button class="pillbtn smallbtn" data-remove-cached="' + esc(e.id) +
          '" style="background:#2a3042">Remove</button></div>';
      }).join('');
    }
    html += '</div>';

    html += '<div class="card"><h3>This device</h3>' +
      '<div class="meta">Favorites: ' + favorites.length + ' · Playlists: ' +
      Object.keys(playlists).length + ' · Hidden songs: ' + hiddenIds.length + '</div>' +
      '<div class="cache-actions">' +
      '<button class="pillbtn" id="enableNotify" style="background:#2a3042">Resume notification</button>' +
      '<button class="pillbtn" id="restoreHidden" style="background:#2a3042">Show hidden songs</button>' +
      '</div></div>';
    el.innerHTML = html;

    document.getElementById('cacheToggle').addEventListener('change', async function () {
      await setCacheEnabled(this.checked);
    });
    document.getElementById('clearSongCache').addEventListener('click', async function () {
      if (!confirm('Delete all cached songs from this device?')) return;
      await caches.delete('songs-v1');
      renderCache();
    });
    document.getElementById('clearAppCache').addEventListener('click', async function () {
      var keys = await caches.keys();
      await Promise.all(keys
        .filter(function (k) { return k !== 'songs-v1' && k !== 'cache-settings'; })
        .map(function (k) { return caches.delete(k); }));
      alert('App cache cleared. Cached songs were kept.');
      renderCache();
    });
    el.querySelectorAll('[data-clear-channel]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var prefix = b.dataset.clearChannel + ':';
        var cache = await caches.open('songs-v1');
        await Promise.all(entries
          .filter(function (e) { return e.id === b.dataset.clearChannel || e.id.startsWith(prefix); })
          .map(function (e) { return cache.delete(e.req); }));
        renderCache();
      });
    });
    el.querySelectorAll('[data-remove-cached]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var entry = entries.find(function (e) { return e.id === b.dataset.removeCached; });
        if (entry) {
          var cache = await caches.open('songs-v1');
          await cache.delete(entry.req);
        }
        renderCache();
      });
    });
    document.getElementById('enableNotify').addEventListener('click', async function () {
      if (!('Notification' in window)) return alert('Notifications are not supported here.');
      var perm = await Notification.requestPermission();
      alert(perm === 'granted' ? 'Resume notifications are on.' : 'Notification permission was not granted.');
    });
    document.getElementById('restoreHidden').addEventListener('click', function () {
      hiddenIds = []; store.set('hiddenIds', hiddenIds); render(); renderCache();
    });
  }
  function renderImports(data) {
    document.getElementById('settingsBody').style.display = 'block';
    var approvals = data.approvals || [];
    var nameOf = function (chatId) {
      var c = (data.channels || []).find(function (x) { return x.chat_id === chatId; });
      return c ? (c.title || c.username || 'Channel') : 'Channel';
    };
    document.getElementById('cancelImportBtn').style.display =
      data.imports.some(function (j) { return j.status === 'active'; }) ? 'inline-block' : 'none';
    var html = '';
    if (approvals.length) {
      html += '<div class="card"><h3>Possible duplicates — your choice</h3>' +
        approvals.map(function (a) {
          return '<div class="chanrow"><div class="meta">' +
            '<b dir="auto">' + esc(a.title) + '</b>' +
            '<div class="sub" dir="auto">New from ' + esc(nameOf(a.from_chat_id)) +
            (a.performer ? ' · ' + esc(a.performer) : '') + '</div>' +
            '<div class="sub" dir="auto">Already in library: ' + esc(a.existing_title || '') +
            (a.existing_performer ? ' · ' + esc(a.existing_performer) : '') + '</div></div>' +
            '<button class="pillbtn" data-add="' + esc(a.id) + '">Add anyway</button>' +
            '<button class="pillbtn" data-skip="' + esc(a.id) + '" style="background:#2a3042">Skip</button></div>';
        }).join('') + '</div>';
    }
    html += '<div class="card"><h3>Channels</h3>';
    if (!(data.channels || []).length) html += '<div class="meta">No channels yet. Add one above.</div>';
    (data.channels || []).forEach(function (c) {
      var job = data.imports.find(function (j) { return j.source === c.chat_id && j.status === 'active'; });
      var last = c.last_checked_at ? new Date(c.last_checked_at * 1000).toLocaleString() : 'never';
      html += '<div class="chanrow"><div class="meta"><b dir="auto">' +
        esc(c.title || c.username || 'Channel') + '</b>' +
        '<div class="sub">' + (c.songs || 0) + ' songs · last checked ' + esc(last) +
        (Number(c.scan_interval_hours) ? ' · full scan daily' : ' · auto-scan off') +
        '</div></div>' +
        (job ? '<span class="badge live">Scanning ' + (job.percent === null ? '' : job.percent + '%') + '</span>' : '') +
        '</div>';
      if (job) {
        html += '<div class="bar"><div style="width:' + (job.percent || 0) + '%"></div></div>' +
          '<div class="meta">' + job.scanned + '/' + (job.last_id || '?') + ' posts · ' +
          job.added + ' new songs</div>';
      }
      html += '<div class="chanrow" style="border-top:0;padding-top:2px">' +
        '<label class="meta">Auto-check ' +
        '<select data-interval="' + esc(c.chat_id) + '">' +
        [[1,'every hour'],[6,'every 6 hours'],[12,'every 12 hours'],[24,'daily'],[0,'off']]
          .map(function (o) {
            return '<option value="' + o[0] + '"' +
              (Number(c.scan_interval_hours) === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
          }).join('') + '</select></label>' +
        '<button class="pillbtn" data-rescan="' + esc(c.chat_id) + '">Scan new</button>' +
        '<button class="pillbtn" data-full="' + esc(c.chat_id) + '" style="background:#2a3042">Full rescan</button>' +
        '<button class="pillbtn" data-remove="' + esc(c.chat_id) + '" style="background:#2a3042">Remove</button></div>';
    });
    html += '</div>';
    html += '<details class="card"><summary style="cursor:pointer;font-weight:650">History</summary>';
    if (!data.imports.length) html += '<div class="meta" style="margin-top:8px">Nothing imported yet.</div>';
    data.imports.forEach(function (job) {
      var when = job.created_at ? new Date(job.created_at * 1000).toLocaleString() : '';
      html += '<div class="chanrow"><span class="badge' +
        (job.status === 'active' ? ' live' : '') + '">' + esc(job.status) + '</span>' +
        '<div class="meta"><b dir="auto">' + esc(nameOf(job.source)) + '</b>' +
        '<div class="sub">' + esc(when) + ' · ' + job.added + ' added · ' +
        job.duplicates + ' duplicates</div></div></div>';
    });
    html += '</details>';
    var wasOpen = !!document.querySelector('#importsList details[open]');
    document.getElementById('importsList').innerHTML = html;
    if (wasOpen) {
      var det = document.querySelector('#importsList details');
      if (det) det.open = true;
    }

    function post(path, body) {
      return fetch(path, { method: 'POST', headers: headers(), body: JSON.stringify(body) })
        .then(function (r) { return r.json(); })
        .then(function (d) { msg(d.message || d.error || ''); refresh(); load(true); })
        .catch(function () { msg('Request failed.'); });
    }
    document.getElementById('importsList')
      .querySelectorAll('[data-add],[data-skip]').forEach(function (b) {
      b.addEventListener('click', function () {
        post('/api/admin/decide', { id: b.dataset.add || b.dataset.skip,
          action: b.dataset.add ? 'add' : 'skip' });
      });
    });
    document.getElementById('importsList').querySelectorAll('[data-rescan]').forEach(function (b) {
      b.addEventListener('click', function () {
        post('/api/admin/add-channel', { channel: b.dataset.rescan });
      });
    });
    document.getElementById('importsList').querySelectorAll('[data-full]').forEach(function (b) {
      b.addEventListener('click', function () {
        post('/api/admin/add-channel', { channel: b.dataset.full, full: true });
      });
    });
    document.getElementById('importsList').querySelectorAll('[data-interval]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        post('/api/admin/channel-settings',
          { channel: sel.dataset.interval, interval_hours: Number(sel.value) });
      });
    });
    document.getElementById('importsList').querySelectorAll('[data-remove]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!confirm('Remove this channel and its songs from the player?')) return;
        post('/api/admin/remove-channel', { channel: b.dataset.remove });
      });
    });
  }
  function refresh() {
    var active = document.activeElement;
    if (active && panel.contains(active) && /SELECT|INPUT/.test(active.tagName)) {
      scheduleRefresh(10000); return;
    }
    if (!token) {
      document.getElementById('importsList').innerHTML =
        '<div class="card"><h3>Channels</h3><div class="meta">Open the bot /settings link once on this device to manage channels.</div></div>';
        return;
    }
    fetch('/api/admin/imports', { headers: headers() })
      .then(function (r) { if (!r.ok) { var e = new Error('locked'); e.status = r.status; throw e; } return r.json(); })
      .then(function (data) {
        renderImports(data);
        scheduleRefresh(data.imports.some(function (j) { return j.status === 'active'; }) ? 10000 : 60000);
      })
      .catch(function (err) {
        if (err && err.status === 401) { token = ''; localStorage.removeItem('settingsToken'); }
        document.getElementById('importsList').innerHTML =
          '<div class="card"><h3>Channels</h3><div class="meta">Channel management link expired. Send /settings to the bot for a new one.</div></div>';
        scheduleRefresh(60000);
      });
  }
  var settingsOpen = false;
  function scheduleRefresh(ms) {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!settingsOpen) return;
    timer = setTimeout(function () {
      // No polling while the tab is hidden; visibilitychange resumes it.
      if (!document.hidden) refresh();
    }, ms);
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && settingsOpen) refresh();
  });
  function showTab(name) {
    panel.style.display = name === 'settings' ? 'block' : 'none';
    document.getElementById('cacheTab').style.display = name === 'cache' ? 'block' : 'none';
    document.getElementById('playerTab').style.display = name === 'player' ? 'block' : 'none';
    document.getElementById('tabPlayer').classList.toggle('on', name === 'player');
    document.getElementById('tabCache').classList.toggle('on', name === 'cache');
    document.getElementById('tabSettings').classList.toggle('on', name === 'settings');
    settingsOpen = name === 'settings';
    if (timer) { clearTimeout(timer); timer = null; }
    if (settingsOpen) refresh();
    if (name === 'cache') renderCache();
  }
  document.getElementById('tabPlayer').addEventListener('click', function () { showTab('player'); });
  document.getElementById('tabCache').addEventListener('click', function () { showTab('cache'); });
  document.getElementById('tabSettings').addEventListener('click', function () { showTab('settings'); });
  if (hashMatch) showTab('settings');
  document.getElementById('addChannelBtn').addEventListener('click', function () {
    var channel = document.getElementById('channelInput').value.trim();
    if (!channel) return msg('Enter a channel ID, @name or post link.');
    msg('Starting…');
    fetch('/api/admin/add-channel', {
      method: 'POST', headers: headers(), body: JSON.stringify({ channel: channel }),
    }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (x) {
      msg(x.ok ? (x.d.message || 'Started.') : 'Failed. Open a fresh /settings link from the bot.');
      if (x.ok) refresh();
    }).catch(function () { msg('Failed. Open a fresh /settings link from the bot.'); });
  });
  document.getElementById('cancelImportBtn').addEventListener('click', function () {
    fetch('/api/admin/cancel-import', { method: 'POST', headers: headers(), body: '{}' })
      .then(function (r) { return r.json(); }).then(function (d) { msg(d.message || ''); refresh(); });
  });
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
var deferredInstall = null;
window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  deferredInstall = e;
  document.getElementById('installBtn').style.display = 'inline-block';
});
document.getElementById('installBtn').addEventListener('click', function () {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  deferredInstall = null;
  this.style.display = 'none';
});
</script></body></html>`;

export const MANIFEST = JSON.stringify({
  name: 'My Music', short_name: 'My Music', start_url: '/', scope: '/',
  display: 'standalone', background_color: '#0e1016', theme_color: '#0e1016',
  icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
});
export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c5cff"/><stop offset="1" stop-color="#00c2a8"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="url(#g)"/><path d="M208 352V160l144-32v176" fill="none" stroke="#fff" stroke-width="32" stroke-linejoin="round"/><circle cx="168" cy="352" r="48" fill="#fff"/><circle cx="312" cy="304" r="48" fill="#fff"/></svg>`;
export const SERVICE_WORKER = `
const SHELL = 'app-shell-v5';
const SONGS = 'songs-v1';
async function songCacheEnabled() {
  try {
    const settings = await caches.open('cache-settings');
    const hit = await settings.match('/__enabled');
    if (!hit) return true; // absent = enabled
    return (await hit.text()).trim() !== '0';
  } catch (err) {
    return true;
  }
}
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon.svg'])));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys
    .filter((k) => k.startsWith('app-shell-') && k !== SHELL)
    .map((k) => caches.delete(k)));
  await self.clients.claim();
})()));
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { c.focus(); c.postMessage({ type: 'resume-play' }); return; }
    return clients.openWindow('/');
  }));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/admin/')) return;
  if (url.pathname.startsWith('/stream/')) {
    // Only full requests are cached; Range requests pass through untouched.
    if (e.request.headers.has('range')) return;
    e.respondWith((async () => {
      const cache = await caches.open(SONGS);
      const hit = await cache.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok && (await songCacheEnabled())) {
        e.waitUntil(cache.put(e.request, res.clone()).catch(() => {}));
      }
      return res;
    })());
    return;
  }
  if (url.pathname === '/api/tracks' || url.pathname === '/api/channels') {
    e.respondWith((async () => {
      const cache = await caches.open(SHELL);
      const hit = await cache.match(e.request);
      const fresh = hit && Date.now() - Number(hit.headers.get('x-cached-at') || 0) < 60000;
      if (fresh && e.request.cache !== 'no-store' && e.request.cache !== 'reload') return hit;
      try {
        const res = await fetch(e.request);
        if (res.ok) {
          const headers = new Headers(res.headers);
          headers.set('x-cached-at', String(Date.now()));
          const copy = new Response(await res.clone().arrayBuffer(),
            { status: res.status, headers });
          e.waitUntil(cache.put(e.request, copy).catch(() => {}));
        }
        return res;
      } catch (err) {
        return hit || new Response(JSON.stringify({ error: 'offline' }),
          { status: 503, headers: { 'content-type': 'application/json' } });
      }
    })());
    return;
  }
  e.respondWith(fetch(e.request).catch(async () =>
    (await caches.match(e.request)) || new Response('Offline', { status: 503 })));
});
`;
