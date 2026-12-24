import { LiveCapture } from './live.js';
import { inExtension, microphoneReady, tabSound } from './extension.js';
import { languageLabel, LANGUAGES } from './notes.js';
import { VoiceInterpreter, TextInterpreter, VOICE_LANGUAGES, TEXT_LANGUAGES, VOICES, hasVoice, isTyped, nameOf } from './interpret.js';

// The Interpreter screen. Nothing is stored until the user saves the talk to their notes.
//   listen: one speaker, heard and read in the listener's own language
//   talk:   two people, each with their own language, taking turns or with one earbud each
const PAUSE = 2500; // milliseconds without new words that end a line
const LATE = 6000; // a translation still missing after this time will not come
let run = null; // the interpretation going on, or the last one until it is closed
let app = null; // what the page gives: {view, store, toast, explain, needKey, busy, keepAwake, save, changed}

export const interpreting = () => !!run?.running;
export const interpreterFinishing = () => !!run?.finishing;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.filter((c) => c));
  return node;
}
const $ = (selector) => app.view.querySelector(selector);
const canShare = () => !!navigator.mediaDevices?.getDisplayMedia && !/Android|iPhone|iPad/i.test(navigator.userAgent);

const labelOf = (code) => (isTyped(code) ? code.slice(2) : languageLabel(code));
const known = (code) => { try { return new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(code); } catch { return ''; } };

function languageSelect(id, value, onchange) {
  const byName = (a, b) => nameOf(a).localeCompare(nameOf(b));
  const first = ['en', 'hi', 'mr', 'gu', 'bn', 'ta', 'te', 'kn', 'ml', 'pa', 'ur'];
  const options = (codes) => codes.map((code) => el('option', { value: code }, labelOf(code)));
  const typed = el('optgroup', { label: 'Any other language' });
  const select = el('select', { id },
    el('optgroup', { label: 'Often used' }, ...options(first)),
    el('optgroup', { label: 'With a spoken voice' }, ...options(VOICE_LANGUAGES.filter((c) => !first.includes(c)).sort(byName))),
    el('optgroup', { label: 'Mostly text' }, ...options(TEXT_LANGUAGES.filter(known).sort(byName))),
    typed);
  const fill = (code) => typed.replaceChildren(...(isTyped(code) ? [el('option', { value: code }, labelOf(code))] : []), el('option', { value: 'type' }, 'Type a language…'));
  const set = (code) => { fill(code); select.value = code; if (!select.value) select.value = 'en'; };
  set(value);
  let last = select.value;
  select.addEventListener('change', async () => {
    if (select.value === 'type') {
      const name = await askLanguage();
      if (name) set(name); else set(last);
    }
    last = select.value;
    onchange(last);
  });
  return { select, set: (code) => { set(code); last = select.value; } };
}

function askLanguage() {
  const input = el('input', { type: 'text', id: 'typed-language', maxLength: 60, autocomplete: 'off', placeholder: 'For example: Garhwali' });
  const box = el('dialog', { 'aria-labelledby': 'typed-label' }, el('form', { method: 'dialog' },
    el('label', { htmlFor: 'typed-language', id: 'typed-label' }, 'Name of the language'), input,
    el('p', { class: 'soft' }, 'You get text in this language. For rare languages it can contain more mistakes.'),
    el('div', { class: 'row' }, el('button', { value: 'no', class: 'plain', formNoValidate: true }, 'Cancel'), el('button', { value: 'yes' }, 'Use it'))));
  // Enter in the box means yes, not the first button.
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); box.close('yes'); } });
  document.body.append(box);
  box.showModal();
  return new Promise((resolve) => box.addEventListener('close', () => {
    const name = input.value.replace(/[^\p{L}\p{M}\p{N} ()'’-]/gu, '').trim();
    box.remove();
    resolve(box.returnValue === 'yes' && name ? `x:${name}` : '');
  }, { once: true }));
}

// ---------- choosing ----------
function choices() {
  const s = app.store.getSettings();
  const usual = s.lang && s.lang !== 'same' ? s.lang : LANGUAGES.find((l) => l === (navigator.language || 'en').split('-')[0]) || 'en';
  return { mode: 'listen', to: usual, mine: usual, theirs: usual === 'en' ? 'hi' : 'en', source: 'mic', out: 'speaker', voice: 'woman', ...s.interpret };
}
const remember = (changes) => app.store.saveSettings({ interpret: { ...choices(), ...changes } });

function segmented(name, label, value, options, onchange) {
  return el('fieldset', { class: 'segmented' }, el('legend', {}, label),
    el('div', {}, ...options.map(([v, text]) => el('label', {},
      el('input', { type: 'radio', name, value: v, checked: v === value, onchange: () => onchange(v) }), el('span', {}, text)))));
}

function drawSetup() {
  const c = choices();
  const redraw = (changes) => { remember(changes); drawSetup(); };
  const talk = c.mode === 'talk';
  const field = (label, pick) => el('div', { class: 'pick' }, el('label', { htmlFor: pick.select.id }, label), pick.select);
  const chosen = talk ? [c.mine, c.theirs] : [c.to];
  const silent = chosen.filter((code) => !hasVoice(code));
  const sources = [['mic', 'Someone near me'], ...(canShare() || inExtension ? [['computer', inExtension ? 'This Chrome tab' : 'This computer']] : [])];
  app.view.replaceChildren(
    el('h1', {}, 'Interpreter'),
    el('p', { class: 'soft' }, 'Someone speaks in their language. You hear and read it in yours, while they are still speaking.'),
    segmented('interpret-mode', 'What do you need?', c.mode, [['listen', 'Listen to a speaker'], ['talk', 'Talk with someone']], (mode) => redraw({ mode })),
    talk
      ? el('div', { class: 'pair' },
        field('I speak', languageSelect('interpret-mine', c.mine, (mine) => redraw({ mine }))),
        el('button', { class: 'plain swap', 'aria-label': 'Swap the two languages', onclick: () => redraw({ mine: c.theirs, theirs: c.mine }) }, '⇄'),
        field('They speak', languageSelect('interpret-theirs', c.theirs, (theirs) => redraw({ theirs }))))
      : field('Translate into', languageSelect('interpret-to', c.to, (to) => redraw({ to }))),
    talk ? '' : el('p', { class: 'soft' }, 'The speaker can use any language. You do not have to choose it.'),
    talk
      ? segmented('interpret-out', 'How will you listen?', c.out, [['speaker', 'Loudspeaker'], ['buds', 'One earbud each'], ['text', 'Text only']], (out) => redraw({ out }))
      : segmented('interpret-source', 'Where is the speaker?', c.source, sources, (source) => redraw({ source })),
    talk
      ? el('p', { class: 'soft' }, { speaker: 'Take turns: wait until the voice has finished, then answer.', buds: `Left earbud: ${nameOf(c.theirs)}, for the other person. Right earbud: ${nameOf(c.mine)}, for you.`, text: 'The translation is only shown on the screen.' }[c.out])
      : el('p', { class: 'soft' }, c.source === 'computer' ? 'For a Meet, Zoom or YouTube tab. Turn the tab’s own volume down to hear the interpreter better.' : 'Use earphones, so that the voice does not disturb others.'),
    segmented('interpret-voice', 'Voice', c.voice, [['woman', 'Woman'], ['man', 'Man']], (voice) => redraw({ voice })),
    silent.length ? el('p', { class: 'notice' }, `${silent.map(nameOf).join(' and ')}: you get text, a few seconds after each sentence. It is read aloud only if this device has a voice for it.`) : '',
    el('button', { class: 'interpret-go', disabled: talk && c.mine === c.theirs, onclick: (e) => start(e.currentTarget) }, 'Start interpreting'),
    talk && c.mine === c.theirs ? el('p', { class: 'soft' }, 'Choose two different languages.') : '',
    el('p', { class: 'soft' }, 'Tell people that a computer is translating, and ask before you use it with them. It can be wrong: for contracts, medical or legal matters and official meetings, use a professional interpreter as well. No sound is recorded.'));
}

// ---------- running ----------
async function openSource(c) {
  if (c.mode === 'listen' && c.source === 'computer' && (canShare() || inExtension)) return inExtension ? (await tabSound()).stream : LiveCapture.openComputerSound();
  await microphoneReady();
  // Through a loudspeaker the microphone also hears the interpreter: the browser removes that.
  const audio = { echoCancellation: c.mode === 'talk' && c.out === 'speaker', noiseSuppression: false, autoGainControl: true, channelCount: 1 };
  const { micId } = app.store.getSettings();
  if (micId) {
    try { return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: micId } } }); }
    catch (e) { if (e.name !== 'OverconstrainedError' && e.name !== 'NotFoundError') throw e; }
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}

async function start(button) {
  if (interpreting() || app.busy() || app.needKey()) return;
  const c = choices();
  button.disabled = true;
  let stream;
  const opened = await app.floatForWork?.();
  try { stream = await openSource(c); }
  catch (e) { if (opened) app.closeFloat(); app.toast(app.explain(e)); button.disabled = false; return; }
  const talk = c.mode === 'talk';
  const lanes = talk ? [{ lang: c.theirs, pan: c.out === 'buds' ? -1 : 0 }, { lang: c.mine, pan: c.out === 'buds' ? 1 : 0 }] : [{ lang: c.to }];
  run = { c, talk, lanes, stream, lines: [], open: null, interim: '', state: 'connecting', message: '', running: true, paused: false, level: 0, began: Date.now(), speak: !(talk && c.out === 'text') };
  try {
    await begin(run, lanes.every((lane) => hasVoice(lane.lang)));
    app.changed();
    app.keepAwake();
    showInterpreter(app);
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    run.engine?.stop();
    run = null;
    app.changed();
    app.toast(app.explain(e));
    drawSetup();
  }
}

async function begin(session, withVoice) {
  const s = app.store.getSettings();
  const vocabulary = [...new Set(String(s.vocabulary || '').split(/[\n,;]/).map((x) => x.trim()).filter(Boolean))];
  const options = { key: s.key, lanes: session.lanes, speak: session.speak, turns: session.talk && session.c.out === 'speaker', vocabulary };
  const engine = session.engine = withVoice
    ? new VoiceInterpreter({ ...options, voice: VOICES[session.c.voice] })
    : new TextInterpreter({ ...options, soniox: s.liveService === 'soniox' ? s.sonioxKey : '' });
  session.withVoice = withVoice;
  const on = (name, fn) => engine.addEventListener(name, (e) => { if (session.engine === engine) fn(e.detail); });
  on('level', ({ level }) => { const m = $('#interpret-level'); if (m) m.value = Math.min(1, level * 5); });
  on('state', ({ state, message }) => { session.state = state; session.message = message || ''; drawState(); });
  on('original', ({ text, lang }) => heard(session, text, base(lang)));
  on('translation', ({ lane, text }) => translated(session, lane, text));
  on('interim', ({ text }) => { session.interim = text; drawLines(); });
  on('line', ({ original, lane, text, missed }) => {
    session.interim = '';
    session.lines.push({ t: engine.elapsed, original, texts: { [lane]: text }, missed, ready: true });
    drawLines();
  });
  on('trouble', ({ error }) => app.toast(app.explain(error)));
  on('sourceended', () => stop());
  on('failed', ({ error }) => failed(session, error));
  on('ended', () => ended(session));
  await engine.start(session.stream);
}

// Google sometimes puts its own marks between the words, such as "[catch-up>".
const clean = (text) => text.replace(/\s*\[[a-z][a-z _-]*>/gi, '').trim();
const mainLane = (line) => Object.entries(line.texts).filter(([, t]) => t.trim()).sort((a, b) => b[1].length - a[1].length)[0]?.[0];
const mainText = (line) => (mainLane(line) == null ? '' : clean(line.texts[mainLane(line)]));
const base = (code = '') => code.toLowerCase().split('-')[0];
const ENDS = /[.?!।؟۔。！？]["'”’)]?\s*$/;
const sentences = (text) => (text.match(/[.?!।؟۔。！？]+(?=\s|$|[^\d])/g) || []).length;

// A line is what one person says in one language. A change of language starts a new line, but one
// foreign word inside a sentence does not.
function heard(session, text, lang) {
  const now = Date.now();
  const line = session.open;
  if (line && lang && line.lang && lang !== line.lang && !ENDS.test(line.original) && session.odd?.lang !== lang) {
    if (session.odd) line.original += session.odd.text;
    session.odd = { text, lang };
  } else {
    if (session.odd && (session.odd.lang === lang || !line)) { text = session.odd.text + text; lang = session.odd.lang; } else if (session.odd) line.original += session.odd.text;
    session.odd = null;
    if (!line || (lang && line.lang && lang !== line.lang)) addLine(session, text, lang); else line.original += text;
  }
  const open = session.open;
  open.at = now;
  if (open.original.length > 110 && ENDS.test(open.original)) session.open = null;
  waitForMore(session);
}
function addLine(session, original, lang) {
  session.open = { t: session.engine.elapsed, original, lang, texts: {}, at: Date.now() };
  session.lines.push(session.open);
}
function waitForMore(session) {
  clearTimeout(session.pause);
  session.pause = setTimeout(() => closeLine(session), PAUSE);
  clearTimeout(session.late);
  session.late = setTimeout(drawLines, LATE + 200);
  drawLines();
}
function closeLine(session) {
  clearTimeout(session.pause);
  if (session.odd && session.open) session.open.original += session.odd.text;
  session.odd = null;
  session.open = null;
  drawLines();
}

// The translation runs a second or two behind, so it belongs to the oldest line that still misses
// some of its sentences, not simply to the newest one.
function translated(session, lane, text) {
  const target = base(session.lanes[lane].lang);
  const first = session.places?.[lane] ?? 0;
  const from = session.lines.map((line, i) => [line, i]).slice(first).filter(([line]) => !line.lang || line.lang !== target);
  if (!from.length) {
    if (session.lines.length) { const last = session.lines.at(-1); last.texts[lane] = (last.texts[lane] || '') + text; } else { addLine(session, '', ''); session.open.texts[lane] = text; }
    drawLines();
    return;
  }
  let at = 0;
  while (at < from.length - 1) {
    const [line] = from[at];
    const done = line.texts[lane] || '';
    const complete = ENDS.test(done) && sentences(done) >= sentences(line.original);
    if (!complete && Date.now() - line.at < LATE) break;
    at++;
  }
  const [line, index] = from[at];
  (session.places ||= {})[lane] = index;
  line.texts[lane] = (line.texts[lane] || '') + text;
  waitForMore(session);
}

// When Google's interpreter cannot go on (its free limit, for example), text goes on without it.
async function failed(session, error) {
  if (session.changing || !session.running) return;
  if (!session.withVoice || error.kind === 'key') { app.toast(app.explain(error)); session.message = app.explain(error); stop(); return; }
  session.changing = true;
  const old = session.engine;
  closeLine(session);
  session.engine = null;
  await old.stop({ keep: true });
  if (!session.stream.getAudioTracks().some((t) => t.readyState === 'live')) { session.changing = false; ended(session); return; }
  try {
    await begin(session, false);
    session.note = 'The interpreter’s voice is not available now, so the translation continues as text.';
    if (session.paused) session.engine.setPaused(true);
  } catch (e) { app.toast(app.explain(e)); ended(session); }
  session.changing = false;
  drawState();
}

export { stop as stopInterpreter };
function stop() {
  if (!run?.running || run.finishing) return;
  run.finishing = true;
  run.engine?.stop();
  drawState();
  app.changed();
}

function ended(session) {
  if (!session.running) return;
  closeLine(session);
  Object.assign(session, { running: false, finishing: false, state: 'finished', interim: '' });
  session.stream.getTracks().forEach((t) => t.stop());
  app.keepAwake(false);
  app.changed();
  bigText(false);
  if (session === run && $('#interpret-lines')) showInterpreter(app);
}

function drawState() {
  const line = $('#interpret-state');
  if (!line || !run) return;
  const said = {
    connecting: 'Connecting…', listening: 'Listening', speaking: 'Speaking the translation. Please wait…', paused: 'Paused',
    finishing: 'Finishing the last words…', finished: 'Finished', 'no-speech': 'No speech is heard. Move closer to the speaker.', 'no-words': 'Sound is heard, but no words yet. Move closer to the speaker.',
  }[run.finishing ? 'finishing' : run.state] || run.state;
  line.textContent = said;
  line.className = `lane-state ${run.running && run.state === 'listening' ? 'is-live' : ['speaking', 'no-speech', 'no-words'].includes(run.state) ? 'is-warning' : ''}`;
  $('#interpret-note').textContent = run.note || '';
  $('#interpret-note').hidden = !run.note;
}

function drawLines() {
  const list = $('#interpret-lines');
  if (!list || !run) return;
  const lines = [...run.lines, ...(run.interim ? [{ original: run.interim, texts: {}, waiting: true }] : [])];
  const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  list.replaceChildren(...lines.slice(-200).map((line) => {
    const text = mainText(line);
    const original = clean(line.original);
    const open = line === run.open || line.waiting;
    // Already in the listener's language: nothing to translate, so nothing to wait for.
    const own = !run.talk && line.lang && line.lang === base(run.lanes[0].lang);
    const waiting = line.waiting || (run.running && !line.ready && !own && Date.now() - (line.at || 0) < LATE);
    const mine = run.talk && mainLane(line) === '0';
    // No translation means that the speaker already used the listener's language.
    const main = own ? original : text || (waiting ? '…' : original);
    const lang = text ? run.lanes[mainLane(line)].lang : '';
    return el('li', { class: `${mine ? 'mine' : ''} ${open ? 'is-open' : ''}` },
      el('p', { class: 'said', dir: 'auto', ...(lang && !isTyped(lang) ? { lang } : {}) }, main),
      original && main !== original ? el('p', { class: 'heard', dir: 'auto' }, original) : '',
      line.missed ? el('p', { class: 'heard' }, 'Not translated: Google did not answer.') : '');
  }));
  if (!lines.length) list.append(el('li', { class: 'empty soft' }, run.running ? 'The translation appears here as soon as someone speaks.' : 'Nothing was heard.'));
  if (follow) list.scrollTop = list.scrollHeight;
}

// Large words for a projector, or for someone sitting across the table.
function bigText(on = !document.body.classList.contains('interpret-big')) {
  document.body.classList.toggle('interpret-big', on);
  if (on) document.documentElement.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  const b = app?.view.querySelector('#interpret-big');
  if (b) b.textContent = on ? 'Normal text' : 'Big text';
  const list = app?.view.querySelector('#interpret-lines');
  if (list) list.scrollTop = list.scrollHeight;
}
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && document.body.classList.contains('interpret-big')) bigText(false); });

const asText = () => run.lines.map((line) => {
  const text = mainText(line);
  const original = clean(line.original);
  return { t: Math.round(line.t || 0), text: text && original ? `${original} → ${text}` : text || original };
});

function title() {
  return run.talk ? `${nameOf(run.c.mine)} ⇄ ${nameOf(run.c.theirs)}` : `Into ${nameOf(run.c.to)}`;
}

export function showInterpreter(page) {
  app = page;
  if (!run) { drawSetup(); return; }
  const controls = run.running
    ? [el('button', { class: 'plain', id: 'interpret-pause', onclick: (e) => {
      run.paused = !run.paused;
      if (run.paused) closeLine(run);
      run.engine?.setPaused(run.paused);
      e.currentTarget.textContent = run.paused ? 'Continue' : 'Pause';
    } }, run.paused ? 'Continue' : 'Pause'),
    el('button', { class: 'plain', id: 'interpret-voice', 'aria-pressed': String(run.speak), onclick: (e) => {
      run.speak = !run.speak;
      run.engine?.setSpeak(run.speak);
      e.currentTarget.textContent = run.speak ? 'Voice is on' : 'Voice is off';
      e.currentTarget.setAttribute('aria-pressed', String(run.speak));
    } }, run.speak ? 'Voice is on' : 'Voice is off'),
    el('button', { class: 'plain', id: 'interpret-big', onclick: () => bigText() }, 'Big text'),
    el('button', { class: 'danger', id: 'interpret-stop', onclick: stop }, 'Stop')]
    : [el('button', { disabled: !run.lines.length, onclick: async (e) => {
      e.currentTarget.disabled = true;
      const segments = asText();
      const duration = segments.at(-1).t;
      const name = `Interpreter, ${title()}`;
      run = null;
      await app.save({ title: name, segments, duration });
    } }, 'Save to my notes'),
    el('button', { class: 'plain', disabled: !run.lines.length, onclick: async () => {
      try { await navigator.clipboard.writeText(asText().map((s) => s.text).join('\n')); app.toast('Copied.'); }
      catch { app.toast('The browser did not allow copying.'); }
    } }, 'Copy'),
    el('button', { class: 'plain', onclick: () => { run = null; drawSetup(); } }, 'New interpretation')];
  app.view.replaceChildren(
    el('div', { class: 'interpret-head' }, el('h1', {}, title()), el('p', { id: 'interpret-state', role: 'status', class: 'lane-state' })),
    run.running ? el('meter', { id: 'interpret-level', min: 0, max: 1, value: 0, 'aria-label': 'Sound level' }) : '',
    el('p', { id: 'interpret-note', class: 'notice', hidden: true }),
    el('ul', { id: 'interpret-lines', class: 'interpret-lines', 'aria-label': 'Translation', tabIndex: 0 }),
    el('div', { class: 'row interpret-controls' }, ...controls));
  drawState();
  const list = $('#interpret-lines');
  drawLines();
  list.scrollTop = list.scrollHeight;
}
