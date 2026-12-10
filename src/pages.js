const STYLE = `
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #101014; color: #f2f2f5; }
  main { max-width: 640px; margin: 0 auto; padding: 20px 16px 140px; }
  h1 { font-size: 22px; margin: 8px 0 16px; }
  input[type=search] {
    width: 100%; padding: 12px 14px; border-radius: 12px; border: 1px solid #2c2c34;
    background: #1a1a21; color: inherit; font-size: 16px;
  }
  .track {
    display: flex; align-items: center; gap: 12px; width: 100%; text-align: left;
    padding: 10px; margin-top: 8px; border: 0; border-radius: 14px;
    background: #1a1a21; color: inherit; cursor: pointer; font: inherit;
  }
  .track.active { background: #26262f; outline: 1px solid #e33; }
  .cover { width: 48px; height: 48px; border-radius: 10px; object-fit: cover; background: #2c2c34; flex: none; }
  .meta { min-width: 0; flex: 1; }
  .title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { color: #9a9aa5; font-size: 13px; margin-top: 2px; }
  .player {
    position: fixed; inset-inline: 0; bottom: 0; background: #17171e;
    border-top: 1px solid #2c2c34; padding: 10px 16px calc(10px + env(safe-area-inset-bottom));
  }
  .player-inner { max-width: 640px; margin: 0 auto; }
  .now { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .controls { display: flex; align-items: center; justify-content: center; gap: 10px; margin-top: 6px; }
  .controls button {
    border: 0; border-radius: 999px; background: #26262f; color: inherit;
    width: 44px; height: 44px; font-size: 18px; cursor: pointer;
  }
  .controls button.on { background: #e33; }
  #play { width: 56px; height: 56px; font-size: 22px; background: #e33; }
  input[type=range] { width: 100%; accent-color: #e33; }
  .times { display: flex; justify-content: space-between; color: #9a9aa5; font-size: 12px; direction: ltr; }
  .empty { color: #9a9aa5; text-align: center; margin-top: 40px; line-height: 2; }
`;

export const PLAYER_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Music Player</title><style>${STYLE}</style></head>
<body><main>
<h1>🎵 My Music</h1>
<input type="search" id="search" placeholder="Search songs or artists…">
<div id="list"></div>
</main>

<div class="player"><div class="player-inner">
  <div class="now" id="now">No song selected</div>
  <input type="range" id="seek" min="0" max="100" value="0" step="0.1">
  <div class="times"><span id="cur">0:00</span><span id="dur">0:00</span></div>
  <div class="controls">
    <button id="shuffle" title="Shuffle">🔀</button>
    <button id="prev" title="Previous">⏮</button>
    <button id="play" title="Play">▶</button>
    <button id="next" title="Next">⏭</button>
    <button id="repeat" title="Repeat">🔁</button>
  </div>
</div></div>
<audio id="audio" preload="metadata"></audio>

<script>
const audio = document.getElementById('audio');
const listEl = document.getElementById('list');
let tracks = [], current = -1, shuffle = false, repeat = false;

const fmt = (s) => {
  if (!isFinite(s)) return '0:00';
  s = Math.floor(s);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function load(q = '') {
  const res = await fetch('/api/tracks?q=' + encodeURIComponent(q));
  if (!res.ok) { location.reload(); return; }
  tracks = (await res.json()).tracks;
  render();
}

function render() {
  if (!tracks.length) {
    listEl.innerHTML = '<p class="empty">No songs indexed yet.<br>Post a song in the channel or forward one to the bot.</p>';
    return;
  }
  listEl.innerHTML = tracks.map((t, i) =>
    '<button class="track' + (i === current ? ' active' : '') + '" data-i="' + i + '">' +
    (t.has_cover
      ? '<img class="cover" loading="lazy" src="/cover/' + encodeURIComponent(t.id) + '" alt="">'
      : '<div class="cover"></div>') +
    '<span class="meta"><span class="title">' + esc(t.title) + '</span>' +
    '<span class="sub">' + esc(t.performer || '') +
    (t.duration ? ' · ' + fmt(t.duration) : '') + '</span></span></button>'
  ).join('');
  listEl.querySelectorAll('.track').forEach((el) =>
    el.addEventListener('click', () => playAt(Number(el.dataset.i))));
}

function playAt(i) {
  if (i < 0 || i >= tracks.length) return;
  current = i;
  const t = tracks[i];
  audio.src = '/stream/' + encodeURIComponent(t.id);
  audio.play();
  document.getElementById('now').textContent =
    t.title + (t.performer ? ' — ' + t.performer : '');
  document.getElementById('play').textContent = '⏸';
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title,
      artist: t.performer || '',
      artwork: t.has_cover
        ? [{ src: '/cover/' + encodeURIComponent(t.id), sizes: '512x512', type: 'image/jpeg' }]
        : [],
    });
  }
  render();
}

function step(dir) {
  if (!tracks.length) return;
  if (shuffle) return playAt(Math.floor(Math.random() * tracks.length));
  playAt((current + dir + tracks.length) % tracks.length);
}

document.getElementById('play').addEventListener('click', () => {
  if (current < 0) return playAt(0);
  if (audio.paused) { audio.play(); } else { audio.pause(); }
});
document.getElementById('next').addEventListener('click', () => step(1));
document.getElementById('prev').addEventListener('click', () => step(-1));
document.getElementById('shuffle').addEventListener('click', (e) => {
  shuffle = !shuffle; e.currentTarget.classList.toggle('on', shuffle);
});
document.getElementById('repeat').addEventListener('click', (e) => {
  repeat = !repeat; e.currentTarget.classList.toggle('on', repeat);
});
audio.addEventListener('play', () => document.getElementById('play').textContent = '⏸');
audio.addEventListener('pause', () => document.getElementById('play').textContent = '▶');
audio.addEventListener('ended', () => repeat ? playAt(current) : step(1));
audio.addEventListener('timeupdate', () => {
  document.getElementById('cur').textContent = fmt(audio.currentTime);
  document.getElementById('dur').textContent = fmt(audio.duration);
  const seek = document.getElementById('seek');
  if (audio.duration) seek.value = (audio.currentTime / audio.duration) * 100;
});
document.getElementById('seek').addEventListener('input', (e) => {
  if (audio.duration) audio.currentTime = (Number(e.target.value) / 100) * audio.duration;
});
let searchTimer;
document.getElementById('search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => load(e.target.value.trim()), 250);
});
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => audio.play());
  navigator.mediaSession.setActionHandler('pause', () => audio.pause());
  navigator.mediaSession.setActionHandler('nexttrack', () => step(1));
  navigator.mediaSession.setActionHandler('previoustrack', () => step(-1));
}
load();
</script></body></html>`;
