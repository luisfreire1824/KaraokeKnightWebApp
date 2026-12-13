// Karaoke Knight round simulator.
// Plays real rounds on the live site with REAL iTunes results, but fakes Firebase
// so no games or group history get written. Writes sim-results/report.md + results.json.
//
// Env:
//   KK_URL       site to test (default: live GitHub Pages site)
//   KK_GENRES    comma list to limit genres (default: all)
//   KK_PAUSE_MS  pause between genres so iTunes doesn't rate-limit (default 40000)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const URL_ = process.env.KK_URL || 'https://luisfreire1824.github.io/KaraokeKnightWebApp/';
const PAUSE = parseInt(process.env.KK_PAUSE_MS || '75000', 10);
const RETRY_WAIT = parseInt(process.env.KK_RETRY_MS || '150000', 10);
const GENRE_FILE = path.join(__dirname, 'sim-genres.txt');
const ONLY = (process.env.KK_GENRES || (fs.existsSync(GENRE_FILE) ? fs.readFileSync(GENRE_FILE, 'utf8') : '')).split(/[,\n]/).map(s => s.trim()).filter(Boolean);
const OUT = path.join(__dirname, '..', 'sim-results');
fs.mkdirSync(OUT, { recursive: true });

// Genre lists come straight from the app source so the test never drifts
const src = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const GENRES = Function('return (' + src.match(/const GENRES = (\{[\s\S]*?\n\});/)[1] + ')')();
const BILINGUAL = Function('return (' + src.match(/const BILINGUAL_GENRES = new Set\((\[[^\]]*\])\)/)[1] + ')')();

const FS_MOCK = `
const store = {}; const listeners = {};
export function getFirestore(){ return {}; }
export function doc(db, col, id){ return { path: col + '/' + id, id }; }
export function collection(db, col){ return { col }; }
export function onSnapshot(ref, cb){ (listeners[ref.path] ||= []).push(cb); return () => {}; }
export async function setDoc(ref, data){ store[ref.path] = data;
  const snap = { exists: () => true, data: () => data, id: ref.id };
  setTimeout(() => (listeners[ref.path]||[]).forEach(cb => cb(snap)), 30); }
export async function getDoc(ref){ const d = store[ref.path]; return { exists: () => !!d, data: () => d, id: ref.id }; }
export async function getDocs(){ return { docs: [], empty: true, forEach(){}, size: 0 }; }
export async function addDoc(){ return { id: 'x' }; }
export async function deleteDoc(){}
export function query(c, ...w){ return { ...c, w }; }
export function where(f, op, v){ return { f, op, v }; }
`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function openGame(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const page = await ctx.newPage();
  const itunes = { ok: 0, failed: 0 };
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', r => {
    if (r.url().includes('itunes.apple.com')) r.status() === 200 ? itunes.ok++ : itunes.failed++;
  });
  page.on('requestfailed', r => { if (r.url().includes('itunes.apple.com')) itunes.failed++; });
  if (process.env.KK_LOCAL_MOCK) {
    // Offline dry run only: serve the local index.html and fake iTunes answers
    const M = require(process.env.KK_LOCAL_MOCK);
    await ctx.route('https://kk.test/**', r => r.fulfill({ body: src, contentType: 'text/html' }));
    await ctx.route('https://itunes.apple.com/**', r => r.fulfill({ body: JSON.stringify(M.itunes(r.request().url())), contentType: 'application/json', headers: { 'access-control-allow-origin': '*' } }));
    await ctx.route('https://fonts.googleapis.com/**', r => r.abort());
  }
  await ctx.route('**/firebasejs/**', route => {
    const u = route.request().url();
    const body = u.includes('firebase-app.js') ? 'export function initializeApp(){ return {}; }' : FS_MOCK;
    route.fulfill({ body, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' } });
  });
  await page.goto(URL_ + (URL_.includes('?') ? '&' : '?') + 'sim=' + Date.now());
  await page.waitForSelector('.genre-chip', { timeout: 30000 });
  return { ctx, page, itunes, errors };
}

async function start(page, players, genres, rounds, lang) {
  await page.evaluate(({ players, rounds }) => {
    const wrap = document.getElementById('player-inputs');
    while (wrap.querySelectorAll('.text-input').length < players.length) window.addPlayer();
    [...wrap.querySelectorAll('.text-input')].forEach((el, i) => el.value = players[i] || '');
    document.getElementById('rounds-display').textContent = String(rounds);
  }, { players, rounds });
  await page.click(`#lang-seg .seg-btn[data-lang="${lang}"]`);
  await page.evaluate(() => window.selectNoneGenres());
  for (const g of genres) await page.evaluate(g => document.querySelector(`.genre-chip[data-genre="${g}"]`).click(), g);
  await page.evaluate(() => window.startGame());
  await page.waitForSelector('.sticky-genre-name', { timeout: 120000 });
}

const cards = page => page.$$eval('.song-card', els => els.map(e => ({
  title: e.querySelector('.song-title')?.innerText || '',
  artist: e.querySelector('.song-artist')?.innerText || '',
  year: e.querySelector('.song-year')?.innerText || '',
})));

async function poolForGenre(browser, genre, lang) {
  const { ctx, page, itunes, errors } = await openGame(browser);
  try {
    await start(page, ['Luis', 'Bibi'], [genre], 1, lang);
    // Keep tapping "Show more" until the genre runs out
    for (let i = 0; i < 40; i++) {
      const disabled = await page.$eval('.show-more-btn', b => b.disabled).catch(() => true);
      if (disabled) break;
      const before = (await cards(page)).length;
      await page.evaluate(() => window.showMore());
      await page.waitForTimeout(300);
      if ((await cards(page)).length === before) break;
    }
    const songs = await cards(page);
    return { genre, lang, songs, itunes, errors };
  } catch (e) {
    return { genre, lang, songs: [], itunes, errors: [...errors, String(e.message || e)] };
  } finally { await ctx.close(); }
}

// One bad page load (site or network hiccup) shouldn't kill the whole run
async function safePool(browser, genre, lang) {
  try { return await poolForGenre(browser, genre, lang); }
  catch (e) { return { genre, lang, songs: [], itunes: { ok: 0, failed: 0 }, errors: ['could not open the site: ' + String(e.message || e).split('\n')[0]] }; }
}

async function duetSim(browser, players) {
  const { ctx, page, itunes, errors } = await openGame(browser);
  const rounds = [];
  try {
    await start(page, players, ['Duets'], 2, 'EN');
    for (let r = 1; r <= 2; r++) {
      await page.waitForSelector('.duet-banner', { timeout: 120000 });
      const banner = await page.$eval('.duet-banner', b => b.innerText);
      const pairs = [...banner.matchAll(/(?:Pair \d+\s+)?([A-Za-z]+) & ([A-Za-z]+)/g)].map(m => [m[1], m[2]]);
      const counts = {}; pairs.flat().forEach(p => counts[p] = (counts[p] || 0) + 1);
      const double = Object.keys(counts).find(k => counts[k] === 2) || null;
      const shown = await cards(page);
      for (const pair of pairs) {
        const picker = pair.find(p => p !== double);
        await page.evaluate(p => window.switchActivePlayer(p), picker);
        await page.waitForTimeout(100);
        const free = await page.$$eval('.song-card', els => els.map((e, i) => e.classList.contains('disabled') ? -1 : i).filter(i => i >= 0));
        if (!free.length) { await page.evaluate(() => window.showMore()); await page.waitForTimeout(500); }
        const free2 = await page.$$eval('.song-card', els => els.map((e, i) => e.classList.contains('disabled') ? -1 : i).filter(i => i >= 0));
        if (!free2.length) throw new Error('No pickable duet songs left for ' + picker);
        await page.evaluate(i => window.pickSong(i), free2[0]);
        await page.waitForTimeout(200);
        await page.evaluate(() => window.dismissHandoff && window.dismissHandoff());
      }
      const everyoneIn = await page.evaluate(() => !document.getElementById('next-btn').disabled);
      await page.evaluate(() => window.nextRound());
      await page.waitForTimeout(600);
      const listed = await page.$$eval('.recap-pick-card, .results-pick', els => els.map(e => e.innerText.replace(/\s+/g, ' ').trim()));
      rounds.push({
        round: r, pairs, double, shown,
        checks: {
          everyonePaired: players.every(p => counts[p] >= 1),
          oneDoubleIfOdd: players.length % 2 ? !!double : !double,
          roundCanAdvance: everyoneIn,
        },
        listed,
      });
      if (r === 1) { await page.click('#next-btn'); }
    }
  } catch (e) { errors.push(String(e.message || e)); }
  finally { await ctx.close(); }
  return { players: players.length, rounds, itunes, errors };
}

function writeReport(pools, duets, done) {
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ url: URL_, when: new Date().toISOString(), pools, duets }, null, 2));

  const md = [];
  md.push(`# Karaoke Knight simulation${done ? '' : ' (in progress, partial)'}`, ``, `Site: ${URL_}  `, `Run: ${new Date().toISOString()}`, ``);
  md.push(`## Songs available per genre`, ``, `| Genre | Lang | Songs | Artists | iTunes ok/failed | Flag |`, `|---|---|---|---|---|---|`);
  for (const p of pools) {
    const artists = new Set(p.songs.map(s => s.artist)).size;
    const flag = p.errors.length ? 'ERROR' : p.itunes.failed > p.itunes.ok ? 'RATE-LIMITED?' : p.songs.length < 12 ? 'THIN' : '';
    md.push(`| ${p.genre} | ${p.lang} | ${p.songs.length} | ${artists} | ${p.itunes.ok}/${p.itunes.failed}${p.retried ? ' (retried)' : ''} | ${flag} |`);
  }
  md.push(``, `## Duets`, ``);
  for (const d of duets) {
    md.push(`### ${d.players} players`);
    for (const r of d.rounds) {
      md.push(`- Round ${r.round}: pairs ${r.pairs.map(p => p.join(' & ')).join(', ')}; sings twice: ${r.double || 'nobody'}; checks ${JSON.stringify(r.checks)}`);
      md.push(`  - listed: ${r.listed.join(' | ')}`);
    }
    if (d.errors.length) md.push(`- errors: ${d.errors.join('; ')}`);
  }
  md.push(``, `## Sample songs`, ``);
  for (const p of pools) {
    md.push(`**${p.genre} (${p.lang})**: ` + p.songs.slice(0, 12).map(s => `${s.title} — ${s.artist}${s.year ? ' (' + s.year + ')' : ''}`).join('; '));
    if (p.errors.length) md.push(`  - errors: ${p.errors.join('; ')}`);
    md.push('');
  }
  fs.writeFileSync(path.join(OUT, 'report.md'), md.join('\n'));
  return md;
}

(async () => {
  const browser = await chromium.launch();
  const runs = [];
  for (const g of GENRES.EN) {
    if (ONLY.length && !ONLY.includes(g)) continue;
    runs.push([g, 'EN']);
    if (BILINGUAL.includes(g)) runs.push([g, 'ES']);
  }
  for (const g of GENRES.ES) if (!ONLY.length || ONLY.includes(g)) runs.push([g, 'ES']);

  const pools = [];
  for (const [i, [g, lang]] of runs.entries()) {
    let res = await safePool(browser, g, lang);
    // iTunes throttles bursts of searches. If a lot failed, cool down and try once more.
    if (res.itunes.failed > res.itunes.ok / 3) {
      console.log(`  ${g} (${lang}): ${res.itunes.failed} searches blocked, cooling down and retrying`);
      await sleep(RETRY_WAIT);
      const retry = await safePool(browser, g, lang);
      retry.retried = true;
      if (retry.itunes.failed <= res.itunes.failed) res = retry;
    }
    pools.push(res);
    console.log(`[${i + 1}/${runs.length}] ${g} (${lang}): ${res.songs.length} songs, ${new Set(res.songs.map(s => s.artist)).size} artists, iTunes ok=${res.itunes.ok} failed=${res.itunes.failed}`);
    writeReport(pools, [], false); // keep partial results if the job times out
    if (i < runs.length - 1) await sleep(PAUSE);
  }

  const duets = [];
  if (!ONLY.length || ONLY.includes('Duets')) {
    for (const n of [3, 5]) {
      await sleep(PAUSE);
      const who = ['Luis', 'Bibi', 'Ana', 'Marco', 'Sofi'].slice(0, n);
      try { duets.push(await duetSim(browser, who)); }
      catch (e) { duets.push({ players: n, rounds: [], itunes: {}, errors: ['could not open the site: ' + (e.message || e)] }); }
    }
  }
  await browser.close();

  const md = writeReport(pools, duets, true);
  console.log('\n' + md.slice(0, 60).join('\n'));
})();
