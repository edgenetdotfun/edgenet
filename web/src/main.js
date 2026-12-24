import { EFFECTS, animateImage } from './animate.js';
import * as wallet from './wallet.js';
import { BRAND } from './brand.js';
import { verifyTx, verifyTxBytes, setEdgeRpc, rpc as edgeRpc } from './pq.js';
import * as TWIN from '../../lib/twin.js';
import * as qid from './qid.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import { holdersRoot, sha256Hex, parseRecord, parseMessage, parseSplit, MESSAGE_MAX_CHARS, claimStatement, WSOL } from '../../lib/records.js';
import { leafHash, mth, verifyInclusion, verifyConsistency, toHex, fromHex, parseShard, parseAnchor } from '../../lib/log.js';
import { decode as rsDecode } from '../../lib/rs.js';
import { checkTx, checkSplit } from '../../lib/txcheck.js';
import * as SPL from '../../lib/split.js';
const b64Bytes = (b64) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');
const api = async (path, body) => {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
};
const usd = (n) => (n == null ? '–' : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`);
const ago = (t) => { if (!t) return ''; const s = (Date.now() - t) / 1000; return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; };
const num = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));

/* ───────────── the painted grid ───────────── */
const COLORS = { '⬛': '#0b0a09', '⬜': '#d9d9d9', '🟥': '#d52815', '🟧': '#ff8d0b', '🟨': '#f6c107', '🟩': '#09b307', '🟦': '#0d62f2', '🟪': '#bb38ff', '🟫': '#794624' };
const cells = (row) => [...row].filter((ch) => COLORS[ch]);
export function gridHtml(rows, { cls = '', upTo = Infinity, scan = false } = {}) {
  if (!rows?.length) return '';
  const cols = cells(rows[0]).length;
  let html = `<div class="grid ${cls}" style="--cols:${cols};--rows:${rows.length}">`;
  rows.forEach((r, y) => { for (const ch of cells(r)) html += `<i style="--y:${y}${y < upTo ? `;background:${COLORS[ch]}` : ''}"></i>`; });
  if (scan && upTo < rows.length) html += `<b class="scan" style="top:calc(${upTo} / ${rows.length} * 100%)"></b>`;
  return `${html}</div>`;
}
function animateGrid(el, rows, { msPerRow = 90, loop = false, onRow = null } = {}) {
  let y = 0, stop = false;
  const step = () => {
    if (stop || !document.body.contains(el)) return;
    el.innerHTML = gridHtml(rows, { upTo: y, scan: true });
    onRow?.(y);
    if (y++ < rows.length) setTimeout(step, msPerRow);
    else if (loop) setTimeout(() => { y = 0; step(); }, 3500);
  };
  step();
  return () => { stop = true; };
}

// the hero's stand-in until the first coin is painted: the Edgenet logo, run through the real converter at build time
import DEMO from './demo.json';

/* ───────────── shell ───────────── */
let config = null;
const app = $('#app');
const logoImg = (cls = '') => `<img class="logo-img ${cls}" src="${BRAND.logo}" alt="">`;
function header() {
  const w = wallet.state();
  return `<header class="top">
    <a class="brand" href="/">${logoImg()}<span>${esc(BRAND.name)}</span></a>
    <nav id="nav">${[['explore', 'Explore'], ['launch', 'Launch'], ['gallery', 'Gallery'], ['id', 'Quantum ID'], ['quantum', 'Quantum check'], ['stats', 'Stats'], ['docs', 'Docs']].map(([p, t]) => `<a href="/${p}"${location.pathname.split('/')[1] === p ? ' class="on" aria-current="page"' : ''}>${t}</a>`).join('')}<span class="nav-extra">${BRAND.x ? `<a href="${esc(BRAND.x)}" target="_blank" rel="noopener">X</a>` : ''}${BRAND.github ? `<a href="${esc(BRAND.github)}" target="_blank" rel="noopener">GitHub</a>` : ''}</span></nav>
    <div class="right">
      ${config?.official?.mint ? `<button class="ca" data-copy="${esc(config.official.mint)}"><b>CA</b> ${short(config.official.mint)}</button>` : ''}
      ${BRAND.x ? `<a class="icon" href="${esc(BRAND.x)}" target="_blank" rel="noopener" aria-label="X"><svg viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M18.9 2H22l-7.6 8.7L23 22h-6.8l-5.3-6.9L4.8 22H1.7l8.1-9.3L1 2h7l4.8 6.3L18.9 2Zm-1.2 18h1.9L6.4 3.9H4.4L17.7 20Z"/></svg></a>` : ''}
      ${BRAND.github ? `<a class="icon" href="${esc(BRAND.github)}" target="_blank" rel="noopener" aria-label="GitHub"><svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.53-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5Z"/></svg></a>` : ''}
      ${w ? `<div class="wmenu-wrap"><button class="wallet on" id="wbtn" aria-haspopup="true" aria-expanded="false">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ''}${esc(short(w.address))}<svg class="caret" viewBox="0 0 12 12" width="10" height="10"><path d="M2 4.5 6 8.5 10 4.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></button><div class="wmenu" id="wmenu" hidden></div></div>` : '<button class="wallet" id="wbtn">Connect wallet</button>'}
      <button class="menu-btn" id="mbtn" aria-label="Menu" aria-controls="nav" aria-expanded="false"><svg viewBox="0 0 20 20" width="18" height="18"><path d="M3 6h14M3 10h14M3 14h14" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></button>
    </div>
  </header>`;
}
function bindHeader() {
  $('#wbtn')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    $('header.top')?.classList.remove('open'); $('#mbtn')?.setAttribute('aria-expanded', 'false');
    if (wallet.state()) return toggleWalletMenu();
    try { await pickWallet(); } catch (err) { toast(err.message); }
  });
  // phones and tablets: the page links fold into a menu under the header
  const top = $('header.top'), mb = $('#mbtn');
  if (!top || !mb) return;
  const setOpen = (on) => { top.classList.toggle('open', on); mb.setAttribute('aria-expanded', String(on)); };
  mb.addEventListener('click', (e) => { e.stopPropagation(); closeWalletMenu(); setOpen(!top.classList.contains('open')); });
  $('#nav')?.addEventListener('click', (e) => { if (e.target.closest('a')) setOpen(false); });
  const away = (e) => { if (!top.isConnected) return off(); if (!top.contains(e.target)) setOpen(false); };
  const esc_ = (e) => { if (e.key === 'Escape') setOpen(false); };
  const off = () => { document.removeEventListener('click', away); document.removeEventListener('keydown', esc_); };
  document.addEventListener('click', away); document.addEventListener('keydown', esc_);
}

/* ───────────── wallet menu: address, creator rewards to claim, disconnect ───────────── */
const units = (raw, decimals) => {
  const v = Number(BigInt(raw)) / 10 ** decimals;
  return v === 0 ? '0' : v < 0.0001 ? '<0.0001' : v.toLocaleString('en-US', { maximumFractionDigits: v >= 1000 ? 2 : 4 });
};
let menuOff = null;
function closeWalletMenu() { const m = $('#wmenu'); if (m) m.hidden = true; $('#wbtn')?.setAttribute('aria-expanded', 'false'); menuOff?.(); menuOff = null; }
function toggleWalletMenu() {
  const m = $('#wmenu');
  if (!m) return;
  if (!m.hidden) return closeWalletMenu();
  m.hidden = false;
  $('#wbtn').setAttribute('aria-expanded', 'true');
  const away = (e) => { if (!e.target.closest('.wmenu-wrap')) closeWalletMenu(); };
  const key = (e) => { if (e.key === 'Escape') closeWalletMenu(); };
  document.addEventListener('click', away); document.addEventListener('keydown', key);
  menuOff = () => { document.removeEventListener('click', away); document.removeEventListener('keydown', key); };
  drawWalletMenu();
}
function drawWalletMenu() {
  const m = $('#wmenu'), w = wallet.state();
  if (!m || !w) return;
  m.innerHTML = `<div class="wm-head">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ''}<div><b>${esc(w.name || 'Wallet')}</b><button class="wm-addr" data-copy="${esc(w.address)}" title="Copy address">${esc(short(w.address))} <span>Copy</span></button></div></div>
    <div class="wm-sec wm-links"><a class="wm-item" href="/my-tokens">My tokens</a></div>
    <button class="wm-out" id="wm-out">Disconnect</button>`;
  m.querySelector('.wm-item').addEventListener('click', () => closeWalletMenu());
  m.querySelector('#wm-out').addEventListener('click', async () => { closeWalletMenu(); try { await wallet.disconnect(); } catch (e) { toast(e.message); } });
}

/* ───────────── my tokens: every token the wallet launched, and its creator rewards to claim ───────────── */
function myTokensPage() {
  return `<main class="wrap mytokens">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>My tokens.</h1>
    <div id="my"><p class="muted center">Loading…</p></div>
  </main>`;
}
function loadMyTokens() {
  const draw = async () => {
    const box = $('#my'), w = wallet.state();
    if (!box) return;
    if (!w) {
      box.innerHTML = `<div class="panel my-empty"><p>Connect a wallet to see the tokens you launched.</p><button class="btn" id="my-connect">Connect wallet</button></div>`;
      $('#my-connect').addEventListener('click', () => pickWallet().catch((e) => toast(e.message)));
      return;
    }
    const [list, r] = await Promise.all([
      api(`/api/coins?launcher=${w.address}`).catch(() => []),
      api(`/api/rewards?wallet=${w.address}`).catch((e) => ({ error: e.message })),
    ]);
    if (wallet.state()?.address !== w.address || !$('#my')) return;
    const rewards = r.error ? `<p class="muted">${esc(r.error)}</p>`
      : !r.tokens ? `<p class="muted">Tokens you launch with Deployer rewards collect their creator fees here. Tokens with Holder rewards pay their holders directly.</p>`
      : r.groups.map((g) => `<div class="wm-row">
          <div><b>${units(g.waiting, g.decimals)} ${esc(g.symbol)}</b><small>${g.tokens.map((t) => `$${esc(t.symbol)}`).slice(0, 6).join(' · ')}${g.tokens.length > 6 ? ` +${g.tokens.length - 6}` : ''}</small></div>
          <button class="wm-claim" data-claim="${esc(g.key)}" ${BigInt(g.waiting) > 0n ? '' : 'disabled'}>Claim</button></div>`).join('');
    box.innerHTML = `<section class="panel my-rewards"><h2>Creator rewards</h2>${rewards}</section>
      <h2 class="my-launched">Launched</h2>
      ${list.length ? `<div class="cards">${list.map((c) => card(c)).join('')}</div>` : `<p class="muted my-none">No tokens launched from this wallet yet. <a href="/launch">Launch one</a>.</p>`}`;
    box.querySelectorAll('[data-claim]').forEach((b) => b.addEventListener('click', () => claimRewards(b, draw)));
  };
  draw();
  cleanup.push(wallet.onChange(() => draw()));
}
async function claimRewards(b, redraw) {
  const w = wallet.state();
  if (!w) return;
  const all = document.querySelectorAll('[data-claim]');
  all.forEach((x) => { x.disabled = true; });
  b.textContent = 'Preparing…';
  try {
    const prep = await api('/api/rewards/prepare', { wallet: w.address, key: b.dataset.claim });
    checkTx(b64Bytes(prep.transaction), { kind: 'claim', payer: w.address });
    b.textContent = 'Approve in wallet…';
    const signed = await wallet.signTransaction(prep.transaction);
    b.textContent = 'Claiming…';
    await api('/api/rewards/submit', { wallet: w.address, transaction: signed });
    toast(`Claimed ${units(prep.amount ?? prep.waiting, prep.decimals)} ${prep.symbol}${prep.more ? '. More tokens have fees waiting: claim again for the rest.' : ''}`);
  } catch (e) {
    toast(/reject|cancel|denied/i.test(e.message) ? 'Claim cancelled' : e.message);
  }
  redraw();
}
/* Clean URLs (no "#"): /, /launch, /coin/<mint>. The server answers every non-file path with the page. */
function go(to) { if (to !== location.pathname) history.pushState(null, '', to); render(); }
document.addEventListener('click', (e) => {
  const link = e.target.closest('a[href^="/"]');
  if (link && !link.closest('[data-go]') && !link.target && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0 && !link.getAttribute('href').startsWith('/api/')) {
    e.preventDefault(); go(link.getAttribute('href')); return;
  }
  const dg = e.target.closest('[data-go]');
  if (dg) {
    e.preventDefault();
    const id = dg.dataset.go;
    if (location.pathname !== '/') { go('/'); setTimeout(() => $(`#${id}`)?.scrollIntoView({ behavior: 'smooth' }), 350); } else $(`#${id}`)?.scrollIntoView({ behavior: 'smooth' });
    return;
  }
  const b = e.target.closest('[data-copy]');
  if (b) navigator.clipboard.writeText(b.dataset.copy).then(() => toast('Copied'));
});
async function pickWallet() {
  const ws = wallet.wallets();
  if (ws.length <= 1) return wallet.connect(ws[0]?.name);
  return new Promise((resolve, reject) => {
    const d = document.createElement('div');
    d.className = 'modal';
    d.innerHTML = `<div class="sheet"><h3>Connect a wallet</h3>${ws.map((w) => `<button data-w="${esc(w.name)}"><img src="${esc(w.icon)}" alt="">${esc(w.name)}</button>`).join('')}</div>`;
    d.addEventListener('click', async (e) => {
      const b = e.target.closest('button');
      if (!b && e.target !== d) return;
      d.remove();
      if (!b || b.dataset.x !== undefined) return reject(new Error('No wallet chosen'));
      try { resolve(await wallet.connect(b.dataset.w)); } catch (err) { reject(err); }
    });
    // no cancel button: a click outside the sheet or Esc closes it
    const esc_ = (e) => { if (e.key === 'Escape' && d.isConnected) { d.remove(); reject(new Error('No wallet chosen')); } };
    document.addEventListener('keydown', esc_);
    new MutationObserver((_, o) => { if (!d.isConnected) { document.removeEventListener('keydown', esc_); o.disconnect(); } }).observe(document.body, { childList: true });
    document.body.append(d);
  });
}
function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), 5000);
}

/* ───────────── pages ───────────── */
let cleanup = [];
async function render() {
  cleanup.forEach((f) => f()); cleanup = [];
  closeWalletMenu();
  const [, page, arg] = location.pathname.split('/');
  config = await api(`/api/config${wallet.state() ? `?wallet=${wallet.state().address}` : ''}`).catch(() => config);
  setEdgeRpc(config?.edge?.rpc);
  const body = page === 'launch' ? launchPage() : page === 'coin' ? '<main class="wrap coin" id="coin"></main>' : page === 'explore' ? explorePage() : page === 'docs' ? docsPage() : page === 'gallery' ? galleryPage() : page === 'id' ? idPage() : page === 'quantum' ? quantumPage(arg) : page === 'deployer' ? deployerPage() : page === 'stats' ? statsPage() : page === 'log' ? logPage() : page === 'my-tokens' ? myTokensPage() : page === 'tx' ? txPage() : homePage();
  app.innerHTML = header() + body + footer();
  bindHeader();
  window.scrollTo(0, 0);
  if (page === 'launch') bindLaunch();
  else if (page === 'coin') loadCoin(arg);
  else if (page === 'explore') loadExplore();
  else if (page === 'gallery') loadGallery();
  else if (page === 'id') loadId();
  else if (page === 'quantum') loadQuantum(arg);
  else if (page === 'deployer') loadDeployerPage(arg);
  else if (page === 'log') loadLog();
  else if (page === 'stats') loadStats();
  else if (page === 'my-tokens') loadMyTokens();
  else if (page === 'tx') loadTx(arg);
  else if (page !== 'docs' && page !== 'my-tokens' && page !== 'tx') loadHome(); // the docs page is static: the home loader would write into elements it lacks
}

const footer = () => `<footer class="light foot">
  <div class="wrap cols">
    <div class="about"><b>${esc(BRAND.name)}</b><p>Tokens launched on pump.fun and painted into their own blocks on Edgenet, Solana's post-quantum test cluster by an ML-DSA-44 key.</p></div>
    <div><h4>Product</h4><a href="/explore">Explore</a><a href="/gallery">Gallery</a><a href="/id">Quantum ID</a><a href="/quantum">Quantum check</a><a href="/launch">Launch a token</a><a href="/docs">Docs</a></div>
    <div><h4>Protocol</h4><a href="/" data-go="how">How it works</a><a href="/" data-go="inside">Inside a block</a><a href="/log">Transparency log</a><a href="/stats">Live stats</a></div>
    <div><h4>Elsewhere</h4>${BRAND.x ? `<a href="${esc(BRAND.x)}" target="_blank" rel="noopener">X</a>` : ''}${BRAND.github ? `<a href="${esc(BRAND.github)}" target="_blank" rel="noopener">GitHub</a>` : ''}<a href="https://pump.fun" target="_blank" rel="noopener">pump.fun</a><a href="${esc(config?.edge?.painterUrl || 'https://explorer.solana.com/?cluster=edgenet')}" target="_blank" rel="noopener">Edgenet explorer</a></div>
  </div>
  <div class="wrap legal"><span>© 2026 ${esc(BRAND.name)}.</span></div>
</footer>`;

function homePage() {
  const s = config?.stats || {};
  return `<main class="home">
    <section class="hero">
      <div class="pixels" aria-hidden="true"></div>
      <div class="stage-wrap">
        <div class="stage"><div id="heroGrid"></div></div>
        <div class="stage-cap"><span id="heroCap">block demo · <b>${esc(BRAND.name)}</b></span><span class="live" id="heroState">painting</span></div>
      </div>
      <h1>Every token gets its own<br><em>post-quantum Solana block.</em></h1>
      <p class="lede">Launch a token and permanently inscribe your token's artwork into Solana Edgenet post-quantum blocks.</p>
      <div class="cta"><a class="btn" href="/launch">Launch a token</a><button class="btn ghost" data-go="coins">View the blocks</button></div>
      <div class="hero-ca" id="heroCa">${heroCa()}</div>
      <div class="drop" aria-hidden="true"></div>
    </section>

    <section class="wrap board" id="coins">
      <h2 class="center">Recent launches.</h2>
      <div class="cards recent" id="cards"><p class="muted">Loading…</p></div>
      <div class="cta"><a class="btn ghost" href="/explore">Explore all</a></div>
    </section>

    <section class="wrap how" id="how">
      <h2 class="center">How it works.</h2>
      <div class="steps">
        ${step('pump.fun', 'Launch the token.', `Name, ticker, logo, a line about it. One signature from your own wallet creates it on pump.fun, paired with ${pairWords()}, tradable everywhere. ${esc(BRAND.name)} never sees your keys.`, 'launch')}
        ${step('the line', 'It joins the line.', 'Tokens are painted one at a time, oldest launch first. Every token page shows its place in line and goes live the moment its block lands.', 'line')}
        ${step('the block', 'Painted in one shot.', `Your logo becomes ${config?.grid?.cols ?? 36} by ${config?.grid?.rows ?? 25} coloured squares in a single memo transaction of about 7.5 KB, signed with ML-DSA-44. That size only fits on Edgenet, whose 8 KB transactions are double mainnet's. The block holds your token and nothing else.`, 'block')}
        ${config?.holderRewards ? step('holders', 'You pick who earns.', `Every launch picks who gets the creator fee: the token's holders, paid in ${rewardWords()} by pump.fun itself, or the launcher's own wallet.`, 'holders') : ''}
      </div>
    </section>

    <section class="light inside" id="inside">
      <div class="wrap">
        <h2 class="center">Inside a block.<br><span class="soft">One transaction, one token.</span></h2>
        <div class="console">
          <div class="tx" id="txlog"></div>
          <div class="draw"><div id="insideGrid"></div><div class="draw-cap"><span>explorer.solana.com · edgenet</span><span id="rowc">row 0 / ${config?.grid?.rows ?? 25}</span></div></div>
        </div>
        <div class="bigstats">
          <div><b>1</b><span>block of its own for every token</span></div>
          <div><b>${(config?.grid?.cols ?? 36) * (config?.grid?.rows ?? 25)}</b><span>squares paint one logo</span></div>
          <div><b>100%</b><span>of the creator fee to holders or the launcher</span></div>
          <div><b>0</b><span>Ed25519 signatures in a painted block</span></div>
        </div>
        <div class="counts">
          <div><b>${num(s.launched ?? 0)}</b><span>tokens launched</span></div>
          <div><b>${num(s.painted ?? 0)}</b><span>blocks painted</span></div>
          <div><b>${num(s.inLine ?? 0)}</b><span>in line</span></div>
          <div><b id="edgeSlot">–</b><span>Edgenet slot</span></div>
        </div>
      </div>
    </section>

    <section class="final">
      <h2>Launch it.<br><em>Paint it.</em></h2>
      <p class="sub center">One signature from your own wallet. ${esc(BRAND.name)} never sees your keys.</p>
      <div class="cta"><a class="btn" href="/launch">Launch a token</a><button class="btn ghost" data-go="inside">Inside a block</button></div>
    </section>
  </main>`;
}
const STEP_ART = {
  launch: () => { const r = []; for (let y = 0; y < 12; y++) r.push([...Array(12)].map((_, x) => (x === 6 && y === 6 ? '🟩' : '⬛')).join('')); return r; },
  line: () => { const P = ['🟪', '🟦', '🟩', '⬛', '⬛']; const r = []; for (let y = 0; y < 12; y++) r.push([...Array(12)].map((_, x) => P[(x * 7 + y * 13) % 5]).join('')); return r; },
  block: () => DEMO.filter((_, i) => i % 2 === 0).map((row) => cells(row).filter((_, i) => i % 3 === 0).join('')),
  holders: () => { const r = []; for (let y = 0; y < 12; y++) r.push([...Array(12)].map((_, x) => (y > 8 ? '🟩' : Math.hypot(x - 5.5, y - 4.5) < 3.4 ? '🟪' : '⬛')).join('')); return r; },
};
const step = (label, title, text, art) => `<article class="step"><div><span class="label">${label}</span><h3>${title}</h3><p>${text}</p></div><div class="art">${gridHtml(STEP_ART[art](), { cls: 'mini' })}</div></article>`;

// the home page shows only the newest launches; sorting and search live on /explore
const RECENT = 8;
async function loadHome() {
  let list = [];
  const draw = async () => {
    list = await api('/api/coins?sort=new').catch(() => list);
    const el = $('#cards');
    if (el) el.innerHTML = list.length ? list.slice(0, RECENT).map((c) => card(c)).join('') : '<p class="muted empty">No tokens yet. The first one launched here gets the first block.</p>';
  };
  await draw();
  // the board follows the painter: every 8 s, and a coin painted since the last look is revealed row by row
  let seen = new Set(list.filter((c) => c.paint.status === 'painted').map((c) => c.mint));
  const live = setInterval(async () => {
    if (!$('#cards')) return;
    await draw();
    for (const c of list) if (c.paint.status === 'painted' && !seen.has(c.mint)) $(`.card[data-mint="${c.mint}"]`)?.classList.add('fresh');
    seen = new Set(list.filter((c) => c.paint.status === 'painted').map((c) => c.mint));
  }, 8000);
  cleanup.push(() => clearInterval(live));

  const latest = list.find((c) => c.paint.status === 'painted' && c.grid);
  if (latest) $('#heroCap').innerHTML = `<a href="/coin/${latest.mint}">$${esc(latest.symbol)}</a> · block <b>${num(latest.paint.slot)}</b>`;
  const heroRows = latest?.grid || DEMO;
  cleanup.push(animateGrid($('#heroGrid'), heroRows, { loop: true, onRow: (y) => { const s = $('#heroState'); if (s) s.textContent = y < heroRows.length ? 'painting' : 'painted'; } }));

  // inside a block: the memo streams in on the left while the explorer draws on the right, once scrolled into view
  const insideRows = latest?.grid || DEMO;
  const head = latest ? `${BRAND.name.toUpperCase()} #${latest.paint.seq} $${latest.symbol} ${short(latest.mint)}` : `${BRAND.name.toUpperCase()} #1 $DEMO`;
  let started = false;
  const io = new IntersectionObserver(([en]) => {
    if (!en.isIntersecting || started) return;
    started = true;
    const log = $('#txlog');
    const meta = [
      ['version', 'v2 (0x82)'], ['signer', `ML-DSA-44 · ${short(config?.edge?.painter)}`], ['program', 'Memo1Uhk…QDxFMNo'],
      ['size', latest?.paint?.bytes ? `${num(latest.paint.bytes)} bytes` : '≈7,500 bytes'], ['memo', head],
    ];
    log.innerHTML = meta.map(([k, v]) => `<div class="kv"><span>${k}</span><b>${esc(v)}</b></div>`).join('') + '<div class="memo" id="memo"></div>';
    cleanup.push(animateGrid($('#insideGrid'), insideRows, { msPerRow: 140, loop: true, onRow: (y) => {
      const m = $('#memo'), rc = $('#rowc');
      if (!m) return;
      if (y === 0) m.innerHTML = '';
      if (y > 0 && y <= insideRows.length) { m.insertAdjacentHTML('beforeend', `<div class="mrow"><span>${String(y - 1).padStart(2, '0')}</span>${insideRows[y - 1]}</div>`); m.scrollTop = m.scrollHeight; }
      if (rc) rc.textContent = `row ${Math.min(y, insideRows.length)} / ${insideRows.length}`;
    } }));
  }, { threshold: 0.25 });
  io.observe($('#inside'));
  cleanup.push(() => io.disconnect());

  const slot = async () => { try { const e = await api('/api/edge'); const el = $('#edgeSlot'); if (el) el.textContent = num(e.slot); } catch {} };
  slot();
  const t = setInterval(slot, 5000);
  cleanup.push(() => clearInterval(t));
}
function paintLabel(p) {
  if (p.status === 'painted') return `Block ${num(p.slot)}`;
  if (p.status === 'sent') return 'Painting · 1/1';
  if (p.status === 'queued') return p.place === 1 ? 'Next in line' : `In line · #${p.place}`;
  if (p.status === 'failed') return 'Paint failed';
  return '';
}
const PQ_ICON = '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M8 1.5 13.5 4v4c0 3.2-2.3 5.7-5.5 6.5C4.8 13.7 2.5 11.2 2.5 8V4L8 1.5Z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m5.5 8 1.8 1.8L10.8 6" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
const BLOCK_ICON = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><rect x="2" y="2" width="12" height="12" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="5" y="5" width="6" height="6" fill="currentColor"/></svg>';
function card(c, { progress = false } = {}) {
  const pct = progress && c.cap?.progress != null ? Math.round(c.cap.progress * 1000) / 10 : null; // curve board only
  const painted = c.paint.status === 'painted' && c.grid;
  // painted: the block itself, the logo as a chip; hovering repaints it. Waiting: the logo, dimmed, behind a pending grid.
  const art = painted
    ? `${gridHtml(c.grid, { cls: 'thumb' })}<img class="chip" src="${esc(c.image)}" alt="">`
    : `<img class="logo" src="${esc(c.image)}" alt=""><span class="wait-tag">${c.paint.status === 'sent' ? 'painting…' : 'waiting for its block'}</span>`;
  return `<a class="card ${c.paint.status}${c.official ? ' official' : ''}" data-mint="${c.mint}" href="/coin/${c.mint}">
    <div class="art">${art}</div>
    <div class="meta"><div><b>${esc(c.name)}</b><span class="sym">$${esc(c.symbol)}</span></div><div class="cap"><b>${usd(c.cap?.capUsd)}</b><span>mcap</span></div></div>
    ${pct != null ? `<div class="prog" title="Bonding curve progress"><span><i style="width:${pct}%"></i></span><small>${pct}%</small></div>` : ''}
    <div class="foot-row"><span class="pill ${c.paint.status}">${c.paint.status === 'painted' ? BLOCK_ICON + ' ' : ''}${paintLabel(c.paint)}</span><small>${c.pqSigned ? `<span class="qbadge" title="Launched by a Quantum ID: signed with a post-quantum key">${PQ_ICON} signed</span> ` : ''}${c.official ? '<em class="off">first token</em>' : ago(c.liveAt)}</small></div>
  </a>`;
}

// The token's CA under the hero buttons: a placeholder until $EDGE is live, then the address, click to copy.
function heroCa() {
  const m = config?.official?.mint;
  return m
    ? `<button class="ca-box live" data-copy="${esc(m)}" title="Copy"><b>CA</b><span class="mono">${esc(m)}</span>${COPY_ICON}</button>`
    : `<div class="ca-box"><b>CA</b><span class="mono soon">Revealed at launch</span></div>`;
}
const COPY_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" fill="none" stroke="currentColor" stroke-width="2"/></svg>';

/* ───────────── docs ───────────── */
// Questions that open and close, like the reference (useshrincs.fun/docs), answered from what this site really does.
function docsPage() {
  const G = config?.grid || { cols: 36, rows: 25 };
  const cost = config?.deployCostSol ?? 0.025;
  const maxDev = config?.devBuy?.maxSol ?? 50;
  const off = config?.official;
  const QA = [
    ['What is Edgenet?', `<p>A launchpad for pump.fun tokens where every token is also inscribed into its own block on Solana Edgenet. You launch on Solana as usual, from your own wallet. Edgenet then paints the token's artwork into an Edgenet block, and the token page links to that block in the explorer.</p>`],
    ['What is Solana Edgenet?', `<p>Solana's test cluster for post-quantum signatures. It accepts transactions signed with ML-DSA-44 and allows transactions of up to 8 KB, double the 1,232 bytes of Solana mainnet. Your token itself lives on Solana mainnet; Edgenet holds its artwork.</p><p>Edgenet is a test cluster and may be reset. Every token page keeps its own copy of the painted grid, so the artwork stays visible either way.</p>`],
    ['How is artwork inscribed into a block?', `<p>The token's logo is cropped square and turned into a grid of ${G.cols} by ${G.rows} coloured squares. The grid goes into one memo transaction of about 7.5 KB, headed with the token's number, ticker and address:</p><pre class="mono">EDGE #1 $TICKER &lt;token address&gt;\n🟪🟪🟦🟦🟩🟩…</pre><p>The explorer prints the memo line by line, which draws the picture. Each painting is sent on its own, so the block holds that token and nothing else.</p>`],
    ['Why is it post-quantum?', `<p>Every painting is signed with ML-DSA-44, the lattice signature standardised by NIST as FIPS 204, instead of the Ed25519 signatures Solana uses today. The painter's Edgenet address is derived from its ML-DSA-44 public key, so a painted block carries no Ed25519 signature at all.</p>`],
    ['When does my token get its block?', `<p>Tokens are painted one at a time, oldest launch first, starting the moment your token is live. When nobody is waiting, that is within seconds. The token page shows its place in line and updates by itself when its block lands.</p>`],
    ['Can I check a block myself?', `<p>Yes. Every token page links the Edgenet transaction, its block and the painter's address in the Solana explorer, plus the token, the launch transaction and the rewards account on Solscan. Open the transaction on Edgenet and you see the same picture.</p>`],
    ['How do the fees work?', `<p>A launch costs about ${cost} SOL in Solana and pump.fun costs, plus any dev buy. Edgenet charges no fee.</p><p>Every launch picks who gets the creator fee. With holder rewards, pump.fun pays all of it to the token's holders in ${rewardWords()}. Otherwise it goes to the launcher's wallet, claimed on pump.fun. None of it goes to Edgenet.</p><p>One exception: $${esc(off?.symbol || 'EDGE')}, the site's own token, launched by the team before launching opened. Its creator fee goes to the team wallet that launched it.</p>`],
    ['What is a dev buy?', `<p>An optional first buy of up to ${maxDev} SOL, made in the same transaction that creates the token, so it lands before anyone else can trade. The form shows about how many tokens it gets you before you sign.</p>`],
    ['Why does every address end in edge?', `<p>Every token launched here gets an address ending in <span class="mono">edge</span>, so you can tell an Edgenet launch at a glance. The addresses are generated ahead of time, and each one is handed out once, only to the wallet launching with it.</p>`],
    ['Do I need an Edgenet wallet?', `<p>No. You launch and trade with your usual Solana wallet. The painting on Edgenet is sent and paid for by the site's own painter key.</p>`],
    ['Where do I buy and sell?', `<p>On pump.fun, and anywhere pump.fun tokens trade. A token trades on its pump.fun bonding curve first; once the curve completes it graduates to PumpSwap. The Explore page lists both.</p>`],
    ['Who holds my keys?', `<p>You do. The launch is one transaction you sign in your own wallet; Edgenet never sees your keys. The site adds one signature of its own, from the token's address key, which only creates the token and has no power over it afterwards.</p>`],
  ];
  return `<main class="wrap docs">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Docs.</h1>
    <p class="sub center">How a pump.fun token ends up as artwork inside a post-quantum Solana block.</p>
    <div class="faq">${QA.map(([q, a], i) => `<details${i === 0 ? ' open' : ''}><summary><span>${q}</span><i aria-hidden="true"></i></summary><div class="ans">${a}</div></details>`).join('')}</div>
    <div class="cta"><a class="btn" href="/launch">Launch a token</a><a class="btn ghost" href="/explore">Explore</a></div>
  </main>`;
}

/* ───────────── explore ───────────── */
// Two boards like our other launchpads: coins still on their pump.fun curve, and coins that graduated to PumpSwap.
const BOARDS = [
  { key: 'graduated', title: 'Graduated', sorts: [['cap', 'Market cap'], ['new', 'Newest']], empty: 'No graduated tokens yet.' },
  { key: 'curve', title: 'On the curve', sorts: [['new', 'Newest'], ['cap', 'Market cap'], ['progress', 'Closest to graduating']], empty: 'No tokens on the curve yet.' },
];
const XPER = 12;
function explorePage() {
  return `<main class="wrap explore">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Explore.</h1>
    <label class="search xsearch"><svg viewBox="0 0 24 24" width="15" height="15"><path fill="none" stroke="currentColor" stroke-width="2" d="m21 21-4.3-4.3M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15Z"/></svg><input id="xq" placeholder="Search name, ticker or mint" autocomplete="off"></label>
    ${BOARDS.map((b) => `<section class="xboard" data-board="${b.key}">
      <div class="board-bar">
        <h2>${b.title}<span class="count" id="n-${b.key}"></span></h2>
        <div class="tabs">${b.sorts.map(([k, l], i) => `<button data-xsort="${k}" class="${i === 0 ? 'on' : ''}">${l}</button>`).join('')}</div>
      </div>
      <div class="cards" id="x-${b.key}"><p class="muted empty">Loading…</p></div>
      <div class="more" id="m-${b.key}" hidden><button class="btn ghost">Show more</button></div>
    </section>`).join('')}
  </main>`;
}
function loadExplore() {
  let q = '';
  const st = Object.fromEntries(BOARDS.map((b) => [b.key, { sort: b.sorts[0][0], count: XPER, seq: 0 }]));
  const draw = async (b) => {
    const s = st[b.key], my = ++s.seq;
    const r = await api(`/api/explore?board=${b.key}&sort=${s.sort}&limit=${s.count}&q=${encodeURIComponent(q)}`).catch(() => null);
    const el = $(`#x-${b.key}`);
    if (!el || my !== s.seq || !r) return; // left the page, or a newer request is on its way
    $(`#n-${b.key}`).textContent = r.total ? num(r.total) : '';
    el.innerHTML = r.coins.length ? r.coins.map((c) => card(c, { progress: b.key === 'curve' })).join('') : `<p class="muted empty">${q.trim() ? 'Nothing matches.' : b.empty}</p>`;
    $(`#m-${b.key}`).hidden = r.total <= r.coins.length;
  };
  const drawAll = () => BOARDS.forEach(draw);
  for (const b of BOARDS) {
    const sec = $(`.xboard[data-board="${b.key}"]`);
    sec.querySelectorAll('[data-xsort]').forEach((btn) => btn.addEventListener('click', () => {
      st[b.key].sort = btn.dataset.xsort; st[b.key].count = XPER;
      sec.querySelectorAll('[data-xsort]').forEach((x) => x.classList.toggle('on', x === btn));
      draw(b);
    }));
    $(`#m-${b.key} button`).addEventListener('click', () => { st[b.key].count += XPER; draw(b); });
  }
  let t = null;
  $('#xq').addEventListener('input', (e) => {
    q = e.target.value; clearTimeout(t);
    t = setTimeout(() => { for (const b of BOARDS) st[b.key].count = XPER; drawAll(); }, 250);
  });
  drawAll();
  const live = setInterval(() => { if ($('.explore')) drawAll(); }, 15_000);
  cleanup.push(() => { clearInterval(live); clearTimeout(t); });
}

/* ───────────── launch ───────────── */
/* Pair: SOL, $EDGE (config.pairs.edge, from the moment $EDGE is live), or any token pump.fun pairs with: its own pair list
 * + USDC, searchable, or any pump.fun token by pasting its address. */
const edgePair = () => config?.pairs?.edge || null;
const pairWords = () => (edgePair() ? `SOL, $${esc(edgePair().symbol)} or any token pump.fun pairs with` : 'SOL or any token pump.fun pairs with');
const rewardWords = () => 'the token it is paired with';
const pairNow = () => document.querySelector('#pairs button.on')?.dataset.pair || 'sol';
const rewardsNow = () => document.querySelector('#rewards button.on')?.dataset.rewards || 'holders';
function rewardsField() {
  if (!config?.holderRewards) return ''; // the official coin, before it is live, keeps its creator fee
  return `<div class="field"><span>Creator rewards</span>
    <div class="tabs pairs" id="rewards" role="radiogroup">
      <button type="button" class="on" data-rewards="holders" role="radio" aria-checked="true">Holders</button>
      <button type="button" data-rewards="deployer" role="radio" aria-checked="false">Deployer</button>
      <button type="button" data-rewards="split" role="radio" aria-checked="false">Split</button>
    </div>
    <div class="splitbox" id="splitbox" hidden>
      <div class="srows" id="srows"></div>
      <div class="sfoot"><button type="button" class="btn ghost" id="sadd">Add recipient</button><small id="ssum"></small></div>
      <small class="muted">Up to ${SPL.MAX_RECIPIENTS} wallets, GitHub accounts or charities. Locked for good at launch.</small>
    </div></div>`;
}

/* ── creator fee split: the recipient editor ── */
const splitExpected = (mint, checked, pair) => ({ holders: SPL.shareholders(mint, checked, { pair }), charities: checked.filter((r) => r.kind === 'charity').map((r) => SPL.donationFeeAddress(mint, r.id)), pair });
const KIND_HINT = { wallet: 'Wallet address', github: 'GitHub username', charity: 'Search charities' };
function splitRow(kind = 'wallet', value = '', pct = '') {
  const sol = pairNow() === 'sol';
  return `<div class="srow" data-kind="${kind}">
    <select class="skind" aria-label="Recipient type">
      <option value="wallet"${kind === 'wallet' ? ' selected' : ''}>Wallet</option>
      <option value="github"${kind === 'github' ? ' selected' : ''}${sol ? '' : ' disabled'}>GitHub</option>
      <option value="charity"${kind === 'charity' ? ' selected' : ''}${sol ? '' : ' disabled'}>Charity</option>
    </select>
    <div class="sval"><input class="sid" value="${esc(value)}" placeholder="${KIND_HINT[kind]}" autocomplete="off" spellcheck="false" aria-label="Recipient"><small class="sinfo"></small><div class="spick" hidden></div></div>
    <label class="spct"><input class="sp" inputmode="decimal" value="${esc(pct)}" placeholder="0" aria-label="Share in percent"><span>%</span></label>
    <button type="button" class="sdel" aria-label="Remove">×</button>
  </div>`;
}
const ghCache = new Map();
// GitHub's own answer, read here in the browser: the account id the split must pay
async function githubId(login) {
  const k = login.toLowerCase();
  if (!ghCache.has(k)) ghCache.set(k, fetch(`https://api.github.com/users/${encodeURIComponent(login)}`).then(async (r) => (r.ok ? r.json() : r.status === 404 ? null : Promise.reject(new Error('GitHub did not answer. Try again in a minute.')))).then((u) => (u?.id ? { id: String(u.id), login: u.login } : null)).catch((e) => { ghCache.delete(k); throw e; }));
  return ghCache.get(k);
}
function splitSum() {
  const rows = [...document.querySelectorAll('#srows .srow')];
  const total = rows.reduce((a, r) => a + (Math.round(Number(r.querySelector('.sp').value.replace(',', '.')) * 100) || 0), 0);
  const el = $('#ssum');
  if (el) { el.textContent = `Total ${total / 100}%`; el.classList.toggle('err', total !== 10_000); }
  const add = $('#sadd'); if (add) add.disabled = rows.length >= SPL.MAX_RECIPIENTS;
  for (const d of document.querySelectorAll('#srows .sdel')) d.disabled = rows.length < 2;
}
function splitPairChanged() {
  const sol = pairNow() === 'sol';
  for (const o of document.querySelectorAll('#srows .skind option[value="github"], #srows .skind option[value="charity"]')) o.disabled = !sol;
  for (const r of document.querySelectorAll('#srows .srow')) {
    const info = r.querySelector('.sinfo');
    if (!sol && r.dataset.kind !== 'wallet') { info.textContent = 'GitHub accounts and charities share the fee of SOL-paired tokens only.'; info.className = 'sinfo err'; }
    else if (info.classList.contains('err') && /SOL-paired/.test(info.textContent)) { info.textContent = ''; info.className = 'sinfo'; }
  }
}
async function checkRow(r) {
  const kind = r.dataset.kind, v = r.querySelector('.sid').value.trim(), info = r.querySelector('.sinfo');
  const say = (t, cls = '') => { info.textContent = t; info.className = `sinfo ${cls}`; };
  delete r.dataset.gid; delete r.dataset.login;
  if (kind === 'wallet') return say(!v || SPL.isAddress(v) ? '' : 'Not a Solana address.', v && !SPL.isAddress(v) ? 'err' : '');
  if (kind === 'github') {
    const login = v.replace(/^@/, '').replace(/^https?:\/\/github\.com\//i, '').replace(/\/.*$/, '');
    if (!login) return say('');
    if (!SPL.GITHUB_LOGIN.test(login)) return say('Not a GitHub username.', 'err');
    say('Checking GitHub…');
    try {
      const u = await githubId(login);
      if (r.querySelector('.sid').value.trim() !== v) return;
      if (!u) return say('No GitHub account with that name.', 'err');
      r.dataset.gid = u.id; r.dataset.login = u.login;
      say(`@${u.login} · claims it on pump.fun`, 'ok');
    } catch (e) { say(e.message, 'err'); }
  }
}
async function drawCharities(r) {
  const v = r.querySelector('.sid').value.trim(), pick = r.querySelector('.spick');
  if (r.dataset.cid && r.dataset.cname === v) { pick.hidden = true; return; }
  delete r.dataset.cid; delete r.dataset.cname;
  r.querySelector('.sinfo').textContent = '';
  if (v.length < 2) { pick.hidden = true; return; }
  const res = await api(`/api/split/charities?q=${encodeURIComponent(v)}`).catch(() => ({ charities: [] }));
  if (r.querySelector('.sid').value.trim() !== v) return;
  pick.innerHTML = res.charities.length ? res.charities.map((c) => `<button type="button" class="pairrow crow" data-cid="${esc(c.id)}" data-cname="${esc(c.name)}"><b></b><span>${esc(c.name)}</span><em class="muted">${esc(c.place || '')}</em></button>`).join('') : '<p class="muted">No charity matches.</p>';
  pick.hidden = false;
}
// what the launcher entered: as sent to the server (GitHub by username) and as the browser checks it (GitHub by id)
function readSplit() {
  const rows = [...document.querySelectorAll('#srows .srow')];
  const sent = [], checked = [];
  for (const r of rows) {
    const kind = r.dataset.kind, v = r.querySelector('.sid').value.trim(), bps = Math.round(Number(r.querySelector('.sp').value.replace(',', '.')) * 100);
    if (!v) throw new Error('Fill in every recipient of the split, or remove it.');
    if (!(bps > 0)) throw new Error('Give every recipient a share.');
    if (kind === 'wallet') { if (!SPL.isAddress(v)) throw new Error(`${short(v) || v} is not a Solana address.`); sent.push({ kind, id: v, bps }); checked.push({ kind, id: v, bps }); }
    if (kind === 'github') { if (!r.dataset.gid) throw new Error(`Check the GitHub username ${v}.`); sent.push({ kind, id: r.dataset.login, bps }); checked.push({ kind, id: r.dataset.gid, bps }); }
    if (kind === 'charity') { if (!r.dataset.cid) throw new Error('Pick each charity from the list.'); sent.push({ kind, id: r.dataset.cid, bps }); checked.push({ kind, id: r.dataset.cid, bps }); }
  }
  SPL.shareholders(SPL.sharingConfigAddress('11111111111111111111111111111111'), checked, { pair: pairNow() === 'sol' ? 'sol' : 'pair' }); // the same rules as the server, before anything is pinned
  return { sent, checked };
}
function bindSplit(f) {
  const box = $('#splitbox');
  if (!box) return;
  const rows = $('#srows');
  const start = () => { if (!rows.children.length) { rows.insertAdjacentHTML('beforeend', splitRow('wallet', wallet.state()?.address || '', '100')); splitSum(); } };
  f.addEventListener('click', (e) => {
    const rb = e.target.closest('#rewards button[data-rewards]');
    if (rb) { box.hidden = rb.dataset.rewards !== 'split'; if (!box.hidden) start(); }
    if (e.target.closest('#pairs button[data-pair], #pairlist .pairrow')) setTimeout(splitPairChanged, 0);
    if (e.target.id === 'sadd') { rows.insertAdjacentHTML('beforeend', splitRow()); splitPairChanged(); splitSum(); rows.lastElementChild.querySelector('.sid').focus(); }
    const del = e.target.closest('.sdel');
    if (del && !del.disabled) { del.closest('.srow').remove(); splitSum(); }
    const c = e.target.closest('.crow');
    if (c) {
      const r = c.closest('.srow');
      r.dataset.cid = c.dataset.cid; r.dataset.cname = c.dataset.cname;
      r.querySelector('.sid').value = c.dataset.cname;
      r.querySelector('.spick').hidden = true;
      const i = r.querySelector('.sinfo'); i.textContent = 'Paid through Donate.gg'; i.className = 'sinfo ok';
    }
  });
  f.addEventListener('change', (e) => {
    if (!e.target.classList.contains('skind')) return;
    const r = e.target.closest('.srow');
    r.dataset.kind = e.target.value;
    const inp = r.querySelector('.sid'); inp.value = ''; inp.placeholder = KIND_HINT[e.target.value];
    for (const k of ['gid', 'login', 'cid', 'cname']) delete r.dataset[k];
    r.querySelector('.sinfo').textContent = ''; r.querySelector('.spick').hidden = true;
    inp.focus();
  });
  const timers = new WeakMap();
  f.addEventListener('input', (e) => {
    const r = e.target.closest('.srow');
    if (!r) return;
    if (e.target.classList.contains('sp')) return splitSum();
    if (!e.target.classList.contains('sid')) return;
    clearTimeout(timers.get(r));
    timers.set(r, setTimeout(() => (r.dataset.kind === 'charity' ? drawCharities(r) : checkRow(r)), r.dataset.kind === 'wallet' ? 0 : 350));
  });
}
const isAddr = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
function pairField() {
  const p = edgePair();
  return `<div class="field"><span>Pair</span>
    <div class="tabs pairs${p ? '' : ' two'}" id="pairs" role="radiogroup">
      <button type="button" class="on" data-pair="sol" role="radio" aria-checked="true">SOL</button>
      ${p ? `<button type="button" data-pair="edge" role="radio" aria-checked="false" ${p.ready ? '' : 'disabled'}>$${esc(p.symbol)}</button>` : ''}
      <button type="button" data-pair="other" id="pairother" role="radio" aria-checked="false">Other</button>
    </div>
    <div class="pairpick" id="pairpick" hidden>
      <input id="pairq-in" placeholder="Search by name or ticker, or paste a token address" autocomplete="off" spellcheck="false">
      <div class="pairlist" id="pairlist"><p class="muted">Loading pump.fun's pairs…</p></div>
    </div>
    <small id="pairq">${p && !p.ready ? esc(p.note || '') : ''}</small></div>`;
}
let pairListCache = null;
const pairIcon = (p) => (p.icon ? `<img src="${esc(p.icon)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : '<i></i>');
const liqText = (n) => (n == null ? '' : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}K` : `$${n}`);
const pairRow = (p) => `<button type="button" class="pairrow" data-mint="${esc(p.mint)}" data-symbol="${esc(p.symbol || '')}">${pairIcon(p)}<b>$${esc(p.symbol || p.mint.slice(0, 4))}</b><span class="muted">${esc(p.name || '')}</span><em class="muted">${p.kind === 'usdc' ? 'stablecoin' : p.kind === 'pump' ? 'pump.fun token' : liqText(p.liquidity)}</em></button>`;
async function drawPairList() {
  const box = $('#pairlist'), qv = ($('#pairq-in')?.value || '').trim();
  if (!box) return;
  if (isAddr(qv)) {
    box.innerHTML = '<p class="muted">Checking the token…</p>';
    const r = await api(`/api/pairs/${qv}`).catch((e) => ({ ok: false, why: e.message }));
    if (($('#pairq-in')?.value || '').trim() !== qv) return;
    if (r.ok && r.pair.kind === 'edge') { box.innerHTML = ''; $('#pairs button[data-pair="edge"]')?.click(); return; }
    box.innerHTML = r.ok ? pairRow(r.pair) : `<p class="err">${esc(r.why || 'pump.fun cannot pair with that token.')}</p>`;
    return;
  }
  if (!pairListCache) pairListCache = (await api('/api/pairs').catch(() => ({ pairs: [] }))).pairs || [];
  const n = qv.toLowerCase();
  const shown = n ? pairListCache.filter((p) => (p.symbol || '').toLowerCase().includes(n) || (p.name || '').toLowerCase().includes(n)) : pairListCache;
  box.innerHTML = shown.length ? shown.slice(0, 300).map(pairRow).join('') : `<p class="muted">No pair matches "${esc(qv)}". Paste its address to check it.</p>`;
}
function launchPage() {
  const L = config?.limits || { name: 32, symbol: 10, description: 1000 };
  const closed = config && !config.launchOpen;
  return `<main class="wrap launch">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Launch a token.</h1>
    <form id="lf" class="lform">
      <div class="fields panel">
        <label>Ticker<input name="symbol" maxlength="${L.symbol}" required placeholder="QI" autocapitalize="characters"><small id="tick"></small></label>
        <label>Name<input name="name" maxlength="${L.name}" required placeholder="Quantum Inu"></label>
        <label>Description<textarea name="description" maxlength="${L.description}" rows="3" placeholder="A line about it"></textarea></label>
        <div class="field msgfield"><span>Message on Edgenet <span class="muted">(optional)</span></span>
          <textarea name="message" maxlength="${MESSAGE_MAX_CHARS}" rows="3" placeholder="Written into your token's own block right after its painting"></textarea>
          <small id="msgq"></small>
          <label class="check" id="msgsign" hidden><input type="checkbox" name="signMessage"><span><b>Sign it with my wallet</b><small>Proves the message came from you. Your wallet signs it once, nothing is spent.</small></span></label>
        </div>
        ${pairField()}
        ${rewardsField()}
        <label class="check" id="pqsign" hidden><input type="checkbox" name="pqSign" checked><span><b>Sign with my Quantum ID</b><small>Your post-quantum key signs this launch on Edgenet, and the token shows it was launched by your Quantum ID.</small></span></label>
        <label><span>Dev buy <span class="muted">(optional, SOL)</span></span><input name="devBuySol" type="number" min="0" max="${config?.devBuy?.maxSol ?? 50}" step="0.01" inputmode="decimal" placeholder="0" ${config?.devBuy && !config.devBuy.ready ? 'disabled' : ''}><small id="dbq">${config?.devBuy && !config.devBuy.ready ? 'Dev buys switch on shortly.' : ''}</small></label>
        <label class="drop-zone"><input type="file" name="image" accept="image/png,image/jpeg,image/webp,image/gif" required><span id="dz">Drop a logo or <u>browse</u><small>PNG, JPG, WebP or GIF, up to 5 MB</small></span></label>
        <div class="animate" id="anim" hidden><span>Animate <span class="muted">(optional)</span></span>
          <div class="fx" id="fx" role="radiogroup">
            <button type="button" class="on" data-fx="" role="radio" aria-checked="true"><i class="fxi"><img alt=""></i>None</button>
            ${Object.entries(EFFECTS).map(([k, v]) => `<button type="button" data-fx="${k}" role="radio" aria-checked="false"><i class="fxi fx-${k}"><img alt=""></i>${v.label}</button>`).join('')}
          </div><small id="fxq"></small></div>
        <details><summary>Links (optional)</summary>
          <label>X<input name="twitter" placeholder="https://x.com/…"></label>
          <label>Website<input name="website" placeholder="https://edgenet.fun if left empty"></label>
        </details>
        <button class="btn wide" id="go" ${closed ? 'disabled' : ''}>${wallet.state() ? 'Launch' : 'Connect wallet to launch'}</button>
        <p class="status" id="st"></p>
      </div>
      <div class="preview"><div class="stage"><div id="pv"><div class="pv-empty">${gridHtml(DEMO.map((r) => cells(r).map(() => '⬛').join('')))}<span>Your block shows here</span></div></div></div><div class="stage-cap"><span>preview · what Edgenet will draw</span><span>${config?.grid?.cols ?? 36} × ${config?.grid?.rows ?? 25}</span></div></div>
    </form>
  </main>`;
}
const readFile = (f) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); });
function bindLaunch() {
  const f = $('#lf');
  let imageData = null, stopPv = null;
  // the Edgenet preview: the block draws in row by row, then an animated logo plays the frames Edgenet would record
  let pvToken = 0;
  const preview = async () => {
    const mine = ++pvToken;
    try {
      const { rows, frames, delayMs } = await api('/api/paint/preview', { imageData });
      if (mine !== pvToken) return;
      stopPv?.();
      const stops = [animateGrid($('#pv'), rows, { msPerRow: 35 })];
      if (frames?.length > 1) {
        const t = setTimeout(() => { if (mine === pvToken) stops.push(playFrames($('#pv'), { frames, delayMs })); }, rows.length * 35 + 400);
        stops.push(() => clearTimeout(t));
      }
      stopPv = () => stops.forEach((x) => x());
      cleanup.push(stopPv);
    } catch (e) { if (mine === pvToken) toast(e.message); }
  };
  // a still logo can become a looping GIF in one click (web/src/animate.js); the original stays one click away
  let still = null, stillName = '', fxBusy = 0;
  const showLogo = (src, name) => { $('#dz').innerHTML = `<img src="${src}" alt="">${esc(name)}<small>click to change</small>`; };
  f.image.addEventListener('change', async () => {
    const file = f.image.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast('The image is over 5 MB'); return; }
    imageData = await readFile(file);
    showLogo(imageData, file.name);
    const isGif = file.type === 'image/gif';
    still = isGif ? null : imageData; stillName = file.name;
    $('#anim').hidden = isGif;
    if (!isGif) {
      $('#fx').querySelectorAll('img').forEach((i) => { i.src = imageData; });
      $('#fx').querySelectorAll('button').forEach((x) => { x.classList.toggle('on', !x.dataset.fx); x.setAttribute('aria-checked', String(!x.dataset.fx)); x.disabled = false; });
      $('#fxq').textContent = '';
    }
    preview();
  });
  $('#fx').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-fx]');
    if (!b || !still || b.classList.contains('on')) return;
    const mine = ++fxBusy;
    $('#fx').querySelectorAll('button').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', String(x === b)); });
    const fx = b.dataset.fx;
    if (!fx) { imageData = still; showLogo(still, stillName); $('#fxq').textContent = ''; preview(); return; }
    $('#fxq').textContent = 'Making your GIF…';
    $('#go').disabled = true;
    try {
      const out = await animateImage(still, fx);
      if (mine !== fxBusy) return;
      if (out.bytes > 5 * 1024 * 1024) throw new Error('That GIF came out over 5 MB. Try another effect.');
      imageData = out.dataUrl;
      showLogo(imageData, `${stillName.replace(/\.[^.]+$/, '')}-${fx}.gif`);
      $('#fxq').textContent = `${EFFECTS[fx].label} GIF ready, ${Math.max(1, Math.round(out.bytes / 1024))} KB. Edgenet paints up to 8 of its frames.`;
      preview();
    } catch (err) {
      if (mine !== fxBusy) return;
      toast(err.message);
      imageData = still; showLogo(still, stillName);
      $('#fx').querySelectorAll('button').forEach((x) => { x.classList.toggle('on', !x.dataset.fx); x.setAttribute('aria-checked', String(!x.dataset.fx)); });
      $('#fxq').textContent = '';
    } finally { if (mine === fxBusy) $('#go').disabled = Boolean(config && !config.launchOpen); }
  });
  let dt;
  const otherPair = () => !['sol', 'edge'].includes(pairNow());
  const devOff = () => (config?.devBuy && !config.devBuy.ready) || (pairNow() === 'edge' && !edgePair()?.devBuy) || otherPair();
  const quoteDev = () => {
    clearTimeout(dt);
    dt = setTimeout(async () => {
      if (devOff()) return;
      const v = Number(f.devBuySol.value || 0);
      if (!(v > 0)) { $('#dbq').textContent = ''; return; }
      const q = await api(`/api/launch/devbuy?sol=${v}&pair=${pairNow()}`).catch(() => null);
      if (q) $('#dbq').textContent = `About ${(Number(q.tokens) / 1e6 / 1e6).toFixed(1)}M tokens, ${q.pct.toFixed(2)}% of the supply.`;
    }, 250);
  };
  f.devBuySol?.addEventListener('input', quoteDev);
  // delegated: the pair switch can appear after the form was drawn (the second $EDGE goes live)
  const choose = (b) => {
    $('#pairs').querySelectorAll('button').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', String(x === b)); });
    const off = devOff();
    f.devBuySol.disabled = off;
    if (off) { f.devBuySol.value = ''; $('#dbq').textContent = otherPair() ? 'Dev buys are offered with SOL or $EDGE pairs.' : 'Dev buys with this pair switch on shortly.'; }
    else { $('#dbq').textContent = ''; quoteDev(); }
  };
  f.addEventListener('click', (e) => {
    const row = e.target.closest('#pairlist .pairrow');
    if (row) {
      const o = $('#pairother');
      o.dataset.pair = row.dataset.mint;
      o.textContent = `$${row.dataset.symbol || row.dataset.mint.slice(0, 4)}`;
      $('#pairpick').hidden = true;
      choose(o);
      return;
    }
    const rb = e.target.closest('#rewards button[data-rewards]');
    if (rb) {
      for (const x of $('#rewards').children) { x.classList.toggle('on', x === rb); x.setAttribute('aria-checked', String(x === rb)); }
      return;
    }
    const b = e.target.closest('#pairs button[data-pair]');
    if (!b || b.disabled) return;
    if (b.id === 'pairother') {
      const pick = $('#pairpick');
      pick.hidden = !pick.hidden;
      if (!pick.hidden) { drawPairList(); $('#pairq-in').focus(); }
      if (b.dataset.pair === 'other') return; // nothing picked yet: the current pair stays
    } else if ($('#pairpick')) $('#pairpick').hidden = true;
    choose(b);
  });
  bindSplit(f);
  const showPq = () => { const w = wallet.state()?.address; $('#pqsign').hidden = !(w && qid.local(w)); };
  showPq(); cleanup.push(wallet.onChange(showPq));
  let pq;
  f.addEventListener('input', (e) => { if (e.target.id === 'pairq-in') { clearTimeout(pq); pq = setTimeout(drawPairList, 200); } });
  f.addEventListener('keydown', (e) => { if (e.target.id === 'pairq-in' && e.key === 'Enter') e.preventDefault(); });
  let tt;
  f.message.addEventListener('input', () => {
    const n = [...f.message.value].length;
    $('#msgsign').hidden = !f.message.value.trim();
    $('#msgq').textContent = n ? `${n} / ${MESSAGE_MAX_CHARS}` : '';
  });
  f.symbol.addEventListener('input', () => {
    clearTimeout(tt);
    tt = setTimeout(async () => { const s = await api(`/api/launch/ticker?symbol=${encodeURIComponent(f.symbol.value)}`).catch(() => null); $('#tick').textContent = s?.locked ? s.text : ''; }, 300);
  });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const st = $('#st'), btn = $('#go'); // not `go`: that is the router
    try {
      if (!wallet.state()) { await pickWallet(); btn.textContent = 'Launch'; return; }
      if (!imageData) throw new Error('Pick a logo first');
      btn.disabled = true;
      st.textContent = 'Preparing: pinning your logo and building the transaction…';
      const fd = Object.fromEntries(new FormData(f));
      if (fd.message?.trim() && fd.signMessage === 'on' && !wallet.canSignMessage()) throw new Error(`${wallet.state().name} cannot sign messages. Untick "Sign it with my wallet", or use Phantom, Solflare or Backpack.`);
      const rewards = document.querySelector('#rewards') ? rewardsNow() : 'holders';
      const sp = rewards === 'split' ? readSplit() : null;
      const prep = await api('/api/launch/prepare', { wallet: wallet.state().address, name: fd.name, symbol: fd.symbol, description: fd.description, twitter: fd.twitter, website: fd.website, devBuySol: fd.devBuySol || 0, pair: pairNow(), rewards, split: sp?.sent, message: fd.message || '', signMessage: fd.signMessage === 'on', imageData });
      // the deployer's signature on their message: the exact statement the server returned, checked again before sending
      let messageSig = null;
      if (prep.messageStatement) {
        st.textContent = 'Sign your message in your wallet…';
        messageSig = bs58.encode(await wallet.signMessage(new TextEncoder().encode(prep.messageStatement)));
      }
      // checked here, in this browser, before the wallet sees it: only what a launch needs, spending only the dev buy
      // a split: the recipients worked out HERE from what was typed (GitHub ids read from GitHub), and every transaction
      // must lock exactly them, once
      const split = sp ? splitExpected(prep.mint, sp.checked, prep.pair || 'sol') : null;
      const payer = wallet.state().address;
      const sums = [checkTx(b64Bytes(prep.transaction), { kind: 'launch', payer, mint: prep.mint, devBuyLamports: BigInt(Math.round(Number(fd.devBuySol || 0) * 1e9)), name: fd.name, symbol: fd.symbol, rewards: document.querySelector('#rewards') ? rewards : null, split })];
      if (split && prep.lockTransaction) sums.push(checkTx(b64Bytes(prep.lockTransaction), { kind: 'lock', payer, mint: prep.mint, split }));
      if (split) checkSplit(sums, { split });
      else if (prep.lockTransaction) throw new Error('This transaction was not signed: it came with a split you did not ask for.');
      st.textContent = prep.lockTransaction ? 'Approve the launch and its split in your wallet…' : 'Approve the launch in your wallet…';
      const [signed, lockSigned] = prep.lockTransaction ? await wallet.signTransactions([prep.transaction, prep.lockTransaction]) : [await wallet.signTransaction(prep.transaction)];
      st.textContent = 'Sending to Solana…';
      const r = await api('/api/launch/submit', { mint: prep.mint, transaction: signed, lockTransaction: lockSigned || null, messageSig });
      if (f.pqSign?.checked && !$('#pqsign').hidden) sessionStorage.setItem(`pqsign:${prep.mint}`, '1'); // the token page signs it once live
      st.textContent = r.status === 'live' ? 'Live. Taking you to your token…' : 'Sent. Waiting for it to confirm…';
      setTimeout(() => go(`/coin/${prep.mint}`), 800);
    } catch (err) {
      st.textContent = err.message;
      btn.disabled = false;
    }
  });
}

/* ───────────── token ───────────── */
const SPLIT_STATUS = { locked: 'Locked', failed: 'Locked with other recipients', unlocked: 'Not locked yet', pending: 'Locking…', prepared: 'Locking…' };
function splitPanel(c) {
  const s = c.split, mine = wallet.state()?.address === c.launcher, unit = s.symbol === 'SOL' ? 'SOL' : `$${esc(s.symbol)}`;
  const who = (r) => (r.kind === 'wallet' ? ext(r.url, short(r.address), 'mono') : ext(r.url, esc(r.label || (r.kind === 'github' ? 'GitHub' : 'Charity'))));
  return `<article class="panel splitpanel" id="splitpanel">
    <h2>Creator fee split</h2>
    <p>${s.status === 'locked' ? 'pump.fun shares the creator fee between these recipients. The split is locked for good.' : s.status === 'failed' ? 'This token was locked with other recipients than it launched with.' : 'pump.fun has not locked this split yet. Until it is, the creator fee goes to the launcher.'}</p>
    <div class="prows">
      ${s.recipients.map((r) => row(who(r), `${r.bps / 100}%`)).join('')}
      ${row('Status', SPLIT_STATUS[s.status] || esc(s.status))}
      ${s.status === 'locked' ? row('Waiting', s.waiting != null && s.decimals != null ? `${units(s.waiting, s.decimals)} ${unit}` : '–') : ''}
      ${row('Fee account', ext(`https://solscan.io/account/${s.config}`, short(s.config), 'mono'))}
    </div>
    <div class="sbtns">${s.status === 'locked' ? `<button class="btn" id="payout"${s.payable ? '' : ' disabled'}>Pay out</button>` : mine && s.status === 'unlocked' ? '<button class="btn" id="relock">Lock the split</button>' : ''}</div>
    <p class="status" id="splitst"></p>
  </article>`;
}
function bindSplitPanel(c) {
  const st = () => $('#splitst');
  const refresh = async () => {
    const n = await api(`/api/coins/${c.mint}`).catch(() => null);
    const old = $('#splitpanel');
    if (n?.split && old) { old.outerHTML = splitPanel(n); bindSplitPanel(n); }
  };
  if (['pending', 'prepared'].includes(c.split.status)) { const t = setTimeout(() => location.pathname === `/coin/${c.mint}` && refresh(), 5000); cleanup.push(() => clearTimeout(t)); }
  $('#payout')?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    try {
      if (!wallet.state()) await pickWallet();
      b.disabled = true; st().textContent = 'Building the payout…';
      const payer = wallet.state().address;
      const prep = await api('/api/split/payout/prepare', { mint: c.mint, wallet: payer });
      // checked here: a payout only moves the token's own fees to its recipients; your wallet pays the fee and nothing else
      checkTx(b64Bytes(prep.transaction), { kind: 'payout', payer, mint: c.mint });
      st().textContent = 'Approve the payout in your wallet…';
      const signed = await wallet.signTransaction(prep.transaction);
      st().textContent = 'Sending to Solana…';
      await api('/api/split/payout/submit', { mint: c.mint, wallet: payer, transaction: signed });
      st().textContent = 'Paid out.';
      setTimeout(refresh, 1200);
    } catch (err) { st().textContent = err.message; b.disabled = false; }
  });
  $('#relock')?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    try {
      b.disabled = true; st().textContent = 'Building the lock…';
      const payer = wallet.state().address;
      const prep = await api('/api/split/lock/prepare', { mint: c.mint, wallet: payer });
      const split = splitExpected(c.mint, prep.recipients, prep.pair);
      checkSplit([checkTx(b64Bytes(prep.transaction), { kind: 'lock', payer, mint: c.mint, split })], { split, configExists: !prep.createsConfig });
      st().textContent = 'Approve the lock in your wallet…';
      const signed = await wallet.signTransaction(prep.transaction);
      st().textContent = 'Sending to Solana…';
      const r = await api('/api/split/lock/submit', { mint: c.mint, wallet: payer, transaction: signed });
      st().textContent = r.status === 'locked' ? 'Locked.' : 'Sent. Waiting for it to confirm…';
      setTimeout(refresh, 1200);
    } catch (err) { st().textContent = err.message; b.disabled = false; }
  });
}
const ext = (url, text, cls = '') => (url ? `<a class="${cls}" href="${esc(url)}" target="_blank" rel="noopener">${text}</a>` : '–');
const row = (k, v) => `<div class="prow"><span>${k}</span><b>${v}</b></div>`;
async function loadCoin(mint) {
  const el = $('#coin');
  let c;
  try { c = await api(`/api/coins/${mint}`); } catch (e) { el.innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
  if (c.status !== 'live') {
    el.innerHTML = `<div><h1>${esc(c.name)} <span class="sym">$${esc(c.symbol)}</span></h1><p class="muted">${c.status === 'failed' ? `This launch did not land${c.error ? `: ${esc(c.error)}` : ''}.` : 'Confirming on Solana…'}</p></div>`;
    if (c.status !== 'failed') { const t = setTimeout(() => location.pathname === `/coin/${mint}` && loadCoin(mint), 4000); cleanup.push(() => clearTimeout(t)); }
    return;
  }
  const p = c.paint, pr = c.proof || {};
  const painted = p.status === 'painted' && p.grid;
  const painter = config?.edge?.painter;
  el.innerHTML = `
    <section class="c-head">
      <div class="c-thumb">${painted ? gridHtml(p.grid, { cls: 'thumb' }) : `<img src="${esc(c.image)}" alt="">`}</div>
      <div class="c-name">
        <span class="pill ${p.status}">${painted ? BLOCK_ICON + ' ' : ''}${paintLabel(p)}</span>${c.official ? ' <span class="pill official">First token</span>' : ''}${c.pqSigned ? ` <a class="pill pqsigned" href="/deployer/${esc(c.pqSigned)}" title="Launched by a Quantum ID: see every launch this post-quantum key signed">${PQ_ICON} Post-quantum signed</a>` : ''}
        <h1>${esc(c.name)} <span class="sym">$${esc(c.symbol)}</span></h1>
        <button class="ca-line" data-copy="${esc(c.mint)}" title="Copy">${esc(c.mint)}</button>
      </div>
      <div class="c-cta">${ext(c.pumpUrl, 'Trade on pump.fun', 'btn')}${ext(pr.mintUrl, 'Solscan', 'btn ghost')}</div>
    </section>
    <section class="c-stats">
      <div><span>Market cap</span><b>${usd(c.cap?.capUsd)}</b></div>
      <div><span>Edgenet block</span><b>${painted ? num(p.slot) : '–'}</b></div>
      <div><span>Block size</span><b>${painted && p.bytes ? `${num(p.bytes)} B` : '–'}</b></div>
      <div><span>Launched</span><b>${ago(c.liveAt)}</b></div>
    </section>
    <section class="c-cols">
      <article class="panel c-block">
        <h2>The block</h2>
        ${painted
          ? `<p>${p.archived ? `Solana Edgenet block ${num(p.slot)}, on an earlier Edgenet cluster that has since been reset. Its signed transaction lives on in this site's archive.` : `Solana Edgenet block ${num(p.slot)}, rendered exactly as it appears in the explorer.`} ${p.alone ? 'Its only transaction is the artwork itself' : 'The artwork is one transaction in it'}, signed using a post-quantum ML-DSA-44 key.</p>
             <div class="cta left">${p.archived ? ext(p.txUrl, 'Open the archived copy', 'btn') : `${ext(p.txUrl, 'Open on the explorer', 'btn')}${ext(p.blockUrl, 'View the block', 'btn ghost')}`}<button class="btn ghost" data-verify="paint" data-tx="${esc(p.tx)}">Verify it yourself</button></div>
             <div class="verify" id="v-paint" hidden></div>`
          : `<p>${p.status === 'sent' ? 'The painting is on its way to Edgenet. This page updates by itself.' : `#${p.seq} in the painting line${p.place ? `, ${p.place === 1 ? 'next up' : `${p.place - 1} ahead of it`}` : ''}. Tokens are painted oldest first; this page updates by itself.`}</p>`}
        <div class="stage">${painted ? '<div id="cg"></div>' : `<div class="waiting"><img src="${esc(c.image)}" alt=""><b>${paintLabel(p)}</b></div>`}</div>
        <div class="stage-cap"><span>block <b>${painted ? num(p.slot) : '…'}</b></span><span>${painted ? short(p.tx) : 'waiting'}</span></div>
        <div class="prows">
          ${painted ? row('Block', ext(p.blockUrl, num(p.slot))) + row('Transaction', ext(p.txUrl, short(p.tx), 'mono')) + row('Edgenet', p.archived ? 'earlier cluster, archived' : 'current cluster') + row('Signed with', 'ML-DSA-44 · post-quantum') + row('Signer', ext(config?.edge?.painterUrl, short(painter), 'mono')) + row('In the block', p.alone ? 'alone' : 'with others') + row('Painted', ago(p.paintedAt)) : row('Place in line', `#${p.seq}`)}
        </div>
      </article>
      <div class="c-side">
        ${c.split ? splitPanel(c) : `<article class="panel">
          <h2>${c.holderRewards ? 'Holder rewards' : 'Creator rewards'}</h2>
          <p>${c.holderRewards
            ? `This token launched with pump.fun's holder rewards.`
            : c.official
              ? `The first token on ${esc(BRAND.name)} launched by the ${esc(BRAND.name)} team itself directs its creator rewards to the team's launch wallet.`
              : `The launcher of this token chose to keep the creator rewards: pump.fun pays the creator fee to the launching wallet.`}</p>
          <div class="prows">
            ${row('Creator fee', c.holderRewards ? 'to holders' : 'to the launcher')}
            ${row(c.holderRewards ? 'Rewards account' : 'Paid to', ext(pr.rewardsUrl, short(pr.rewardsAccount), 'mono'))}
          </div>
        </article>`}
        <article class="panel">
          <h2>Launch</h2>
          <div class="prows">
            ${row('Venue', `pump.fun · ${c.pair ? `$${esc(c.pair.symbol || 'pair')}` : 'SOL'}`)}
            ${row('Contract', ext(pr.mintUrl, short(c.mint), 'mono'))}
            ${row('Launched by', ext(pr.launcherUrl, short(c.launcher), 'mono'))}
            ${c.devBuySol ? row('Dev buy', `${c.devBuySol} SOL`) : ''}
            ${row('Launch tx', ext(pr.launchTxUrl, short(pr.launchTx), 'mono'))}
            ${pr.metadataUrl ? row('Metadata', ext(pr.metadataUrl, /\/ipfs\//.test(pr.metadataUrl) ? 'IPFS' : 'JSON')) : ''}
            ${['twitter', 'telegram', 'website'].filter((k) => c.socials?.[k]).map((k) => row(k === 'twitter' ? 'X' : k[0].toUpperCase() + k.slice(1), ext(c.socials[k], 'open'))).join('')}
          </div>
          ${c.description ? `<p class="desc">${esc(c.description)}</p>` : ''}
        </article>
        <article class="panel" id="deployer"></article>
      </div>
    </section>
    ${painted ? '<section class="pq" id="pq"></section><section class="pq twinsec" id="twinbox"></section><section class="community" id="community"></section>' : ''}`;
  if (c.split) bindSplitPanel(c);
  if (painted) {
    // the painting draws in row by row; an animated logo then plays its recorded frames on a loop
    let stopFrames = null, anim = null, drawn = false;
    const play = () => { if (drawn && anim && !stopFrames) stopFrames = playFrames($('#cg'), anim); };
    cleanup.push(animateGrid($('#cg'), p.grid, { msPerRow: 60, onRow: (y) => { if (y === p.grid.length) { drawn = true; play(); } } }), () => stopFrames?.());
    api(`/api/coins/${mint}/records`).then((rec) => {
      if (rec.animation) {
        const frames = [p.grid, ...rec.animation.frames.filter((f) => f.tx).map((f) => f.grid)];
        if (frames.length > 1) { anim = { frames, delayMs: rec.animation.delayMs }; play(); }
      }
      const box = $('#pq'); if (box) { box.innerHTML = pqHtml(c, rec); bindVerify(el, c, rec); $('#rebuild')?.addEventListener('click', () => rebuildLogo(c, rec.logo)); }
    }).catch(() => {});
    bindVerify(el, c, null);
    loadTwin(c);
    loadCommunity(c);
  }
  loadDeployer(c);
  if (!painted) { const t = setTimeout(() => location.pathname === `/coin/${mint}` && loadCoin(mint), 5000); cleanup.push(() => clearTimeout(t)); }
}

/* ───────────── post-quantum records: certificate, holder backups, animation, and checking them ───────────── */
function playFrames(el, { frames, delayMs, cls = '' }) {
  let i = 0, stop = false;
  const t = setInterval(() => { if (stop || !document.body.contains(el)) return clearInterval(t); i = (i + 1) % frames.length; el.innerHTML = gridHtml(frames[i], { cls }); }, delayMs);
  return () => { stop = true; clearInterval(t); };
}
const CERT_LABELS = [['token', 'Token'], ['mint', 'Mint'], ['launcher', 'Launcher'], ['launch tx', 'Launch tx'], ['launched', 'Launched'], ['supply', 'Supply'], ['metadata sha256', 'Metadata SHA-256'], ['painted', 'Painted']];
const longVal = (v) => (v && v.length > 24 && !/\s/.test(v) ? `<span class="mono" title="${esc(v)}">${esc(short(v))}</span>` : esc(v || '–'));
function pqHtml(c, rec) {
  const cert = rec.cert, hb = rec.holders.find((h) => h.status === 'done'), a = rec.animation;
  const certBody = cert?.status === 'done'
    ? `<div class="prows">${CERT_LABELS.map(([k, l]) => row(l, k === 'supply' ? num(cert.fields.supply) : k === 'launched' ? esc(new Date(cert.fields.launched).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })) : longVal(k === 'painted' ? (cert.fields.painted || '').replace(/, tx .*/, '') : cert.fields[k]))).join('')}${row('Recorded', `${ext(cert.txUrl, `block ${num(cert.slot)}`)}`)}</div>
       <div class="cta left"><button class="btn ghost" data-verify="cert" data-tx="${esc(cert.tx)}">Verify it yourself</button></div><div class="verify" id="v-cert" hidden></div>`
    : `<p class="muted">${cert ? 'Being recorded on Edgenet…' : 'Recorded on Edgenet shortly after the painting.'}</p>`;
  const holdBody = hb
    ? `<div class="prows">${row('Holders', num(hb.fields.holders))}${row('At Solana slot', num(hb.fields['solana slot']))}${row('Merkle root', `<span class="mono" title="${esc(hb.fields.root)}">${esc(hb.fields.root.slice(0, 8))}…${esc(hb.fields.root.slice(-8))}</span>`)}${row('Recorded', `${ext(hb.txUrl, `block ${num(hb.slot)}`)} · ${ago(hb.at)}`)}${row('Full list', ext(`/api/holders/${hb.id}`, 'JSON'))}</div>
       <div class="cta left"><button class="btn ghost" data-verify="holders" data-tx="${esc(hb.tx)}" data-id="${hb.id}">Verify it yourself</button></div><div class="verify" id="v-holders" hidden></div>
       ${rec.holders.filter((h) => h.status === 'done').length > 1 ? `<p class="small muted">${rec.holders.filter((h) => h.status === 'done').length} backups so far, a new one each hour the holders change.</p>` : ''}`
    : `<p class="muted">${rec.holders.length ? 'The first backup is being recorded on Edgenet…' : 'The first backup is taken within the hour.'}</p>`;
  return `${config?.edge?.online === false ? `<p class="edge-off">${config.edge.status === 'new' ? "Edgenet, Solana's post-quantum test cluster, was reset to a new cluster, and its earlier history is gone." : "Edgenet, Solana's post-quantum test cluster, is offline."} Every record here is still checked in your browser: from this site's copy of its signed transaction and the transparency log anchored on Solana mainnet. New paintings wait for now.</p>` : ''}
    <h2 class="pq-title">Post-quantum records</h2>
    <p class="sub center">Besides its artwork, Edgenet keeps a signed record of this launch and of who holds it. Every record is an ML-DSA-44 signed transaction your browser can check against Edgenet itself.</p>
    ${messagePanel(c, rec.message)}
    <div class="pq-cols">
      <article class="panel"><h2>Certificate</h2><p>The launch's facts, written to Edgenet once and signed by the same post-quantum key as the artwork.</p>${certBody}</article>
      <article class="panel"><h2>Holder backup</h2><p>A fingerprint of every holder and balance at one moment, written to Edgenet each hour the holders change and when the token graduates.</p>${holdBody}</article>
    </div>
    ${splitRecordPanel(c, rec.split)}
    ${logoPanel(c, rec.logo)}
    ${a ? `<p class="small muted center">Animated logo: ${a.recorded} of ${a.total} frames recorded in Edgenet blocks${a.frames.filter((f) => f.tx).map((f) => ` · ${ext(`/tx/${f.tx}`, `frame ${f.i}`)}`).join('')}.</p>` : ''}
    <p class="small muted center">Edgenet is Solana's post-quantum test cluster. These records are public proof, readable by anyone; the token itself trades on Solana mainnet.</p>`;
}
// a creator fee split, recorded on Edgenet once pump.fun locked it
function splitRecordPanel(c, r) {
  if (!c.split || c.split.status !== 'locked') return '';
  const sp = r?.status === 'done' ? parseSplit(r.memo) : null;
  const named = (x) => (x.kind === 'wallet' ? `<span class="mono">${esc(short(x.address))}</span>` : x.kind === 'github' ? `GitHub ${esc(c.split.recipients.find((y) => y.address === x.address)?.label || `#${x.id}`)}` : esc(c.split.recipients.find((y) => y.address === x.address)?.label || 'Charity'));
  return `<article class="panel splitrec"><h2>Fee split</h2>
    <p>Who earns this token's creator fee, written to Edgenet once pump.fun locked it and signed by the same post-quantum key as the artwork.</p>
    ${sp ? `<div class="prows">${sp.recipients.map((x) => row(named(x), `${(x.bps / 100).toFixed(2).replace(/\.00$/, '')}%`)).join('')}${row('Locked at Solana slot', num(sp['locked at solana slot']))}${row('Recorded', ext(r.txUrl, `block ${num(r.slot)}`))}</div>
      <div class="cta left"><button class="btn ghost" data-verify="split" data-tx="${esc(r.tx)}">Verify it yourself</button></div><div class="verify" id="v-split" hidden></div>`
    : `<p class="muted">${r ? 'Being recorded on Edgenet…' : 'Recorded on Edgenet shortly after the painting.'}</p>`}
  </article>`;
}
// pump.fun's lock as Solana holds it NOW, read in this browser from public mainnet RPCs (not from this site)
async function sharingConfigOnSolana(address) {
  for (const url of MAINNET_RPCS) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [address, { encoding: 'base64', commitment: 'confirmed' }] }) }).then((x) => x.json()).catch(() => null);
    if (r?.result) return r.result.value ? { owner: r.result.value.owner, cfg: SPL.decodeSharingConfig(b64Bytes(r.result.value.data[0])), slot: r.result.context.slot } : { owner: null, cfg: null, slot: r.result.context.slot };
  }
  throw new Error('No Solana RPC answered. Try again in a minute.');
}
function messagePanel(c, m) {
  if (!m) return '';
  if (m.hidden) return `<article class="panel msgpanel"><h2>Message from the deployer</h2><p class="muted">This message is hidden on ${esc(BRAND.name)}. It remains on Edgenet${m.txUrl ? `: ${ext(m.txUrl, 'open the transaction')}` : ''}.</p></article>`;
  const r = m.record, done = r?.status === 'done';
  return `<article class="panel msgpanel">
      <h2>Message from the deployer</h2>
      <blockquote class="msgtext">${esc(m.text)}</blockquote>
      <div class="msgmeta">${m.signed ? `<span class="pill painted" title="The deployer's wallet signed this exact message">Signed by ${esc(short(c.launcher))}</span>` : `<span class="pill">Not signed by the deployer</span>`}
        ${done ? `<span class="muted small">Recorded in ${ext(r.txUrl, `Edgenet block ${num(r.slot)}`)}</span>` : `<span class="muted small">${r ? 'Being recorded on Edgenet…' : 'Recorded on Edgenet right after the painting.'}</span>`}</div>
      ${done ? `<div class="cta"><button class="btn ghost" data-verify="message" data-tx="${esc(r.tx)}">Verify it yourself</button></div><div class="verify" id="v-message" hidden></div>` : ''}
    </article>`;
}
function bindVerify(el, c, rec) {
  for (const b of $$('[data-verify]', el)) {
    if (b.dataset.bound) continue;
    b.dataset.bound = '1';
    b.addEventListener('click', async () => {
      const kind = b.dataset.verify, out = $(`#v-${kind}`);
      out.hidden = false; b.disabled = true;
      out.innerHTML = '<p class="muted">Fetching the transaction from edgenet.solana.com and checking its signature in your browser…</p>';
      try {
        const v = await verifyTx(b.dataset.tx);
        const s = v.sigs[0] || {};
        const checks = [
          v.source === 'archive'
            ? [v.landedOk, `Edgenet ${v.edgenetDown ? 'did not answer' : 'no longer serves it'}: checked from this site's copy of the signed transaction (Edgenet block ${num(v.slot)}). A copy cannot be made up: it must pass every check below`]
            : [v.landedOk, `Found on Edgenet in block ${num(v.slot)}, fetched from Edgenet's own RPC, not from this site`],
          [s.valid, `ML-DSA-44 signature valid (${num(s.signatureBytes)} bytes, public key ${num(s.publicKeyBytes)} bytes)`],
          [s.addressMatches, 'The signer\'s address derives from the key that signed'],
          [s.signer === config?.edge?.painter, `Signed by the Edgenet painter ${short(s.signer)}`],
        ];
        if (kind === 'paint') checks.push([v.text.split('\n').slice(1).join('\n') === c.paint.grid.join('\n') && v.text.includes(c.mint), 'The signed memo is exactly the picture shown, and names this token']);
        if (kind === 'cert') checks.push([v.text === rec.cert.memo, 'The signed memo is exactly the certificate shown']);
        if (kind === 'split') {
          const sp = parseSplit(v.text);
          checks.push([Boolean(sp) && v.text === rec.split.memo && sp.mint === c.mint, 'The signed memo is exactly the split shown, and names this token']);
        }
        if (kind === 'split' && checks.at(-1)[0]) {
          const sp = parseSplit(v.text);
          const own = SPL.splitRecordChecks(c.mint, sp.recipients);
          checks.push([own.derive, 'Every address derives from the wallet, GitHub account or charity it names (computed in your browser)']);
          checks.push([own.total, 'The shares add up to 100%']);
          const config = SPL.sharingConfigAddress(c.mint);
          checks.push([sp['fee account'] === config, 'The fee account is pump.fun\'s own account for this token']);
          const live = await sharingConfigOnSolana(config);
          const cfg = live.cfg;
          checks.push([live.owner === SPL.PFEE && cfg?.mint === c.mint && cfg.locked, `pump.fun's lock on Solana is in place (read at slot ${num(live.slot)} from a public Solana RPC, not from this site)`]);
          checks.push([Boolean(cfg) && cfg.shareholders.length === sp.recipients.length && cfg.shareholders.every((h, i) => h.address === sp.recipients[i].address && h.bps === sp.recipients[i].bps), 'Solana pays exactly these recipients these shares']);
        }
        if (kind === 'message') {
          const pm = parseMessage(v.text);
          checks.push([Boolean(pm) && pm.text === rec.message.text && v.text.includes(c.mint), 'The signed memo is exactly the message shown, and names this token']);
          if (rec.message.signed) {
            let ok = false;
            try { ok = Boolean(pm?.sig) && pm.deployer === c.launcher && ed25519.verify(bs58.decode(pm.sig), new TextEncoder().encode(pm.statement), bs58.decode(c.launcher)); } catch {}
            checks.push([ok, `The deployer's own wallet ${short(c.launcher)} signed this exact message (ed25519, checked in your browser)`]);
          }
        }
        if (kind === 'holders') {
          const h = await api(`/api/holders/${b.dataset.id}`);
          const memo = rec.holders.find((x) => String(x.id) === b.dataset.id)?.memo;
          const root = holdersRoot(h.holders);
          checks.push([v.text === memo, 'The signed memo is exactly the backup shown']);
          checks.push([root === h.fields.root && h.holders.length === Number(h.fields.holders), `The full list (${num(h.holders.length)} holders) recomputes to the signed root in your browser`]);
        }
        checks.push(...(await logChecks(b.dataset.tx, v)));
        const ok = checks.every(([x]) => x !== false);
        out.innerHTML = `<p class="${ok ? 'ok' : 'bad'}"><b>${ok ? 'Post-quantum signature valid.' : 'This record did not check out.'}</b></p><ul>${checks.map(checkLi).join('')}</ul>`;
      } catch (e) {
        out.innerHTML = `<p class="bad">Could not check it: ${esc(e.message)}</p>`;
      } finally { b.disabled = false; }
    });
  }
}

const checkLi = ([x, t]) => `<li class="${x === null ? 'info' : x ? 'ok' : 'bad'}">${x === null ? 'ⓘ' : x ? '✓' : '✗'} ${esc(t)}</li>`;

/* ───────────── the transparency log, checked in the browser (lib/log.js) ─────────────
 * A record's transaction is fetched from Edgenet; its signed message is hashed into a leaf; the site's inclusion proof
 * must lead from that leaf to the root of a checkpoint the painter signed ON EDGENET (fetched and checked here too). */
const verifiedCheckpoints = new Map();
async function checkpointOnEdgenet(tx, size, root) {
  const key = `${tx}:${size}:${root}`;
  if (!verifiedCheckpoints.has(key)) {
    verifiedCheckpoints.set(key, verifyTx(tx).then((v) => {
      const f = parseRecord(v.text);
      return v.ok && v.landedOk && v.sigs[0]?.signer === config?.edge?.painter && f.head === 'EDGENET LOG v1' && Number(f.size) === size && f.root === root ? { ...f, source: v.source } : null;
    }).catch(() => null));
  }
  return verifiedCheckpoints.get(key); // the checkpoint's own signed fields as read from Edgenet, or null
}
async function logChecks(tx, v) {
  const p = await api(`/api/log/proof?tx=${encodeURIComponent(tx)}`).catch(() => null);
  if (!p?.included) return [[true, 'Not in the transparency log yet: it joins within a minute of landing']];
  const leaf = leafHash(v.message);
  const sameLeaf = toHex(leaf) === p.leaf;
  if (p.pendingCheckpoint) return [[sameLeaf, `Entry #${num(p.index)} of the transparency log; the next hourly checkpoint will cover it`]];
  const inTree = sameLeaf && verifyInclusion(p.index, p.size, leaf, p.proof.map(fromHex), fromHex(p.root));
  const cp = await checkpointOnEdgenet(p.checkpointTx, p.size, p.root);
  const out = [
    [inTree, `Entry #${num(p.index)} of the transparency log: its Merkle proof (${p.proof.length} hashes) leads to the checkpoint's root, checked in your browser`],
    [Boolean(cp), cp?.source === 'archive' ? `That checkpoint (${num(p.size)} entries) is signed by the painter: checked from this site's copy, as Edgenet did not serve it` : `That checkpoint (${num(p.size)} entries) is itself signed on Edgenet by the painter`],
  ];
  // the checkpoint's root named on Solana mainnet: holds even if Edgenet, a test cluster, is gone
  if (p.mainnetAnchor) {
    const m = await mainnetMemo(p.mainnetAnchor.sig).catch(() => undefined);
    const a = m ? parseAnchor(m.text) : null;
    out.push(m === null
      ? [null, `That checkpoint's root is anchored on Solana mainnet in slot ${num(p.mainnetAnchor.slot)}. It could not be read from this browser (public Solana RPCs keep little history or limit requests): check it on Solscan, solscan.io/tx/${p.mainnetAnchor.sig}`]
      : [Boolean(a) && a.size === p.size && a.root === p.root && a.tx === p.checkpointTx, `That checkpoint's root is anchored on Solana mainnet in slot ${num(m?.slot || p.mainnetAnchor.slot)}, read from a public Solana RPC, not from this site`]);
  }
  return out;
}

/* ───────────── the logo on Edgenet: rebuilt in the browser from Reed-Solomon shards ───────────── */
function logoPanel(c, l) {
  if (!l) return '';
  const total = l.k + l.m;
  const what = l.copy ? `a ${num(Math.round(l.bytes / 1024))} KB WebP copy of the logo (the original is too large to store in full)` : `the logo file itself, ${num(Math.round(l.bytes / 1024))} KB`;
  const done = l.stored >= l.k && l.manifest?.status === 'done';
  return `<article class="panel logo-edge"><h2>Logo on Edgenet</h2>
    <p>Not just the painting: ${what}, split into ${l.k} data and ${l.m} recovery pieces, one signed transaction each. Any ${l.k} of the ${total} rebuild it, so it survives even if pieces go missing, independent of IPFS and of this site.</p>
    ${done ? `<div class="cta left"><button class="btn ghost" id="rebuild">Rebuild it from Edgenet</button></div><div class="verify" id="v-logo" hidden></div>`
      : `<p class="muted center">${l.stored ? `Being written to Edgenet: ${l.stored} of ${total} pieces so far…` : 'Queued to be written to Edgenet after the other records.'}</p>`}
  </article>`;
}
async function rebuildLogo(c, l) {
  const out = $('#v-logo'), btn = $('#rebuild');
  out.hidden = false; btn.disabled = true;
  try {
    const total = l.k + l.m, man = await verifyTx(l.manifest.tx);
    const mf = parseRecord(man.text);
    const txs = (mf.shards || '').split(' ');
    const manOk = man.ok && man.sigs[0]?.signer === config?.edge?.painter && mf.head === 'EDGENET LOGO MANIFEST v1' && mf.mint === c.mint && txs.length === total;
    // to show the recovery working, skip up to m pieces at random and rebuild from the rest
    const order = txs.map((t, i) => ({ t, i })).filter((x) => x.t !== '-').sort(() => Math.random() - 0.5);
    const skipped = order.splice(0, Math.min(l.m, order.length - l.k));
    const have = new Map(); let sigsOk = 0, copies = man.source === 'archive' ? 1 : 0;
    for (const { t, i } of [...order, ...skipped]) { // the skipped ones only if a kept piece fails
      if (have.size >= l.k) break;
      out.innerHTML = `<p class="muted">Fetching piece ${have.size + 1} of ${l.k} from edgenet.solana.com and checking its ML-DSA-44 signature…</p>`;
      const v = await verifyTx(t);
      const sh = parseShard(v.text);
      if (!v.ok || v.sigs[0]?.signer !== config?.edge?.painter || !sh || sh.index !== i || sh.mint !== c.mint) continue;
      sigsOk++;
      if (v.source === 'archive') copies++;
      have.set(i, Uint8Array.from(atob(sh.b64), (ch) => ch.charCodeAt(0)));
    }
    const bytes = rsDecode(have, { k: l.k, shardSize: Number((mf.coding || '').match(/shard (\d+) B/)?.[1] || 3000), length: l.bytes });
    const hash = sha256Hex(bytes), fileHash = (mf.file || '').split(' ')[0];
    const url = URL.createObjectURL(new Blob([bytes], { type: l.mime }));
    const checks = [
      [manOk, `Manifest ${man.source === 'archive' ? "checked from this site's copy" : 'found on Edgenet'}, signed by the painter, listing ${total} pieces`],
      [sigsOk >= l.k, `${l.k} pieces ${copies ? "checked from this site's copies of their signed transactions (Edgenet did not serve them)" : "fetched from Edgenet's own RPC"}, every ML-DSA-44 signature valid`],
      [true, (() => { const out = skipped.filter((x) => !have.has(x.i)); return out.length ? `${out.length} piece${out.length === 1 ? '' : 's'} (${out.map((x) => `#${x.i + 1}`).join(', ')}) deliberately left out: Reed-Solomon rebuilt the file without them` : 'Every piece was needed this time'; })()],
      [hash === fileHash, `The rebuilt file's SHA-256 matches the one signed in the manifest (${hash.slice(0, 12)}…)`],
      ...(l.copy ? [] : [[hash === mf['uploaded logo sha256'], 'Byte for byte the logo as uploaded at launch']]),
    ];
    const ok = checks.every(([x]) => x !== false);
    out.innerHTML = `<div class="logo-rebuilt">${ok ? `<img src="${url}" alt="">` : ''}<div><p class="${ok ? 'ok' : 'bad'}"><b>${ok ? (copies ? 'Rebuilt from its signed Edgenet pieces.' : 'Rebuilt from Edgenet alone.') : 'The logo did not rebuild.'}</b></p><ul>${checks.map(checkLi).join('')}</ul></div></div>`;
  } catch (e) { out.innerHTML = `<p class="bad">Could not rebuild it: ${esc(e.message)}</p>`; } finally { btn.disabled = false; }
}

/* ───────────── /log: the transparency log and its mainnet anchors, audited in the browser ───────────── */
// independent public mainnet RPCs a browser may call: Solana's own (api.mainnet-beta) answers 403 to any page's Origin
const MAINNET_RPCS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
function statsPage() {
  return `<main class="wrap logpage statspage">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Edgenet, live.</h1>
    <p class="sub center">Solana's post-quantum test cluster as it runs right now, and what Edgenet.fun has written to it.</p>
    <h2 class="pq-title">The network <span class="live" id="slive">live</span></h2>
    <section class="c-stats" id="snet"></section>
    <section class="c-stats" id="snet2"></section>
    <h2 class="pq-title">Written by Edgenet.fun</h2>
    <section class="c-stats" id="sours"></section>
    <div class="panel"><div class="ltable" id="skinds"><p class="muted">Loading…</p></div></div>
    <h2 class="pq-title">Why post-quantum is bigger</h2>
    <div class="panel sizes" id="ssizes"></div>
  </main>`;
}
const bytesText = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} KB` : `${num(n)} B`);
// one square per byte, the same size for both schemes, so the difference is seen rather than read
function byteGrid(canvas, bytes, colors) {
  const cols = 55, cell = 6, gap = 1, rows = Math.ceil(bytes / cols), dpr = window.devicePixelRatio || 1;
  const w = cols * (cell + gap) - gap, h = rows * (cell + gap) - gap;
  canvas.width = w * dpr; canvas.height = h * dpr; canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  const grad = g.createLinearGradient(0, 0, w, h);
  colors.forEach((c, i) => grad.addColorStop(i / Math.max(1, colors.length - 1), c));
  g.fillStyle = grad;
  for (let i = 0; i < bytes; i++) g.fillRect((i % cols) * (cell + gap), Math.floor(i / cols) * (cell + gap), cell, cell);
}
async function loadStats() {
  const tiles = (list) => list.map(([k, v]) => `<div><span>${esc(k)}</span><b>${v}</b></div>`).join('');
  const show = (d) => {
    const n = d.network;
    const off = d.edge && d.edge.status !== 'up';
    $('#slive').textContent = off ? 'offline' : 'live';
    $('#slive').classList.toggle('stale', off || Boolean(n?.stale));
    if (!n || off) {
      $('#snet').innerHTML = `<p class="muted center">${d.edge?.status === 'new' ? 'Edgenet answers as a new cluster: nothing is written to it until this site has decided how.' : 'Edgenet is not answering. Every record this site wrote is still checked in your browser from its signed copy and the mainnet anchors.'}</p>`;
      $('#snet2').innerHTML = '';
      return;
    }
    $('#snet').innerHTML = tiles([['Transactions', num(n.transactions)], ['Transactions a minute', num(n.txPerMinute)], ['Block height', num(n.blockHeight)], ['Nodes', num(n.nodes)]]);
    $('#snet2').innerHTML = tiles([['Slot', num(n.slot)], ['Epoch', `${num(n.epoch)} <small class="muted">${Math.round(n.epochProgress * 100)}%</small>`], ['Block time', n.slotMs ? `${num(n.slotMs)} ms` : '–'], ['Version', esc(n.version || '–')]]);
    $('#slive').classList.toggle('stale', Boolean(n.stale));
  };
  let d;
  try { d = await api('/api/stats'); } catch (e) { $('#skinds').innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
  show(d);
  const o = d.ours;
  $('#sours').innerHTML = tiles([['Tokens painted', num(o.tokens)], ['Records on Edgenet', num(o.records)], ['ML-DSA signatures written', bytesText(o.signatureBytes)], ['Anchored on mainnet', num(o.anchors)]]);
  const kinds = Object.entries(o.kinds).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  $('#skinds').innerHTML = `<div class="lrow head srow"><span>Record</span><span>On Edgenet</span></div>${kinds.map(([k, v]) => `<div class="lrow srow"><span>${esc(k === 'checkpoint' ? 'Log checkpoint' : KIND_LABEL[k] || k)}</span><span>${num(v)}</span></div>`).join('')}`;
  const z = d.sizes, x = (a, b) => (a / b).toFixed(1).replace(/\.0$/, '');
  $('#ssizes').innerHTML = `
    <div class="srow2"><div><b>Ed25519</b><span>Solana today · ${num(z.ed25519.signature)} byte signature</span></div><canvas id="sgEd"></canvas></div>
    <div class="srow2"><div><b>ML-DSA-44</b><span>Edgenet · ${num(z.mldsa44.signature)} byte signature</span></div><canvas id="sgPq"></canvas></div>
    <p class="muted center">One square is one byte. A post-quantum signature is ${x(z.mldsa44.signature, z.ed25519.signature)}× the size, and its public key ${x(z.mldsa44.publicKey, z.ed25519.publicKey)}× (${num(z.mldsa44.publicKey)} bytes against ${num(z.ed25519.publicKey)}).</p>`;
  byteGrid($('#sgEd'), z.ed25519.signature, ['#5f5c56', '#8b919c']);
  byteGrid($('#sgPq'), z.mldsa44.signature, ['#9945ff', '#43b4ca', '#14f195']);
  const t = setInterval(async () => { if (document.hidden) return; try { show(await api('/api/stats')); } catch {} }, 15_000);
  cleanup.push(() => clearInterval(t));
}

/* ───────────── a transaction of an earlier Edgenet cluster, from this site's archive ───────────── */
function txPage() {
  return `<main class="wrap logpage txpage">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Archived transaction.</h1>
    <p class="sub center">It landed on an earlier Edgenet cluster, since reset, so the explorer no longer has it. This is the site's copy of the signed transaction, checked in your browser.</p>
    <div class="panel"><div id="txd"><p class="muted">Loading…</p></div></div>
    <div class="verify" id="txv"><p class="muted">Checking it in your browser…</p></div>
  </main>`;
}
async function loadTx(sig) {
  let a;
  try { a = await api(`/api/archive/tx/${encodeURIComponent(sig)}`); } catch (e) { $('#txd').innerHTML = `<p class="muted">${esc(e.message)}</p>`; $('#txv').hidden = true; return; }
  const raw = Uint8Array.from(atob(a.raw), (c) => c.charCodeAt(0));
  let v;
  try { v = verifyTxBytes(raw); } catch (e) { v = { ok: false, sigs: [], text: '', bytes: raw.length, error: e.message }; }
  const isMint = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a.ref || '');
  $('#txd').innerHTML = `<div class="prows">
    ${row('Record', esc(KIND_LABEL[a.kind] || (a.kind === 'log' ? 'Log checkpoint' : a.kind)))}
    ${a.ref ? row('For', isMint ? `<a href="/coin/${esc(a.ref)}" data-link>${esc(short(a.ref))}</a>` : `<span class="mono">${esc(short(a.ref))}</span>`) : ''}
    ${row('Edgenet block', num(a.slot))}
    ${row('Cluster', `<span class="mono" title="${esc(a.genesis || '')}">genesis ${esc(short(a.genesis || '–'))}</span>`)}
    ${row('Transaction', `<span class="mono" title="${esc(a.tx)}">${esc(short(a.tx))}</span>`)}
    ${row('Size', `${num(v.bytes)} bytes`)}
    ${row('Signed bytes', `<a href="/api/archive/tx/${esc(a.tx)}" target="_blank" rel="noopener">download</a>`)}
  </div>${v.text ? `<pre class="memo">${esc(v.text)}</pre>` : ''}`;
  const checks = [
    [v.ok, v.ok ? `ML-DSA-44 signature valid, checked from the bytes alone${v.sigs.length > 1 ? ` (${v.sigs.length} signatures)` : ''}` : `The signature does not verify${v.error ? `: ${v.error}` : ''}`],
    [v.sigs.every((x) => x.addressMatches), "The signer's address derives from the key that signed"],
    [v.sigs[0]?.signer === config?.edge?.painter, `Signed by the Edgenet painter ${short(config?.edge?.painter || '')}`],
    ...(a.kind === 'log' ? [] : await logChecks(a.tx, v).catch(() => [])),
  ];
  const ok = checks.every(([x]) => x !== false);
  $('#txv').innerHTML = `<p class="${ok ? 'ok' : 'bad'}"><b>${ok ? 'It checks out.' : 'This copy did not check out.'}</b></p><ul>${checks.map(checkLi).join('')}</ul>`;
}

function logPage() {
  return `<main class="wrap logpage">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Transparency log.</h1>
    <p class="sub center">Every transaction recorded on Edgenet is added to a single append-only Merkle tree. Each hour, the painter signs a checkpoint using its ML-DSA-44 key and anchors it to Solana mainnet.</p>
    <section class="c-stats" id="lstats"></section>
    <div class="cta"><button class="btn" id="audit">Audit the whole log in your browser</button></div>
    <div class="verify audit" id="v-audit" hidden></div>
    <h2 class="pq-title">Checkpoints</h2>
    <div class="panel"><div class="ltable" id="lcps"><p class="muted">Loading…</p></div></div>
    <h2 class="pq-title">Latest entries</h2>
    <div class="panel"><div class="ltable" id="lleaves"><p class="muted">Loading…</p></div></div>
  </main>`;
}
const edgeTxLink = (tx, text) => ext(`/tx/${tx}`, text); // the explorer, or the archive for an earlier Edgenet
const KIND_LABEL = { painting: 'Painting', frame: 'Animation frame', cert: 'Certificate', split: 'Fee split', message: 'Message', holders: 'Holder backup', shard: 'Logo piece', manifest: 'Logo manifest', id: 'Quantum ID', guestbook: 'Guestbook', canvas: 'Canvas', announcement: 'Announcement', artsig: 'Art signature', twin: 'Quantum twin', 'twin-sync': 'Twin sync', claim: 'Quantum claim', pqlaunch: 'Signed launch' };
async function allLeaves() {
  const out = [];
  for (;;) { const { leaves } = await api(`/api/log/leaves?from=${out.length}&limit=5000`); out.push(...leaves); if (leaves.length < 5000) return out; }
}
async function loadLog() {
  let L;
  try { L = await api('/api/log'); } catch (e) { $('#lcps').innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
  const done = L.checkpoints.filter((c) => c.tx);
  $('#lstats').innerHTML = `
    <div><span>Entries</span><b>${num(L.size)}</b></div>
    <div><span>Checkpoints on Edgenet</span><b>${num(done.length)}</b></div>
    <div><span>Anchored on mainnet</span><b>${num(done.filter((c) => c.anchor?.sig).length)}</b></div>
    <div><span>Latest root</span><b class="mono">${esc(L.root.slice(0, 10))}…</b></div>`;
  $('#lcps').innerHTML = L.checkpoints.length ? `<div class="lrow head"><span>Entries</span><span>Root</span><span>Edgenet</span><span>Mainnet before</span><span>Mainnet anchor</span></div>${L.checkpoints.map((c) => `<div class="lrow">
      <span>${num(c.size)}</span><span class="mono">${esc(c.root.slice(0, 12))}…</span>
      <span>${c.tx ? edgeTxLink(c.tx, `block ${num(c.slot)}`) : '<i class="muted">sending…</i>'}</span>
      <span>${c.mainnet ? ext(`https://solscan.io/block/${c.mainnet.slot}`, `slot ${num(c.mainnet.slot)}`) : '–'}</span>
      <span>${c.anchor?.sig ? ext(c.anchor.url, `slot ${num(c.anchor.slot)}`) : `<i class="muted">${c.tx ? 'pending' : '–'}</i>`}</span></div>`).join('')}`
    : '<p class="muted center">The first checkpoint is signed within the hour.</p>';
  const recent = await api(`/api/log/leaves?from=${Math.max(0, L.size - 40)}&limit=40`).then((r) => r.leaves.reverse()).catch(() => []);
  $('#lleaves').innerHTML = recent.length ? `<div class="lrow head"><span>#</span><span>Record</span><span>Token / wallet</span><span>Edgenet</span><span>Leaf</span></div>${recent.map((x) => `<div class="lrow">
      <span>${num(x.idx)}</span><span>${esc(KIND_LABEL[x.kind] || x.kind)}</span>
      <span>${x.kind === 'id' ? `<span class="mono">${esc(short(x.ref))}</span>` : `<a href="/coin/${esc(x.ref)}" class="mono">${esc(short(x.ref))}</a>`}</span>
      <span>${edgeTxLink(x.tx, `block ${num(x.slot)}`)}</span><span class="mono">${esc(x.leaf.slice(0, 10))}…</span></div>`).join('')}` : '<p class="muted center">No entries yet.</p>';
  $('#audit').addEventListener('click', () => auditLog(L));
}
async function mainnetMemo(sig) {
  let t = null;
  for (const url of MAINNET_RPCS) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }] }) }).then((x) => x.json()).catch(() => null);
    if (r?.result) { t = r.result; break; }
  }
  if (!t || t.meta?.err) return null;
  // the RPC parses both memo programs as spl-memo; anything unparsed is read from its raw (base58) data
  const ix = t.transaction.message.instructions.find((i) => i.program === 'spl-memo' || /^Memo/.test(i.programId || ''));
  if (!ix) return null;
  const text = typeof ix.parsed === 'string' ? ix.parsed : ix.data ? new TextDecoder().decode(bs58.decode(ix.data)) : '';
  return { text, slot: t.slot, blockTime: t.blockTime };
}
async function auditLog(L) {
  const out = $('#v-audit'), btn = $('#audit');
  out.hidden = false; btn.disabled = true;
  const say = (t) => { out.innerHTML = `<p class="muted">${esc(t)}</p>`; };
  try {
    const cps = L.checkpoints.filter((c) => c.tx).reverse(); // oldest first
    say('Downloading every leaf…');
    const leaves = await allLeaves();
    const hashes = leaves.map((x) => fromHex(x.leaf));
    const rootsOk = cps.every((c) => toHex(mth(hashes, 0, c.size)) === c.root);
    say('Checking every checkpoint on Edgenet…');
    let signedOk = 0, chainOk = true, cpCopies = 0;
    for (const [i, c] of cps.entries()) {
      const signed = await checkpointOnEdgenet(c.tx, c.size, c.root);
      if (signed) signedOk++;
      if (signed?.source === 'archive') cpCopies++;
      const prev = signed?.previous; // read from the signed checkpoint on Edgenet, not from this site's copy
      chainOk &&= i === 0 ? prev === 'none' : prev === `size ${cps[i - 1].size}, root ${cps[i - 1].root}, tx ${cps[i - 1].tx}`;
    }
    say('Checking that each checkpoint only adds to the one before…');
    let consOk = 0;
    for (let i = 1; i < cps.length; i++) {
      const p = await api(`/api/log/consistency?from=${cps[i - 1].size}&to=${cps[i].size}`);
      if (verifyConsistency(cps[i - 1].size, cps[i].size, fromHex(cps[i - 1].root), fromHex(cps[i].root), p.proof.map(fromHex))) consOk++;
    }
    say('Reading the mainnet anchors from Solana mainnet…');
    const anchored = cps.filter((c) => c.anchor?.sig);
    let anchorsOk = 0, anchorsGone = 0;
    for (const c of anchored) {
      const m = await mainnetMemo(c.anchor.sig).catch(() => undefined);
      if (m === null) { anchorsGone++; continue; } // past what the public RPC keeps: not a mismatch
      const a = m && parseAnchor(m.text);
      if (a && a.size === c.size && a.root === c.root && a.tx === c.tx) anchorsOk++;
    }
    const sample = leaves.slice().sort(() => Math.random() - 0.5).slice(0, 6);
    let leavesOk = 0, fromCopy = 0;
    for (const [i, x] of sample.entries()) {
      say(`Spot-checking entry ${i + 1} of ${sample.length} against Edgenet…`);
      const v = await verifyTx(x.tx).catch(() => null);
      if (v?.ok && toHex(leafHash(v.message)) === x.leaf) leavesOk++;
      if (v?.source === 'archive') fromCopy++;
    }
    const checks = [
      [rootsOk, `All ${num(leaves.length)} leaves downloaded; your browser recomputed the Merkle root at every checkpoint and each matches`],
      [signedOk === cps.length, `${signedOk} of ${cps.length} checkpoints ${cpCopies ? `signed (${cpCopies} checked from this site's copy: Edgenet did not serve them)` : 'found on Edgenet, signed'} by the painter's ML-DSA-44 key, with exactly that size and root`],
      [chainOk, 'Each checkpoint names the one before it: an unbroken chain'],
      [consOk === Math.max(0, cps.length - 1), `${consOk} consistency proof${consOk === 1 ? '' : 's'} checked: every checkpoint only appends to the one before, nothing was removed or rewritten`],
      [anchored.length ? anchorsOk + anchorsGone === anchored.length && anchorsOk > 0 : true, anchored.length ? `${anchorsOk} of ${anchored.length} mainnet anchors read from Solana mainnet name exactly these checkpoints${anchorsGone ? `; the other ${anchorsGone} could not be read from this browser (public Solana RPCs keep little history or limit requests): scripts/verify-archive.mjs reads them all` : ''}` : 'No checkpoint is anchored on mainnet yet: anchors follow within minutes of each checkpoint'],
      [leavesOk === sample.length, `${leavesOk} of ${sample.length} random entries ${fromCopy ? `checked (${fromCopy} from this site's copy: Edgenet did not serve them)` : 'fetched from Edgenet'}: valid signatures, and their signed bytes hash to the leaf in the log`],
    ];
    const ok = checks.every(([x]) => x !== false);
    out.innerHTML = `<p class="${ok ? 'ok' : 'bad'}"><b>${ok ? 'The log checks out.' : 'Something did not check out.'}</b></p><ul>${checks.map(checkLi).join('')}</ul>`;
  } catch (e) { out.innerHTML = `<p class="bad">The audit stopped: ${esc(e.message)}</p>`; } finally { btn.disabled = false; }
}

/* ───────────── gallery: every painted block by height ───────────── */
function galleryPage() {
  return `<main class="wrap gallery">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Gallery.</h1>
    <p class="sub center">Every token's artwork on Edgenet, each one an ML-DSA-44 signed transaction.</p>
    <section class="c-stats" id="gstats"></section>
    <div class="cards" id="gcards"><p class="muted empty">Loading…</p></div>
  </main>`;
}
async function loadGallery() {
  let g;
  try { g = await api('/api/gallery'); } catch (e) { $('#gcards').innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
  const t = g.totals;
  $('#gstats').innerHTML = `
    <div><span>Blocks painted</span><b>${num(t.paintings)}</b></div>
    <div><span>Post-quantum signatures</span><b>${num(t.transactions)}</b></div>
    <div><span>Signature data</span><b>${num(Math.round(t.signatureBytes / 1024))} KB</b></div>
    <div><span>Written to Edgenet</span><b>${num(Math.round(t.bytes / 1024))} KB</b></div>`;
  $('#gcards').innerHTML = g.blocks.length ? g.blocks.map((b, i) => `<a class="card painted gcard" href="/coin/${b.mint}">
      <div class="art" data-g="${i}">${gridHtml(b.grid, { cls: 'thumb' })}</div>
      <div class="meta"><div><b>${esc(b.name)}</b><span class="sym">$${esc(b.symbol)}</span></div><div class="cap"><b>${num(b.slot)}</b><span>block</span></div></div>
      <div class="foot-row"><span><span class="pill painted">${BLOCK_ICON} #${num(b.seq)}${b.frames?.length > 1 ? ` · ${b.frames.length} frames` : ''}</span>${b.archived ? '<span class="pill archived" title="Painted on an earlier Edgenet cluster, since reset: kept in this site\'s archive">archived</span>' : ''}</span><small>${ago(b.paintedAt)}</small></div>
    </a>`).join('') : '<p class="muted empty">No blocks painted yet.</p>';
  g.blocks.forEach((b, i) => { if (b.frames?.length > 1) cleanup.push(playFrames($(`[data-g="${i}"]`), { frames: b.frames, delayMs: b.delayMs || 300, cls: 'thumb' })); });
}

/* ───────────── $EDGE going live, seen by every open page within 5 s ─────────────
 * Until $EDGE is official, every page asks the server every 5 s. The moment it is: the header gets its CA pill, the home
 * hero its CA, and an open launch form its launch button and the SOL | $EDGE switch, without losing what was typed. */
const goLiveWatch = setInterval(async () => {
  if (config?.official?.mint) { clearInterval(goLiveWatch); return; }
  const c = await api(`/api/config${wallet.state() ? `?wallet=${wallet.state().address}` : ''}`).catch(() => null);
  if (!c?.official?.mint) return;
  config = c;
  clearInterval(goLiveWatch);
  const h = $('header.top'); if (h) { h.outerHTML = header(); bindHeader(); }
  const hero = $('#heroCa'); if (hero) hero.innerHTML = heroCa();
  const f = $('#lf');
  if (f) {
    const go = $('#go'); if (go && config.launchOpen) go.disabled = false;
    if (!$('#pairs')) f.devBuySol?.closest('label')?.insertAdjacentHTML('beforebegin', pairField());
    // a pair switch drawn before the pair table existed: dev buys on it switch on by themselves when it does
  }
}, 5000);
const pairTableWatch = setInterval(async () => {
  const p = config?.pairs?.edge;
  if (!p) return;
  if (p.devBuy) { clearInterval(pairTableWatch); return; }
  const c = await api('/api/config').catch(() => null);
  if (!c?.pairs?.edge?.devBuy) return;
  config = { ...config, pairs: c.pairs };
  clearInterval(pairTableWatch);
  const f = $('#lf');
  if (f && document.querySelector('#pairs button.on')?.dataset.pair === 'edge' && f.devBuySol && config.devBuy?.ready) { f.devBuySol.disabled = false; $('#dbq').textContent = ''; }
}, 5000);

/* ───────────── boot ───────────── */
wallet.onChange(() => { const h = $('header.top'); if (h) { h.outerHTML = header(); bindHeader(); } const go = $('#go'); if (go && !go.disabled) go.textContent = wallet.state() ? 'Launch' : 'Connect wallet to launch'; });
// old #/… links become the clean path
if (location.hash.startsWith('#/')) history.replaceState(null, '', location.hash.slice(1) || '/');
window.addEventListener('popstate', render);
wallet.autoConnect();
render();


/* ───────────── Quantum ID ───────────── */
const PAINTER = () => config?.edge?.painter;
const edgeTx = (tx) => `/tx/${tx}`;
function idPage() {
  return `<main class="wrap docs idpage">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Quantum ID.</h1>
    <p class="sub center">Your own post-quantum key, linked to your Solana wallet and recorded on Edgenet. With it you sign guestbooks, paint token canvases and, as a launcher, sign your artwork and post announcements.</p>
    <div class="panel idbox" id="idbox"><p class="muted center">Loading…</p></div>
    <div class="faq">
      <details><summary><span>Where is my key?</span><i aria-hidden="true"></i></summary><div class="ans"><p>In this browser only. The key is made here and never leaves it: the site sends a message, your browser signs it, and only the signature goes back. Download a backup to use your ID in another browser.</p></div></details>
      <details><summary><span>What does linking do?</span><i aria-hidden="true"></i></summary><div class="ans"><p>Your wallet signs a short statement naming your Edgenet key, and your Edgenet key signs the same record with ML-DSA-44. Both signatures go into one Edgenet transaction, so anyone can check the link both ways from Edgenet alone. Signing a message with your wallet costs nothing and moves no funds.</p></div></details>
      <details><summary><span>Who pays for Edgenet?</span><i aria-hidden="true"></i></summary><div class="ans"><p>Edgenet. Every record you sign is co-signed by the Edgenet painter, which pays the network fee. You need no Edgenet balance.</p></div></details>
      <details><summary><span>What if I lose the key?</span><i aria-hidden="true"></i></summary><div class="ans"><p>Link a new one from any browser. Everything you signed stays on Edgenet under the old key.</p></div></details>
    </div>
  </main>`;
}
async function loadId() {
  const box = $('#idbox');
  const draw = async () => {
    if (!box.isConnected) return;
    const w = wallet.state()?.address;
    if (!w) { box.innerHTML = `<p class="center">Connect your Solana wallet to create or open your Quantum ID.</p><div class="cta"><button class="btn" id="idconnect">Connect wallet</button></div>`; $('#idconnect').onclick = () => pickWallet().catch((e) => toast(e.message)); return; }
    const st = await api(`/api/pq/id?wallet=${w}`).catch(() => ({}));
    const mine = qid.local(w);
    const l = st.linked;
    if (l && mine && mine.addressB58 === l.address) {
      box.innerHTML = `<span class="pill painted">Quantum ID</span>
        <div class="prows">${row('Wallet', `<span class="mono">${short(w)}</span>`)}${row('Edgenet key', `<span class="mono" title="${esc(l.address)}">${short(l.address)}</span>`)}${row('Signature', 'ML-DSA-44 · post-quantum')}${row('Linked', `${ext(l.txUrl, `block ${num(l.slot)}`)} · ${ago(l.at)}`)}</div>
        <div class="cta"><button class="btn ghost" id="idverify">Verify it yourself</button><button class="btn ghost" id="idbackup">Download key backup</button></div>
        <div class="verify" id="v-id" hidden></div>`;
      $('#idbackup').onclick = () => download(`edgenet-quantum-id-${short(w).replace('…', '-')}.json`, qid.backup(w));
      $('#idverify').onclick = () => verifyRecord($('#v-id'), $('#idverify'), l.tx, l.memo, l.address, (v) => {
        const lines = v.text.split('\n'), sigLine = lines.pop() || '';
        const sig = sigLine.replace('wallet signature: ', '');
        let ok = false; try { ok = ed25519.verify(bs58.decode(sig), new TextEncoder().encode(lines.join('\n')), bs58.decode(w)); } catch {}
        return [[ok, `Your wallet's own signature over the statement is valid (ed25519, checked in your browser)`]];
      });
      return;
    }
    if (st.pending) { box.innerHTML = '<p class="center">Recording your Quantum ID on Edgenet…</p>'; setTimeout(draw, 2500); return; }
    box.innerHTML = `${l ? `<p class="center">Your wallet has a Quantum ID (${short(l.address)}), but this browser does not hold its key. Import your backup, or link a new key from this browser.</p>` : '<p class="center">Create your post-quantum key and link it to this wallet. Your wallet signs one message; nothing is spent.</p>'}
      <div class="cta"><button class="btn" id="idlink">${mine && (!l || mine.addressB58 !== l.address) ? 'Link this key to this wallet' : l ? 'Link a new key' : 'Create my Quantum ID'}</button><label class="btn ghost">${l ? 'Import backup' : 'Use a key from another wallet'}<input type="file" id="idimport" accept=".json,application/json" hidden></label></div>
      ${mine && (!l || mine.addressB58 !== l.address) ? `<p class="muted center small">This browser holds key ${esc(short(mine.addressB58))}. Linking it here gathers this wallet's signed launches under the same Quantum ID.</p>` : ''}
      <p class="muted center small" id="idmsg"></p>`;
    $('#idimport')?.addEventListener('change', async (e) => {
      try { qid.restore(w, await e.target.files[0].text(), { anyWallet: true }); draw(); } catch (err) { $('#idmsg').textContent = err.message; }
    });
    $('#idlink').onclick = async () => {
      const b = $('#idlink'); b.disabled = true;
      try {
        const k = qid.local(w) && (!l || qid.local(w).addressB58 !== l.address) ? qid.local(w) : qid.create(w);
        const issued = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
        const text = qid.statement(w, k.addressB58, issued);
        $('#idmsg').textContent = 'Sign the message in your wallet…';
        const sig = await wallet.signMessage(new TextEncoder().encode(text));
        $('#idmsg').textContent = 'Signing with your new post-quantum key…';
        await qid.act(api, w, PAINTER(), { kind: 'id', issued, walletSig: bs58.encode(sig) }, (memo) => memo.startsWith(`${text}\n`));
        draw();
      } catch (e) { $('#idmsg').textContent = e.message; b.disabled = false; }
    };
  };
  draw();
  const off = wallet.onChange(() => draw());
  cleanup.push(off);
}
/* ───────────── quantum twins: a token's post-quantum copy on Edgenet (api/twins.mjs, lib/twin.js) ───────────── */
const tokAmount = (raw, dec = 6) => (raw == null ? '–' : (Number(raw) / 10 ** dec).toLocaleString('en-US', { maximumFractionDigits: 2 }));
async function loadTwin(c) {
  const box = $('#twinbox');
  if (!box) return;
  let t;
  try { t = (await api(`/api/coins/${c.mint}/twin`)).twin; } catch { return; }
  if (!box.isConnected) return;
  if (!t) { box.innerHTML = ''; return; }
  const w = wallet.state()?.address;
  const mine = w ? t.claimed.find((x) => x.wallet === w) : null;
  let you = '';
  if (w) {
    const st = await api(`/api/twins?wallet=${w}`).catch(() => null);
    const x = st?.twins.find((y) => y.mint === c.mint);
    if (mine) you = `<p class="twin-you ok">Your twin: <b>${tokAmount(mine.amount)} ${esc(TWIN.twinSymbol(c.symbol))}</b> at your Quantum ID ${esc(short(mine.address))}.</p>`;
    else if (x?.state === 'unclaimed') you = `<p class="twin-you">You held ${tokAmount(x.backupAmount)} $${esc(c.symbol)} at the last holder backup. <a href="/id">Create your Quantum ID</a> and your twin is minted at the next sync.</p>`;
    else if (x?.state === 'syncing') you = '<p class="twin-you">Your twin is being synced on Edgenet.</p>';
  }
  const b = t.backup;
  box.innerHTML = `<article class="panel twin">
    <h2>Quantum twin</h2>
    <p>A post-quantum copy of $${esc(c.symbol)} on Edgenet. Every holder with a Quantum ID holds the same balance there, at their own post-quantum address, synced to each holder backup. The twin cannot be transferred: it mirrors Solana.</p>
    ${you}
    <div class="prows">
      ${row('Twin', t.status === 'done' ? ext(t.url, short(t.twin), 'mono') : 'being created on Edgenet…')}
      ${row('Authority', `${ext(config?.edge?.painterUrl, short(t.painter), 'mono')} · ML-DSA-44`)}
      ${row('Claimed', b ? `${num(t.claimedCount)} of ${num(b.holders)} holders` : num(t.claimedCount))}
      ${row('Mirrored', b ? `${tokAmount(t.claimedAmount)} of ${tokAmount(b.held)} held` : tokAmount(t.claimedAmount))}
      ${b ? row('Holder backup', `${ext(`/tx/${b.tx}`, `block ${num(b.slot)}`)}${t.syncing ? ' · syncing' : b.synced ? ' · synced' : ''}`) : ''}
      ${t.lastSync ? row('Last sync', `${ext(t.lastSync.txUrl, short(t.lastSync.tx), 'mono')} · ${ago(t.lastSync.at)}`) : ''}
      ${t.clusters > 1 ? row('Rebuilt', `after ${t.clusters - 1} Edgenet reset${t.clusters > 2 ? 's' : ''}`) : ''}
    </div>
    ${t.claimed.length ? `<div class="twin-list">${t.claimed.slice(0, 10).map((x) => `<div class="lrow"><span class="mono">${esc(short(x.wallet))}</span><span class="mono muted">→ ${esc(short(x.address))}</span><span>${tokAmount(x.amount)}</span></div>`).join('')}</div>` : ''}
    ${t.status === 'done' ? '<div class="cta left"><button class="btn ghost" id="twinverify">Check it on Edgenet</button></div><div class="verify" id="v-twin" hidden></div>' : ''}
  </article>`;
  $('#twinverify')?.addEventListener('click', () => verifyTwin(c, t));
}
/** Recomputes every address in the browser and reads the twin and its accounts straight from Edgenet's RPC. */
async function verifyTwin(c, t) {
  const out = $('#v-twin'), btn = $('#twinverify');
  out.hidden = false; btn.disabled = true;
  out.innerHTML = '<p class="muted">Reading the twin from edgenet.solana.com and checking it in your browser…</p>';
  try {
    const checks = [];
    const twin = TWIN.twinAddress(PAINTER(), c.mint);
    checks.push([twin === t.twin, `The twin's address derives from the painter's post-quantum key and this token's mint (${short(twin)})`]);
    const m = await edgeRpc('getAccountInfo', [twin, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    const info = m?.value?.data?.parsed?.info;
    const exts = new Map((info?.extensions || []).map((e) => [e.extension, e.state]));
    checks.push([m?.value?.owner === TWIN.TOKEN_2022 && info?.mintAuthority === PAINTER(), "It is a Token-2022 mint on Edgenet, and only the painter's ML-DSA-44 key can mint"]);
    checks.push([exts.has('nonTransferable') && exts.get('permanentDelegate')?.delegate === PAINTER(), 'It cannot be transferred, and only the painter can bring a balance down to match Solana']);
    const accts = t.claimed.map((x) => TWIN.holderAccount(PAINTER(), twin, x.address));
    const read = accts.length ? (await edgeRpc('getMultipleAccounts', [accts.slice(0, 100), { encoding: 'jsonParsed', commitment: 'confirmed' }])).value : [];
    const same = read.every((a, i) => a?.data?.parsed?.info?.owner === t.claimed[i].address && a.data.parsed.info.tokenAmount.amount === t.claimed[i].amount);
    if (accts.length) checks.push([same, `${read.length} claimed balance${read.length === 1 ? '' : 's'} read from Edgenet match this page, each at an address derived from its holder's Quantum ID key`]);
    if (t.backup && t.claimed.length) {
      const h = await api(`/api/holders/${t.backup.id}`);
      const rootOk = holdersRoot(h.holders) === h.fields.root;
      const byWallet = new Map(h.holders.map(([o, a]) => [o, a]));
      checks.push([rootOk, `The holder backup's list hashes to the root recorded on Edgenet (${h.holders.length} holders)`]);
      if (t.backup.synced && !t.syncing) checks.push([t.claimed.every((x) => byWallet.get(x.wallet) === x.amount), 'Every twin balance equals what that wallet held in the backup']);
      else checks.push([null, 'A sync to the latest backup is still on its way']);
    }
    const ok = checks.every(([x]) => x !== false);
    out.innerHTML = `<p class="${ok ? 'ok' : 'bad'}"><b>${ok ? 'The twin checks out.' : 'The twin did not check out.'}</b></p><ul>${checks.map(checkLi).join('')}</ul>`;
  } catch (e) { out.innerHTML = `<p class="bad">Could not check it: ${esc(e.message)}</p>`; } finally { btn.disabled = false; }
}

/* ───────────── quantum check: what a wallet has exposed, and a post-quantum claim on record (api/exposure.mjs) ───────────── */
function quantumPage(arg) {
  const w = arg || wallet.state()?.address || '';
  return `<main class="wrap docs qpage">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Quantum check.</h1>
    <p class="sub center">Is your wallet quantum-safe? No Solana wallet is. On Solana your address is your ed25519 public key, so it is public from day one. A large enough quantum computer running Shor's algorithm could work out the private key from the address alone. Check what a wallet has exposed, then put a post-quantum claim on record.</p>
    <form class="panel qform" id="qform"><input name="w" value="${esc(w)}" placeholder="Solana wallet address" autocomplete="off" spellcheck="false" aria-label="Wallet address"><button class="btn">Check</button></form>
    <div id="qout"></div>
    <div class="faq">
      <details><summary><span>Why is every Solana wallet exposed?</span><i aria-hidden="true"></i></summary><div class="ans"><p>Bitcoin hides a public key behind a hash until the coins are spent. Solana does not: the address you share is the public key itself. Ed25519 is safe against today's computers, but a large quantum computer breaks it, and the key it would attack is already public for every wallet.</p></div></details>
      <details><summary><span>What does a claim do?</span><i aria-hidden="true"></i></summary><div class="ans"><p>Your wallet signs a statement naming your Quantum ID key and a fingerprint of everything it holds at one Solana slot. Your Quantum ID key signs the same record with ML-DSA-44, a post-quantum signature, in one Edgenet transaction, and the record is anchored on Solana mainnet through the transparency log. It is dated proof, made while ed25519 still holds, of which post-quantum key speaks for your wallet.</p></div></details>
      <details><summary><span>Does it move anything?</span><i aria-hidden="true"></i></summary><div class="ans"><p>No. Your wallet only signs a message, which costs nothing and moves no funds. Edgenet's fee is paid by the painter.</p></div></details>
      <details><summary><span>What are quantum twins?</span><i aria-hidden="true"></i></summary><div class="ans"><p>Every token launched on ${esc(BRAND.name)} has a twin on Edgenet. Once your wallet has a Quantum ID, your post-quantum address holds the same balance of each twin as your wallet held at the token's latest holder backup.</p></div></details>
    </div>
  </main>`;
}
async function loadQuantum(arg) {
  const f = $('#qform'), out = $('#qout');
  const run = async (w) => {
    if (!w) { out.innerHTML = ''; return; }
    out.innerHTML = '<p class="muted center">Reading the wallet from Solana…</p>';
    let d, tw;
    try { [d, tw] = await Promise.all([api(`/api/exposure?wallet=${encodeURIComponent(w)}`), api(`/api/twins?wallet=${encodeURIComponent(w)}`).catch(() => null)]); } catch (e) { out.innerHTML = `<p class="bad center">${esc(e.message)}</p>`; return; }
    if (!out.isConnected) return;
    if (location.pathname !== `/quantum/${w}`) history.replaceState(null, '', `/quantum/${w}`);
    const sol = Number(d.lamports) / 1e9;
    const top = d.tokens.slice(0, 20);
    out.innerHTML = `<article class="panel qres">
        <span class="pill failed">Exposed</span>
        <div class="qbig"><b>${d.totalUsd ? usd(d.totalUsd) : `${sol.toFixed(2)} SOL`}</b><span>behind one public ed25519 key</span></div>
        <div class="prows">
          ${row('Wallet', `<span class="mono" title="${esc(d.wallet)}">${esc(short(d.wallet))}</span>`)}
          ${row('Public key', 'the address itself, public')}
          ${row('Signature', 'ed25519 · broken by a large quantum computer')}
          ${row('SOL', `${sol.toLocaleString('en-US', { maximumFractionDigits: 4 })}${d.solValueUsd != null ? ` · ${usd(d.solValueUsd)}` : ''}`)}
          ${row('Tokens', `${num(d.tokenCount)}${d.tokenCount ? ` · ${num(d.pricedCount)} with a market` : ''}`)}
          ${row('Read at', `Solana slot ${num(d.slot)}`)}
        </div>
        ${top.length ? `<div class="qtokens">${top.map((t) => `<div class="lrow">${t.image ? `<img src="${esc(t.image)}" alt="" loading="lazy">` : '<i></i>'}<span><b>${t.symbol ? `$${esc(t.symbol)}` : esc(short(t.mint))}</b>${t.here ? ' <span class="qbadge" title="Launched on this site: it has a quantum twin on Edgenet">twin</span>' : ''}</span><span>${t.amount >= 1 ? t.amount.toLocaleString('en-US', { maximumFractionDigits: 2 }) : t.amount.toLocaleString('en-US', { maximumSignificantDigits: 3 })}</span><span>${t.valueUsd == null ? '–' : t.valueUsd < 1 ? '<$1' : usd(t.valueUsd)}</span></div>`).join('')}${d.tokens.length > top.length ? `<p class="small muted center">and ${num(d.tokens.length - top.length)} more</p>` : ''}</div>` : ''}
      </article>
      <article class="panel qclaim" id="qclaim"></article>
      ${tw?.twins.length ? `<article class="panel"><h2>Quantum twins</h2><div class="twin-list">${tw.twins.map((x) => `<div class="lrow"><a href="/coin/${esc(x.mint)}"><b>$${esc(x.symbol)}</b></a><span>${tokAmount(x.backupAmount)} held</span><span>${x.state === 'mirrored' ? `${ext(x.twinUrl, 'twin')} ${tokAmount(x.twinAmount)}` : x.state === 'unclaimed' ? 'unclaimed' : 'syncing'}</span></div>`).join('')}</div>${tw.address ? '' : '<p class="small muted center"><a href="/id">Create a Quantum ID</a> for this wallet to claim its twins.</p>'}</article>` : ''}`;
    drawClaim(d);
  };
  const drawClaim = (d) => {
    const box = $('#qclaim');
    if (!box) return;
    const me = wallet.state()?.address;
    const past = d.claims.map((x) => `<div class="entry"><div class="who"><span class="qbadge">Claim</span><small>Solana slot ${num(parseRecord(x.memo)['solana slot'])}</small><small class="t">${x.status === 'done' ? ago(x.at) : 'recording…'}</small></div>
      <div class="links">${x.tx ? `${ext(x.txUrl, 'Edgenet')} · ${ext(`/api/claim/${x.id}`, 'holdings')} · <button class="linkbtn" data-vc="${x.id}">verify</button>` : ''}</div><div class="verify" id="vc-${x.id}" hidden></div></div>`).join('');
    let action;
    if (!me) action = '<div class="cta"><button class="btn" id="qconnect">Connect this wallet to claim it</button></div>';
    else if (me !== d.wallet) action = `<p class="muted center">Connected: ${esc(short(me))}. Only the wallet itself can claim it. <a href="/quantum/${esc(me)}">Check your own wallet</a>.</p>`;
    else if (!qid.local(me)) action = '<div class="cta"><a class="btn" href="/id">Create your Quantum ID first</a></div>';
    else action = '<div class="cta"><button class="btn" id="qsign">Sign my claim</button></div><p class="muted center small" id="qmsg">Your wallet signs one message; nothing is spent.</p>';
    box.innerHTML = `<h2>Post-quantum claim</h2>
      <p>Put this wallet's answer on record: your wallet and your Quantum ID key both sign a statement naming that key and a fingerprint of everything the wallet holds now. It lands on Edgenet and is anchored on Solana mainnet.</p>
      ${action}${past ? `<h3>On record</h3>${past}` : ''}`;
    $('#qconnect')?.addEventListener('click', () => pickWallet().catch((e) => toast(e.message)));
    $('#qsign')?.addEventListener('click', () => signClaim(d.wallet));
    for (const b of $$('[data-vc]', box)) b.onclick = () => verifyClaim(d.claims.find((x) => String(x.id) === b.dataset.vc), b);
  };
  const signClaim = async (w) => {
    const b = $('#qsign'), msg = $('#qmsg'); b.disabled = true;
    try {
      const k = qid.local(w);
      msg.textContent = 'Reading your holdings at this slot…';
      const s = await api('/api/claim/snapshot', { wallet: w });
      const issued = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      const text = claimStatement({ wallet: w, address: k.addressB58, issued, slot: s.slot, tokens: s.tokens, lamports: s.lamports, root: s.root, listUrl: s.listUrl });
      msg.textContent = 'Sign the claim in your wallet…';
      const sig = await wallet.signMessage(new TextEncoder().encode(text));
      msg.textContent = 'Signing with your post-quantum key…';
      await qid.act(api, w, PAINTER(), { kind: 'claim', snapshot: s.id, issued, walletSig: bs58.encode(sig) }, (memo) => memo.startsWith(`${text}\nwallet signature: `));
      toast('Claim sent to Edgenet');
      setTimeout(() => run(w), 2500);
    } catch (e) { msg.textContent = e.message; b.disabled = false; }
  };
  const verifyClaim = (x, btn) => verifyRecord($(`#vc-${x.id}`), btn, x.tx, x.memo, x.address, (v) => {
    const lines = v.text.split('\n'), sig = (lines.pop() || '').replace('wallet signature: ', '');
    const f = parseRecord(lines.join('\n'));
    let ok = false; try { ok = ed25519.verify(bs58.decode(sig), new TextEncoder().encode(lines.join('\n')), bs58.decode(f.wallet)); } catch {}
    return [[ok, "The wallet's own signature over the claim is valid (ed25519, checked in your browser)"], [f['edgenet key'] === x.address, 'The claim names the same post-quantum key that signed it']];
  }).then(async () => {
    // and the holdings list hashes to the root in the claim
    const c = await api(`/api/claim/${x.id}`).catch(() => null);
    const ul = $(`#vc-${x.id} ul`);
    if (c && ul) ul.insertAdjacentHTML('beforeend', checkLi([holdersRoot(c.holdings) === parseRecord(x.memo)['holdings root'], `The holdings list (${c.holdings.length} entries) hashes to the root in the claim`]));
  });
  f.addEventListener('submit', (e) => { e.preventDefault(); run(f.w.value.trim()); });
  const w = arg || wallet.state()?.address;
  if (w) run(w);
  const off = wallet.onChange(() => { const d = $('#qclaim'); if (d && f.w.value.trim()) run(f.w.value.trim()); });
  cleanup.push(off);
}

/* ───────────── signed launches: a post-quantum key behind a launch, and its deployer record (api/social.mjs) ───────────── */
async function loadDeployer(c) {
  const box = $('#deployer');
  if (!box) return;
  const d = await api(`/api/coins/${c.mint}/deployer`).catch(() => null);
  if (!box.isConnected) return;
  const w = wallet.state()?.address, isLauncher = w && w === c.launcher;
  if (d?.signed) {
    const s = d.signed;
    box.innerHTML = `<h2>${PQ_ICON} Deployer</h2>
      <p>Launched by a Quantum ID: the launcher's post-quantum key signed this launch on Edgenet.</p>
      <div class="prows">
        ${row('Quantum ID', `<a class="mono" href="/deployer/${esc(s.address)}">${esc(short(s.address))}</a>`)}
        ${row('Signed launches', `<a href="/deployer/${esc(s.address)}">${num(d.launches)}${d.wallets > 1 ? ` from ${num(d.wallets)} wallets` : ''}</a>`)}
        ${row('Signed', s.tx ? `${ext(s.txUrl, `block ${num(s.slot)}`)} · ${ago(s.at)}` : 'recording…')}
      </div>
      ${s.tx ? '<div class="cta left"><button class="btn ghost" id="depverify">Verify it yourself</button></div><div class="verify" id="v-dep" hidden></div>' : ''}`;
    $('#depverify')?.addEventListener('click', () => verifyDeployer(c, s));
    if (!s.tx) { const t = setTimeout(() => location.pathname === `/coin/${c.mint}` && loadDeployer(c), 5000); cleanup.push(() => clearTimeout(t)); }
    return;
  }
  if (!isLauncher) { box.remove(); return; }
  const id = await api(`/api/pq/id?wallet=${w}`).catch(() => ({}));
  const k = qid.local(w), ready = k && id.linked?.address === k.addressB58;
  box.innerHTML = `<h2>${PQ_ICON} Deployer</h2>
    <p>Sign this launch with your Quantum ID: your post-quantum key records on Edgenet that you launched it, and every launch you sign builds one deployer record, across wallets.</p>
    ${ready ? '<div class="cta left"><button class="btn" id="depsign">Sign this launch</button></div><p class="muted small" id="depmsg">No wallet prompt: your Quantum ID key signs it in this browser.</p>' : `<div class="cta left"><a class="btn ghost" href="/id">${id.linked ? 'Open your Quantum ID in this browser' : 'Create a Quantum ID'}</a></div>`}`;
  const sign = async () => {
    const b = $('#depsign'); if (b) b.disabled = true;
    try {
      await qid.act(api, w, PAINTER(), { kind: 'pqlaunch', mint: c.mint }, (m) => m.includes(c.mint) && m.includes(`deployer: ${w}`) && m.includes(`launch tx: ${c.proof.launchTx}`));
      sessionStorage.removeItem(`pqsign:${c.mint}`);
      toast('Launch signed. Recording on Edgenet…');
      setTimeout(() => location.pathname === `/coin/${c.mint}` && loadDeployer(c), 2500);
    } catch (e) { const m = $('#depmsg'); if (m) m.textContent = e.message; if (b) b.disabled = false; }
  };
  $('#depsign')?.addEventListener('click', sign);
  // asked for on the launch form: signed as soon as the launch is live
  if (ready && sessionStorage.getItem(`pqsign:${c.mint}`) && c.proof.launchTx) sign();
}
/** The signed launch, and the Quantum ID link that ties its key to the launching wallet, both checked in the browser. */
async function verifyDeployer(c, s) {
  const out = $('#v-dep'), btn = $('#depverify');
  await verifyRecord(out, btn, s.tx, s.memo, s.address, (v) => {
    const f = parseRecord(v.text);
    return [[f.token === `$${c.symbol} ${c.mint}` && f['launch tx'] === c.proof.launchTx, "It names this token and its launch transaction on Solana"],
      [f.deployer === c.launcher, `It names the wallet that launched it (${short(c.launcher)})`]];
  });
  const ul = $('#v-dep ul');
  if (!ul) return;
  try {
    const d = await api(`/api/deployer/${s.address}`);
    const link = d.wallets.find((x) => x.wallet === c.launcher);
    if (!link) { ul.insertAdjacentHTML('beforeend', checkLi([false, 'The launching wallet linked this key as its Quantum ID'])); return; }
    const v = await verifyTx(link.tx);
    const lines = v.text.split('\n'), sig = (lines.pop() || '').replace('wallet signature: ', '');
    let ok = false; try { ok = ed25519.verify(bs58.decode(sig), new TextEncoder().encode(lines.join('\n')), bs58.decode(c.launcher)); } catch {}
    const f = parseRecord(lines.join('\n'));
    ul.insertAdjacentHTML('beforeend', checkLi([ok && f.wallet === c.launcher && f['edgenet key'] === s.address && v.sigs.some((x) => x.signer === s.address && x.valid),
      `The launching wallet itself linked this key as its Quantum ID (ed25519 + ML-DSA-44, Edgenet block ${num(v.slot)})`]));
  } catch (e) { ul.insertAdjacentHTML('beforeend', checkLi([null, `The Quantum ID link could not be read (${e.message})`])); }
}
function deployerPage() {
  return `<main class="wrap docs deppage">
    <div class="pixels small" aria-hidden="true"></div>
    <h1>Deployer.</h1>
    <p class="sub center">Every launch signed by one post-quantum key, from any wallet it is linked to. A record a fresh wallet cannot fake.</p>
    <div id="depout"><p class="muted center">Loading…</p></div>
  </main>`;
}
async function loadDeployerPage(address) {
  const out = $('#depout');
  let d;
  try { d = await api(`/api/deployer/${encodeURIComponent(address || '')}`); } catch (e) { out.innerHTML = `<p class="bad center">${esc(e.message)}</p>`; return; }
  if (!out.isConnected) return;
  out.innerHTML = `<article class="panel">
      <span class="pill painted">${PQ_ICON} Quantum ID</span>
      <div class="prows">
        ${row('Post-quantum key', `<span class="mono" title="${esc(d.address)}">${esc(short(d.address))}</span>`)}
        ${row('Signature', 'ML-DSA-44 · post-quantum')}
        ${row('Signed launches', num(d.launches.length))}
        ${row('Linked wallets', num(d.wallets.length))}
        ${d.since ? row('Since', new Date(d.since).toLocaleDateString('en-GB', { dateStyle: 'medium' })) : ''}
      </div>
    </article>
    <article class="panel"><h2>Signed launches</h2>
      ${d.launches.length ? `<div class="twin-list">${d.launches.map((x) => `<div class="lrow"><a href="/coin/${esc(x.mint)}"><b>$${esc(x.symbol)}</b> <span class="muted">${esc(x.name)}</span></a><span class="mono muted">${esc(short(x.wallet))}</span><span>${x.tx ? ext(x.txUrl, ago(x.liveAt)) : 'recording…'}</span></div>`).join('')}</div>` : '<p class="muted center">No signed launches yet.</p>'}
    </article>
    <article class="panel"><h2>Wallets</h2>
      <div class="twin-list">${d.wallets.map((x) => `<div class="lrow"><span class="mono">${esc(short(x.wallet))}</span><span class="muted">linked ${ago(x.at)}</span><span>${ext(x.txUrl, 'Edgenet')}</span></div>`).join('')}</div>
    </article>`;
}

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
/** Checks a member-signed record in the browser: both ML-DSA-44 signatures, who signed, and the content. */
async function verifyRecord(out, btn, tx, memo, address, extra = () => []) {
  out.hidden = false; btn.disabled = true;
  out.innerHTML = '<p class="muted">Fetching it from edgenet.solana.com and checking both signatures in your browser…</p>';
  try {
    const v = await verifyTx(tx);
    const [payer, member] = v.sigs;
    const checks = [
      [v.landedOk, `Found on Edgenet in block ${num(v.slot)}, fetched from Edgenet's own RPC, not from this site`],
      [member?.valid && member?.addressMatches && member?.signer === address, `Signed by the member's own ML-DSA-44 key ${short(address)}`],
      [payer?.valid && payer?.signer === PAINTER(), `Co-signed by the Edgenet painter, which paid the fee`],
      [v.text === memo, 'The signed memo is exactly what is shown'],
      ...extra(v),
      ...(await logChecks(tx, v)),
    ];
    const ok = checks.every(([x]) => x !== false);
    out.innerHTML = `<p class="${ok ? 'ok' : 'bad'}"><b>${ok ? 'Post-quantum signatures valid.' : 'This record did not check out.'}</b></p><ul>${checks.map(checkLi).join('')}</ul>`;
  } catch (e) { out.innerHTML = `<p class="bad">Could not check it: ${esc(e.message)}</p>`; } finally { btn.disabled = false; }
}

/* ───────────── community: canvas, guestbook, announcements, the launcher's signature ───────────── */
const PALETTE = ['⬛', '⬜', '🟥', '🟧', '🟨', '🟩', '🟦', '🟪', '🟫'];
async function loadCommunity(c) {
  const box = $('#community');
  if (!box) return;
  let d;
  try { d = await api(`/api/coins/${c.mint}/community`); } catch { return; }
  if (!box.isConnected) return;
  const w = wallet.state()?.address;
  const isLauncher = w && w === d.launcher;
  const needId = (what) => `<p class="muted small center">${w ? `<a href="/id">Create your Quantum ID</a> to ${what}.` : `Connect your wallet and create a <a href="/id">Quantum ID</a> to ${what}.`}</p>`;
  const hasId = w && qid.local(w);
  const entry = (p, body) => `<div class="entry" data-pid="${p.id}">
      <div class="who"><span class="mono">${short(p.wallet)}</span><span class="qbadge" title="Signed with this member's own post-quantum key">Quantum ID</span>${p.holding ? `<small>holds ${esc(p.holding)}</small>` : ''}<small class="t">${p.status === 'done' ? ago(p.at) : 'recording…'}</small></div>
      ${body}
      <div class="links">${p.tx ? `${ext(p.txUrl, 'Edgenet')} · <button class="linkbtn" data-vp="${p.id}">verify</button>` : ''}</div>
      <div class="verify" id="vp-${p.id}" hidden></div>
    </div>`;
  const all = [...d.guestbook, ...d.announcements, ...d.canvasEdits, ...(d.artsig ? [d.artsig] : [])];
  box.innerHTML = `<h2 class="pq-title">Community</h2>
    <p class="sub center">Signed by holders with their own post-quantum keys and recorded on Edgenet.</p>
    ${d.announcements.length || isLauncher ? `<article class="panel ann"><h2>From the launcher</h2>
      ${d.announcements.map((p) => entry(p, `<p class="msg">${esc(p.text)}</p>`)).join('') || '<p class="muted center">No announcements yet.</p>'}
      ${isLauncher ? (hasId ? `<form class="post" id="annf"><textarea name="text" maxlength="${d.limits.announcementChars}" rows="2" placeholder="Post an update to your holders, signed with your Quantum ID"></textarea><div class="row"><small class="muted" id="annmsg"></small><button class="btn">Post announcement</button></div></form>` : needId('post announcements')) : ''}
    </article>` : ''}
    <div class="pq-cols">
      <article class="panel canv">
        <h2>Canvas</h2>
        <p>Holders repaint this token's block, up to ${d.limits.maxPixels} pixels at a time. Every edit is a signed Edgenet transaction.</p>
        <div class="canvas-wrap"><div id="canvas"></div></div>
        <div class="palette" id="pal">${PALETTE.map((ch, i) => `<button type="button" data-c="${i}" class="${i === 1 ? 'on' : ''}" style="background:${COLORS[ch]}" aria-label="colour ${i}"></button>`).join('')}</div>
        <div class="row"><small class="muted" id="cvmsg">${num(d.canvas?.edits || 0)} edit${d.canvas?.edits === 1 ? '' : 's'} by ${num(d.canvas?.painters || 0)} holder${d.canvas?.painters === 1 ? '' : 's'}</small><span${hasId ? '' : ' hidden'}><button class="btn ghost" id="cvclear" hidden>Clear</button> <button class="btn" id="cvgo" disabled>Paint</button></span></div>
        ${hasId ? '' : needId('paint the canvas')}
      </article>
      <article class="panel gb">
        <h2>Guestbook</h2>
        <p>Holders sign a message here with their Quantum ID, recorded on Edgenet with their balance at the time.</p>
        ${hasId ? `<form class="post" id="gbf"><textarea name="text" maxlength="${d.limits.guestbookChars}" rows="2" placeholder="gm from a post-quantum holder"></textarea><div class="row"><small class="muted" id="gbmsg"></small><button class="btn">Sign the guestbook</button></div></form>` : needId('sign the guestbook')}
        <div class="entries">${d.guestbook.map((p) => entry(p, `<p class="msg">${esc(p.text)}</p>`)).join('') || '<p class="muted center">No messages yet. Be the first.</p>'}</div>
      </article>
    </div>`;

  // the launcher's signature on the artwork: a row in the block panel, or the button to sign it
  const prows = $('.c-block .prows');
  if (!box.dataset.once) { box.dataset.once = '1'; cleanup.push(wallet.onChange(() => loadCommunity(c))); window.addEventListener('pointerup', () => { box.dataset.down = ''; }); }
  if (prows && d.artsig && !prows.textContent.includes('Signed by launcher')) prows.insertAdjacentHTML('beforeend', row('Signed by launcher', `${d.artsig.tx ? ext(d.artsig.txUrl, 'on Edgenet') : 'recording…'}`));
  else if (prows && isLauncher && !d.artsig && !$('#artsig')) prows.insertAdjacentHTML('afterend', `<div class="cta"><button class="btn ghost" id="artsig">${hasId ? 'Sign your artwork' : 'Create a Quantum ID to sign your artwork'}</button></div>`);
  $('#artsig')?.addEventListener('click', async (e) => {
    if (!hasId) { go('/id'); return; }
    e.target.disabled = true;
    try { await qid.act(api, w, PAINTER(), { kind: 'artsig', mint: c.mint }, (m) => m.includes(c.mint)); toast('Artwork signed. Recording on Edgenet…'); e.target.remove(); setTimeout(() => loadCommunity(c), 5000); }
    catch (err) { toast(err.message); e.target.disabled = false; }
  });

  for (const b of $$('[data-vp]', box.parentElement)) b.onclick = () => {
    const p = all.find((x) => String(x.id) === b.dataset.vp);
    verifyRecord($(`#vp-${p.id}`), b, p.tx, p.memo, p.address);
  };

  const submitForm = (id, kind, msgEl) => $(id)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target, text = f.text.value.trim(), btn = f.querySelector('button');
    if (!text) return;
    btn.disabled = true; $(msgEl).textContent = 'Signing with your Quantum ID…';
    try {
      await qid.act(api, w, PAINTER(), { kind, mint: c.mint, text }, (m) => m.includes(`message: `));
      f.text.value = ''; $(msgEl).textContent = 'Signed. Recording on Edgenet…';
      setTimeout(() => loadCommunity(c), 1500);
    } catch (err) { $(msgEl).textContent = err.message; btn.disabled = false; }
  });
  submitForm('#gbf', 'guestbook', '#gbmsg');
  submitForm('#annf', 'announcement', '#annmsg');

  // canvas editor: pick a colour, click or drag over the block; pending pixels are outlined until signed
  const base = d.canvas?.rows || c.paint.grid;
  const cols = [...base[0]].filter((ch) => COLORS[ch]).length;
  const pending = new Map();
  let colour = 1;
  const cv = $('#canvas');
  const redraw = () => {
    cv.innerHTML = gridHtml(base, { cls: 'edit' });
    for (const [k, ci] of pending) { const [x, y] = k.split('.').map(Number); const i = cv.querySelectorAll('i')[y * cols + x]; if (i) { i.style.background = COLORS[PALETTE[ci]]; i.classList.add('pend'); } }
    $('#cvgo').disabled = !pending.size || !hasId;
    $('#cvgo').textContent = pending.size ? `Sign and paint ${pending.size} pixel${pending.size === 1 ? '' : 's'}` : 'Paint';
    $('#cvclear').hidden = !pending.size;
  };
  const paintAt = (t) => {
    if (!hasId || t.tagName !== 'I') return;
    const idx = [...t.parentElement.children].indexOf(t), x = idx % cols, y = Math.floor(idx / cols);
    const k = `${x}.${y}`;
    if (!pending.has(k) && pending.size >= d.limits.maxPixels) { $('#cvmsg').textContent = `At most ${d.limits.maxPixels} pixels at a time`; return; }
    pending.set(k, colour); t.style.background = COLORS[PALETTE[colour]]; t.classList.add('pend');
    $('#cvgo').disabled = false; $('#cvgo').textContent = `Sign and paint ${pending.size} pixel${pending.size === 1 ? '' : 's'}`; $('#cvclear').hidden = false;
  };
  redraw();
  cv.addEventListener('pointerdown', (e) => { box.dataset.down = '1'; paintAt(e.target); });
  cv.addEventListener('pointerover', (e) => { if (box.dataset.down) paintAt(e.target); });
  $('#pal').onclick = (e) => { const b = e.target.closest('[data-c]'); if (!b) return; colour = Number(b.dataset.c); $$('#pal button').forEach((x) => x.classList.toggle('on', x === b)); };
  $('#cvclear').onclick = () => { pending.clear(); redraw(); };
  $('#cvgo').onclick = async () => {
    const btn = $('#cvgo'); btn.disabled = true; $('#cvmsg').textContent = 'Signing with your Quantum ID…';
    const pixels = [...pending].map(([k, ci]) => [...k.split('.').map(Number), ci]);
    try {
      await qid.act(api, w, PAINTER(), { kind: 'canvas', mint: c.mint, pixels }, (m) => m.includes('pixels: '));
      pending.clear(); $('#cvmsg').textContent = 'Painted. Recording on Edgenet…';
      setTimeout(() => loadCommunity(c), 1500);
    } catch (err) { $('#cvmsg').textContent = err.message; btn.disabled = false; }
  };
}
