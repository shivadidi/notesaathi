import * as store from './store.js';
import { LiveCapture, testLive } from './live.js';
import { transcribeFile, transcribeRecording, transcribeYouTube, youtubeId, youtubeInfo, wav } from './import.js';
import { writeNotes, updateLiveNotes, titleOf, transcriptText, clock, LANGUAGES, languageLabel } from './notes.js';
import { checkKey, upload, removeUpload, MODELS, GeminiError, waitReason } from './gemini.js';
import { render } from './markdown.js';
import { toDocx } from './docx.js';
import { CONFIG } from './config.js';

const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');
const LIVE_NOTES_EVERY = 120;
const jobs = new Map(); // noteId -> {status, abort}
const openNotes = new Map(); // one object per note, shared by the screen and running work
let live = null; // the talk being recorded in this tab
let shown = 0; // increases on each screen change, so late results do not draw on the wrong screen

// ---------- helpers ----------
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

let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 4500);
}

function confirmAction(text, yes) {
  const d = $('#ask');
  $('#ask-text').textContent = text;
  $('#ask-yes').textContent = yes;
  d.returnValue = 'no';
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'yes'), { once: true }));
}

function explain(e) {
  if (e instanceof GeminiError) return e.message;
  if (e?.name === 'NotAllowedError') return 'Permission was not given. Allow it in the browser and try again.';
  if (e?.name === 'NotFoundError') return 'No microphone was found.';
  if (e?.name === 'QuotaExceededError') return 'This device is out of storage for the app. Delete old recordings in the Library.';
  return e?.message || 'Something went wrong.';
}

function defaultLanguage() {
  const { lang } = store.getSettings();
  if (lang) return lang;
  const wanted = navigator.language || 'en';
  return LANGUAGES.find((l) => l === wanted) || LANGUAGES.find((l) => l === wanted.split('-')[0]) || 'en';
}

function languageSelect(id, value) {
  const select = el('select', { id });
  for (const code of ['same', ...LANGUAGES]) select.append(el('option', { value: code }, languageLabel(code)));
  select.value = value;
  return select;
}

const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const SOURCE = { mic: 'Live talk', computer: 'Computer sound', file: 'File', youtube: 'YouTube' };

const heldFiles = new Map();

function newNote(source, title) {
  const note = {
    id: crypto.randomUUID(), created: Date.now(), title, source, lang: defaultLanguage(),
    status: 'new', segments: [], partsDone: 0, versions: {}, liveNotes: '', duration: 0, error: '',
    focus: store.getSettings().focus, // keep only the main speaker
  };
  openNotes.set(note.id, note);
  return note;
}

// ---------- work that continues while you move between screens ----------
function setStatus(id, status) {
  const job = jobs.get(id);
  if (job) job.status = status;
  const line = $(`[data-job="${id}"]`);
  if (line) line.textContent = status;
}

const refresh = (id) => { if (location.hash === `#note-${id}`) showNote(id); };

async function runJob(note, work) {
  if (jobs.has(note.id)) return;
  const abort = new AbortController();
  jobs.set(note.id, { status: 'Starting…', abort });
  note.error = '';
  note.waitOnline = false;
  refresh(note.id);
  try { await work(abort.signal, (s) => setStatus(note.id, s)); }
  catch (e) {
    if (!abort.signal.aborted) console.error(e.kind || e.name, e.detail || e.message);
    note.waitOnline = !abort.signal.aborted && (e.kind === 'offline' || !navigator.onLine);
    note.error = abort.signal.aborted ? 'Stopped. What was finished is saved.'
      : note.waitOnline ? 'No internet. Everything is saved, and NoteSaathi will continue by itself when the internet is back.' : explain(e);
  }
  jobs.delete(note.id);
  if (!note.deleted) await store.putNote(note);
  refresh(note.id);
}

async function writeInto(note, signal, onStatus) {
  if (!note.segments.length) throw new GeminiError('other', 'No speech was found, so there is nothing to write notes from.');
  const label = `Writing notes in ${note.lang === 'same' ? 'the speaker’s language' : languageLabel(note.lang)}`;
  onStatus(`${label}…`);
  const { lang } = note;
  const { text, model, complete } = await writeNotes({
    key: store.getSettings().key, segments: note.segments, lang, focus: !!note.focus, signal, end: note.duration || 0,
    saved: note.draft?.lang === lang && note.draft.count === note.segments.length ? note.draft.parts : [],
    onSaved: async (parts) => { note.draft = { lang, count: note.segments.length, parts }; if (!note.deleted) await store.putNote(note); },
    onWait: (s, e) => onStatus(`${label}. ${waitReason(e)}, trying again in ${s} seconds…`),
    onProgress: (i, n) => onStatus(`${label}, step ${i} of ${n}…`),
  });
  note.draft = null;
  if (!text) throw new GeminiError('other', 'Google returned empty notes. Try again.');
  note.versions[lang] = { md: text, model, complete, edited: false };
  if (!note.renamed) note.title = titleOf(text) || note.title;
  note.status = 'ready';
}

async function transcribeInto(note, signal, onStatus) {
  const onPart = async (i, segments) => {
    note.segments.push(...segments);
    note.partsDone = i + 1;
    if (!note.deleted) await store.putNote(note);
  };
  const common = { key: store.getSettings().key, done: note.partsDone, focus: !!note.focus, signal, onStatus, onPart };
  if (note.source.type === 'youtube') {
    await transcribeYouTube({ ...common, id: note.source.id, seconds: note.duration });
  } else {
    let blobs = await store.getAudioParts(note.id).catch(() => []);
    if (!blobs.length && heldFiles.has(note.id)) blobs = [heldFiles.get(note.id)];
    if (!blobs.length) {
      throw new GeminiError('other', note.source.type === 'file'
        ? 'This file was too large to keep a copy on this device. Add the file again to continue.'
        : 'The recording is no longer on this device.');
    }
    if (note.source.type === 'file') {
      await transcribeFile({ ...common, blob: blobs[0], name: note.source.name, onLength: (s) => { if (s) note.duration = s; } });
    }
    else await transcribeRecording({ ...common, blobs, duration: note.duration });
  }
  note.status = 'transcribed';
  note.backup = null;
  note.lostAudio = false;
  if (note.deleted) return;
  await store.putNote(note);
  if (note.source.type === 'file') { heldFiles.delete(note.id); await store.deleteAudio(note.id); } // the original is still where it came from
}

const processNote = (note) => runJob(note, async (signal, onStatus) => {
  if (note.status === 'new') await transcribeInto(note, signal, onStatus);
  await writeInto(note, signal, onStatus);
});

// The old transcript is kept until the new one is complete.
// When "transcribe again" stops part way, the parts already done are kept and Continue
// finishes the job; the old transcript stays in note.backup until the new one is complete.
// With nothing done yet, the old transcript is simply put back.
function settleRedo(note) {
  if (!note.backup) return;
  if (note.partsDone > 0) { note.status = 'new'; return; }
  Object.assign(note, { segments: note.backup, status: note.versions[note.lang] ? 'ready' : 'transcribed', partsDone: 0, backup: null });
}
const transcribeAgain = (note) => runJob(note, async (signal, onStatus) => {
  Object.assign(note, { backup: note.segments.length ? note.segments : note.backup || null, segments: [], partsDone: 0, status: 'new' });
  try { await transcribeInto(note, signal, onStatus); }
  catch (e) { settleRedo(note); throw e; }
  await writeInto(note, signal, onStatus);
});

// ---------- New ----------
function needKey() {
  if (store.getSettings().key) return false;
  toast('Add your free Gemini key first.');
  location.hash = '#settings';
  return true;
}

function showNew() {
  const canShare = !!navigator.mediaDevices?.getDisplayMedia && !/Android|iPhone|iPad/i.test(navigator.userAgent);
  const lang = languageSelect('lang', defaultLanguage());
  lang.addEventListener('change', () => store.saveSettings({ lang: lang.value }));
  const picker = el('input', { type: 'file', accept: 'audio/*,video/*,.m4a,.mp3,.wav,.ogg,.opus,.aac,.flac', hidden: true, onchange: () => picker.files[0] && addFile(picker.files[0]) });
  const link = el('input', { type: 'text', inputMode: 'url', id: 'yt', placeholder: 'https://youtu.be/…', autocomplete: 'off', 'aria-label': 'YouTube link' });
  const source = (title, text, ...actions) => el('li', {}, el('div', {}, el('h2', {}, title), el('p', { class: 'soft' }, text)), ...actions);

  view.replaceChildren(
    el('h1', {}, 'Take notes from…'),
    store.getSettings().key ? '' : el('div', { class: 'notice' }, el('p', {}, 'One-time setup: the app needs your own free Gemini key. ', el('a', { href: '#settings' }, 'Add it in Settings'))),
    live ? el('div', { class: 'notice' }, el('p', {}, 'A talk is being recorded. ', el('a', { href: '#live' }, 'Go back to it'))) : '',
    el('label', { htmlFor: 'lang' }, 'Write my notes in'), lang,
    el('p', { class: 'soft' }, 'The speaker can use any language, or mix several.'),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', id: 'focus', checked: store.getSettings().focus, onchange: (e) => store.saveSettings({ focus: e.target.checked }) }),
      el('span', {}, el('strong', {}, 'Only the main speaker. '), 'Leaves out background noise, other people chatting, a TV or announcements. Turn off for a meeting or panel with several speakers, or to keep questions from the audience.')),
    el('ul', { class: 'sources' },
      source('A person speaking', 'Class, demo or training in the room. Keep the screen on.', el('button', { onclick: () => startLive('mic') }, 'Listen')),
      source('Computer sound', canShare ? 'Zoom, Meet, Teams or any playing video. Choose a tab or screen and turn on its audio.' : 'Works in Chrome or Edge on a laptop. Phones do not allow it.', el('button', { disabled: !canShare, onclick: () => startLive('computer') }, 'Share')),
      source('A recording', 'Audio or video file, including your phone’s voice recordings.', el('button', { onclick: () => picker.click() }, 'Choose file'), picker),
      source('A YouTube video', 'Public videos only.', el('form', { class: 'wide row grow', onsubmit: (e) => { e.preventDefault(); addYouTube(link.value); } }, link, el('button', {}, 'Make notes')))),
    el('p', { class: 'soft' }, 'Ask before you record people. On the free plan Google may use what you send to improve its products, so keep confidential talks out of it.'),
  );
}

async function addFile(file) {
  if (needKey()) return;
  const note = newNote({ type: 'file', name: file.name }, file.name.replace(/\.[^.]+$/, ''));
  try {
    await store.putNote(note);
    // A copy lets the work continue after a reload. A very large file may not fit in the
    // browser's storage; then it is used from memory while this page stays open.
    await store.addAudio(note.id, 0, 0, file).catch(() => heldFiles.set(note.id, file));
  } catch (e) {
    openNotes.delete(note.id);
    await store.deleteNote(note.id).catch(() => {});
    toast(explain(e));
    return;
  }
  processNote(note);
  location.hash = `#note-${note.id}`;
}

async function addYouTube(text) {
  const id = youtubeId(text);
  if (!id) { toast('That is not a YouTube video link. For other sites, play the video and use Computer sound.'); return; }
  if (needKey()) return;
  const note = newNote({ type: 'youtube', id }, 'YouTube video');
  note.autoStart = true; // the note screen starts the work once its player can report the length
  await store.putNote(note);
  location.hash = `#note-${note.id}`;
}

const startYouTube = (note, frame) => runJob(note, async (signal, onStatus) => {
  onStatus('Checking the video…');
  const info = await youtubeInfo(frame);
  note.duration = info.seconds || 0;
  if (info.title && !note.renamed) {
    note.title = info.title;
    if (location.hash === `#note-${note.id}`) $('h1', view).textContent = note.title;
  }
  await store.putNote(note);
  await transcribeInto(note, signal, onStatus);
  await writeInto(note, signal, onStatus);
});

// ---------- Live ----------
async function startLive(type) {
  if (live) { location.hash = '#live'; return; }
  if (needKey()) return;
  let stream;
  // The sound itself is cleaned only for the microphone: shared computer sound is already clean.
  const focusSound = type === 'mic' && store.getSettings().focus;
  try { stream = await (type === 'mic' ? LiveCapture.openMicrophone(focusSound) : LiveCapture.openComputerSound()); }
  catch (e) { toast(explain(e)); return; }

  const note = newNote({ type }, `${SOURCE[type]}, ${when(Date.now())}`);
  note.status = 'recording';
  const capture = new LiveCapture(store.getSettings().key, { focus: focusSound });
  const session = { note, capture, interim: '', state: 'connecting', message: '', usedSegments: 0, notesAt: 0, level: 0, saves: [] };
  live = session;
  // Other tabs check this lock before treating the note as interrupted.
  navigator.locks?.request(`recording-${note.id}`, () => new Promise((resolve) => { session.release = resolve; }));
  navigator.storage?.persist?.();

  const on = (name, fn) => capture.addEventListener(name, (e) => fn(e.detail));
  on('segment', (s) => {
    note.segments.push(s);
    note.duration = capture.elapsed;
    store.putNote(note).catch((e) => toast(explain(e)));
    drawLines();
  });
  on('interim', ({ text }) => { session.interim = text; drawLines(); });
  on('level', ({ level }) => { session.level = level; drawMeter(); maybeUpdateNotes(session); });
  on('state', ({ state, message }) => { session.state = state; session.message = message || ''; drawState(); });
  on('recording', ({ part, seq, blob }) => {
    note.hasAudio = true;
    session.saves.push(store.addAudio(note.id, part, seq, blob).catch((e) => toast(explain(e))));
  });
  on('ended', ({ lostAudio }) => endLive(session, lostAudio));

  try {
    await store.putNote(note);
    await capture.start(stream);
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    live = null;
    session.release?.();
    openNotes.delete(note.id);
    await store.deleteNote(note.id).catch(() => {});
    toast(explain(e));
    return;
  }
  keepAwake();
  location.hash = '#live';
}

let wake;
async function keepAwake() {
  if (!live || document.visibilityState !== 'visible') return;
  try { wake = await navigator.wakeLock?.request('screen'); } catch { /* low battery; the screen may turn off */ }
}
document.addEventListener('visibilitychange', keepAwake);

async function maybeUpdateNotes(session) {
  const { note, capture } = session;
  if (session.updating || capture.elapsed - session.notesAt < LIVE_NOTES_EVERY) return;
  const fresh = note.segments.slice(session.usedSegments);
  if (transcriptText(fresh).length < 200) return;
  session.updating = true;
  session.notesAt = capture.elapsed;
  const count = note.segments.length;
  try {
    note.liveNotes = await updateLiveNotes({ key: store.getSettings().key, current: note.liveNotes, segments: fresh, lang: note.lang, focus: !!note.focus });
    session.usedSegments = count;
    session.notesError = '';
    if (!note.deleted) await store.putNote(note);
  } catch (e) { session.notesError = explain(e); }
  session.updating = false;
  drawLiveNotes();
}

async function endLive(session, lostAudio) {
  const { note } = session;
  await Promise.all(session.saves);
  wake?.release().catch(() => {});
  note.duration = session.capture.elapsed;
  note.lostAudio = lostAudio;
  note.status = 'transcribed';
  live = null;
  await store.putNote(note);
  session.release?.();
  const watching = location.hash === '#live';
  // With missing speech, the full recording gives better notes than a transcript with holes.
  if (lostAudio && note.hasAudio) transcribeAgain(note);
  else processNote(note);
  if (watching) location.replace(`#note-${note.id}`);
  else toast('The talk has ended. Its notes are being written.');
}

const lineItem = (s, previous) =>
  el('li', {}, el('time', {}, s.t == null || s.t === previous?.t ? '' : clock(s.t)), el('p', { dir: 'auto' }, s.text));

function showLive() {
  if (!live) { location.replace('#new'); return; }
  view.classList.add('full');
  view.replaceChildren(
    el('div', { class: 'livebar' },
      el('div', { class: 'row' },
        el('div', {}, el('div', { class: 'time', id: 'time' }), el('div', { class: 'soft', id: 'state', role: 'status' })),
        el('div', { class: 'buttons' },
          el('button', { class: 'plain', id: 'pause', onclick: () => live?.capture.setPaused(!live.capture.paused) }, 'Pause'),
          el('button', { id: 'stop', onclick: () => live?.capture.stop() }, 'Finish'))),
      el('meter', { id: 'meter', min: 0, max: 1, value: 0, 'aria-label': 'Sound level' })),
    el('div', { class: 'columns' },
      el('section', {}, el('h2', {}, 'Notes so far'), el('div', { id: 'live-notes', class: 'md' })),
      el('section', {}, el('h2', {}, 'What is being said'), el('ul', { class: 'lines', id: 'lines' }))),
  );
  drawState(); drawLines(); drawMeter(); drawLiveNotes();
}

const STATES = {
  connecting: 'Connecting…', listening: 'Listening', paused: 'Paused', finishing: 'Finishing the last words…',
  reconnecting: 'Connection lost. Still recording, and reconnecting. If the internet stays off, the notes are made from the recording when it is back.',
};
function drawState() {
  if (!live || !$('#state')) return;
  $('#state').textContent = live.state === 'recording-only' ? `${live.message} Still recording; the app will transcribe it when you finish.` : STATES[live.state];
  $('#pause').textContent = live.capture.paused ? 'Resume' : 'Pause';
  $('#pause').disabled = live.state === 'finishing';
  $('#stop').disabled = live.state === 'finishing';
}
function drawMeter() {
  if (!live || !$('#meter')) return;
  $('#meter').value = Math.min(1, Math.sqrt(live.level) * 1.8);
  const time = clock(live.capture.elapsed);
  if ($('#time').textContent !== time) $('#time').textContent = time;
}
function drawLines() {
  const list = $('#lines');
  if (!live || !list) return;
  const { segments } = live.note;
  // Follow the talk only if the reader is already at the bottom of the page.
  const atEnd = innerHeight + scrollY > document.documentElement.scrollHeight - 120;
  const rows = segments.slice(-40).map((s, i, all) => lineItem(s, all[i - 1]));
  if (live.interim) rows.push(el('li', { class: 'interim' }, el('time'), el('p', { dir: 'auto' }, live.interim)));
  if (!rows.length) rows.push(el('li', {}, el('time'), el('p', { class: 'soft' }, 'Words appear here as they are spoken.')));
  list.replaceChildren(...rows);
  if (atEnd && segments.length) scrollTo(0, document.documentElement.scrollHeight);
}
function drawLiveNotes() {
  const box = $('#live-notes');
  if (!live || !box) return;
  if (live.note.liveNotes) box.innerHTML = render(live.note.liveNotes);
  else box.replaceChildren(el('p', { class: 'soft' }, 'The first notes appear after about two minutes of speech, then update every two minutes.'));
  if (live.notesError) box.append(el('p', { class: 'soft' }, `Notes could not update: ${live.notesError}`));
}

// ---------- Note ----------
async function loadNote(id) {
  if (!openNotes.has(id)) {
    const note = await store.getNote(id);
    if (note && !openNotes.has(id)) openNotes.set(id, note);
  }
  return openNotes.get(id);
}

async function showNote(id, tab = 'notes') {
  const mine = ++shown;
  const note = await loadNote(id);
  if (mine !== shown) return;
  if (!note) {
    view.replaceChildren(el('h1', {}, 'Note not found'), el('p', {}, 'Notes are kept only on the device that made them. ', el('a', { href: '#library' }, 'Open the library')));
    return;
  }
  if (live?.note === note) { location.replace('#live'); return; }

  const version = note.versions[note.lang];
  const job = jobs.get(id);
  const lang = languageSelect('note-lang', note.lang);
  lang.disabled = !!job;
  lang.addEventListener('change', async () => { note.lang = lang.value; await store.putNote(note); showNote(id); });

  const panel = el('div', { id: 'panel' });
  const head = el('div', { class: tab === 'notes' && version ? 'no-print' : '' },
    el('h1', { dir: 'auto' }, note.title),
    el('p', { class: 'soft' }, [SOURCE[note.source.type], when(note.created), note.duration ? clock(note.duration) : ''].filter(Boolean).join(' · ')));
  const rest = [];
  if (note.error && !job) rest.push(el('div', { class: 'notice no-print', role: 'alert' }, el('p', { dir: 'auto' }, note.error)));
  if (job) {
    const line = el('span', { role: 'status' }, job.status);
    line.dataset.job = id;
    rest.push(el('div', { class: 'working no-print' }, line, el('button', { class: 'plain', onclick: () => job.abort.abort(new Error('stopped')) }, 'Stop')));
  }
  rest.push(
    el('div', { class: 'no-print' }, el('label', { htmlFor: 'note-lang' }, 'Notes language'), lang),
    el('div', { class: 'tabs', role: 'tablist' }, ...[['notes', 'Notes'], ['transcript', 'Transcript']].map(([key, label]) =>
      el('button', { role: 'tab', 'aria-selected': String(tab === key), onclick: () => showNote(id, key) }, label))),
    panel,
  );

  let frame;
  if (note.source.type === 'youtube') {
    // Moving a frame reloads it, so on a redraw the rest of the page is replaced around it.
    const spot = $('.yt', view);
    if (spot?.dataset.id === id) {
      frame = $('iframe', spot);
      [...view.childNodes].forEach((c) => c !== spot && c.remove());
      spot.before(head);
      spot.after(...rest);
    } else {
      frame = el('iframe', { title: 'YouTube video', allow: 'encrypted-media; picture-in-picture; fullscreen', referrerPolicy: 'strict-origin-when-cross-origin',
        src: `https://www.youtube-nocookie.com/embed/${note.source.id}?enablejsapi=1&origin=${encodeURIComponent(location.origin)}` });
      const box = el('div', { class: 'yt no-print' }, frame);
      box.dataset.id = id;
      view.replaceChildren(head, box, ...rest);
    }
  } else view.replaceChildren(head, ...rest);

  if (tab === 'transcript') {
    if (note.segments.length) panel.append(el('ul', { class: 'lines' }, ...note.segments.map((s, i) => lineItem(s, note.segments[i - 1]))));
    else panel.append(el('p', { class: 'soft' }, 'No transcript yet.'));
  } else if (version) {
    panel.append(el('div', { class: 'md', innerHTML: render(version.md) }));
    if (!version.complete) panel.append(el('p', { class: 'soft' }, 'Google stopped before the end, so these notes may be cut short. Write them again to retry.'));
    if (version.model === MODELS.fast) panel.append(el('p', { class: 'soft no-print' }, 'Written with the lighter model because the better one was not available or had reached its free limit.'));
  } else if (note.liveNotes) {
    panel.append(el('p', { class: 'soft' }, 'These notes were made during the talk. The final version replaces them.'), el('div', { class: 'md', innerHTML: render(note.liveNotes) }));
  }

  if (frame && note.autoStart) {
    note.autoStart = false;
    startYouTube(note, frame);
  } else if (!job) {
    const actions = await noteActions(note, version, tab);
    if (mine === shown) panel.after(actions);
  }
}

async function noteActions(note, version, tab) {
  const box = el('div', { class: 'no-print' });
  const row = el('div', { class: 'row' });
  box.append(el('h2', {}, 'Use this note'), row);
  const button = (label, onclick, cls = 'plain') => row.append(el('button', { class: cls, onclick }, label));
  const text = () => (tab === 'transcript' ? transcriptText(note.segments) : version?.md || note.liveNotes);
  const write = () => { if (!needKey()) runJob(note, (signal, onStatus) => writeInto(note, signal, onStatus)); };

  if (note.status === 'new') button(note.partsDone ? 'Continue' : 'Try again', () => { if (!needKey()) processNote(note); }, '');
  else if (!version) button('Write notes in this language', write, '');
  if (version && tab === 'notes') button('Edit', () => editNote(note, version));
  if (text()) {
    button('Copy', async () => {
      try { await navigator.clipboard.writeText(text()); toast('Copied.'); } catch { toast('The browser did not allow copying.'); }
    });
    const name = `${note.title}${tab === 'transcript' ? ' (transcript)' : ''}`;
    const word = () => new File([toDocx(text(), name)], `${safeName(name)}.docx`, { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    if (navigator.share) {
      // The phone's own share menu saves the Word file to Google Drive or sends it by WhatsApp or email.
      button('Save or share', async () => {
        try {
          const file = word();
          await navigator.share(navigator.canShare?.({ files: [file] }) ? { files: [file], title: note.title } : { title: note.title, text: text() });
        } catch (e) { if (e.name !== 'AbortError') toast('Sharing did not work. Use Download Word instead.'); }
      });
    }
    button('Download Word', () => download(word(), `${name}.docx`));
    button('Download text', () => download(new Blob([text()], { type: 'text/markdown' }), `${name}.md`));
    button('Print or save as PDF', () => print());
  }
  button('Rename', () => renameNote(note));
  if (version) {
    button('Write again', async () => {
      if (version.edited && !(await confirmAction('Writing the notes again replaces your edits in this language.', 'Replace'))) return;
      write();
    });
  }
  if (text() && tab === 'notes') button('Report a problem', () => reportDialog({ about: note.title, content: text() }));
  button('Delete', async () => {
    if (!(await confirmAction(`Delete “${note.title}” with its transcript and recording? This cannot be undone.`, 'Delete'))) return;
    note.deleted = true;
    await store.deleteNote(note.id);
    openNotes.delete(note.id);
    location.hash = '#library';
  });

  if (note.source.type === 'mic' || note.source.type === 'computer') {
    const parts = await store.getAudioParts(note.id);
    if (parts.length) {
      const size = parts.reduce((n, b) => n + b.size, 0) / 1e6;
      const ext = parts[0].type.includes('mp4') ? 'm4a' : 'webm';
      box.append(el('h2', {}, 'Recording'), ...parts.map((b) => el('audio', { controls: true, preload: 'metadata', src: URL.createObjectURL(b) })),
        el('div', { class: 'row' },
          el('button', { class: 'plain', onclick: async () => {
            if (!(await confirmAction('This replaces the transcript and writes the notes again from the full recording.', 'Transcribe'))) return;
            if (!needKey()) transcribeAgain(note);
          } }, 'Transcribe again from recording'),
          el('button', { class: 'plain', onclick: () => parts.forEach((b, i) => download(b, `${note.title}${parts.length > 1 ? ` part ${i + 1}` : ''}.${ext}`)) }, 'Download recording'),
          el('button', { class: 'plain', onclick: async () => {
            if (!(await confirmAction('Delete the recording? The notes and transcript stay.', 'Delete'))) return;
            await store.deleteAudio(note.id);
            note.hasAudio = false;
            await store.putNote(note);
            refresh(note.id);
          } }, `Delete recording (${size.toFixed(size < 10 ? 1 : 0)} MB)`)));
    }
  }
  return box;
}

function editNote(note, version) {
  const area = el('textarea', { class: 'editor', value: version.md, dir: 'auto', 'aria-label': 'Notes text' });
  const panel = $('#panel');
  if (panel.nextElementSibling) panel.nextElementSibling.hidden = true;
  panel.replaceChildren(area, el('div', { class: 'row' },
    el('button', { onclick: async () => {
      version.md = area.value;
      version.edited = true;
      if (!note.renamed) note.title = titleOf(version.md) || note.title;
      await store.putNote(note);
      showNote(note.id);
      toast('Saved.');
    } }, 'Save'),
    el('button', { class: 'plain', onclick: () => showNote(note.id) }, 'Cancel')));
  area.focus();
}

function renameNote(note) {
  const input = el('input', { value: note.title, dir: 'auto', 'aria-label': 'Title' });
  const form = el('form', { class: 'row grow', onsubmit: async (e) => {
    e.preventDefault();
    if (input.value.trim()) { note.title = input.value.trim(); note.renamed = true; await store.putNote(note); }
    showNote(note.id);
  } }, input, el('button', {}, 'Save title'));
  $('h1', view).replaceWith(form);
  input.select();
}

const safeName = (name) => name.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 120) || 'notes';
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  el('a', { href: url, download: safeName(name) }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------- Library ----------
async function showLibrary() {
  const mine = ++shown;
  const notes = await store.listNotes();
  if (mine !== shown) return;
  const index = notes.map((n) => [n, [n.title, ...Object.values(n.versions).map((v) => v.md), ...n.segments.map((s) => s.text)].join('\n').toLowerCase()]);
  const list = el('ul', { class: 'library' });
  const progress = (n) => (jobs.has(n.id) ? 'Working…' : live?.note.id === n.id ? 'Recording' : n.status === 'ready' ? '' : 'Notes not finished');
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const found = index.filter(([, text]) => text.includes(q)).map(([n]) => n);
    list.replaceChildren(...found.map((n) => el('li', {}, el('a', { href: `#note-${n.id}` },
      el('strong', { dir: 'auto' }, n.title),
      el('span', { class: 'soft' }, [SOURCE[n.source.type], when(n.created), n.duration ? clock(n.duration) : '', progress(n)].filter(Boolean).join(' · '))))));
    if (!found.length) list.append(el('li', {}, el('p', { class: 'soft' }, notes.length ? 'Nothing matches that search.' : 'Your notes will be listed here.')));
  };
  const search = el('input', { type: 'search', placeholder: 'Search notes and transcripts', 'aria-label': 'Search', oninput: draw });
  view.replaceChildren(el('h1', {}, 'Library'), search, list, el('p', { class: 'soft' }, 'Notes are kept only in this browser on this device. Clearing the browser’s site data deletes them, so download the ones that matter.'));
  draw();
}

// ---------- Help, reports and feedback ----------
// Reports go to the form set in config.js without leaving the app; otherwise to email.
async function sendReport(text) {
  if (CONFIG.reportForm && CONFIG.reportField) {
    await fetch(CONFIG.reportForm, { method: 'POST', mode: 'no-cors', body: new URLSearchParams({ [CONFIG.reportField]: text.slice(0, 30000) }) });
    return 'sent';
  }
  if (CONFIG.supportEmail) {
    location.href = `mailto:${CONFIG.supportEmail}?subject=${encodeURIComponent('NoteSaathi report')}&body=${encodeURIComponent(text.slice(0, 1500))}`;
    return 'email';
  }
  return 'none';
}

function reportDialog({ about = '', content = '', feedback = false } = {}) {
  const reasons = feedback
    ? ['An idea or request', 'Something does not work', 'Praise', 'Other']
    : ['Offensive or harmful', 'Wrong or made up', 'Wrong language or script', 'Something is missing', 'Other'];
  const reason = el('select', { id: 'report-reason' }, ...reasons.map((r) => el('option', {}, r)));
  const details = el('textarea', { id: 'report-details', rows: 4, dir: 'auto', placeholder: feedback ? 'Tell us more' : 'What is wrong? (optional)' });
  const include = el('input', { type: 'checkbox', id: 'report-include' });
  const box = el('dialog', { class: 'report', 'aria-labelledby': 'report-title' });
  const close = () => { box.close(); box.remove(); };
  box.append(el('form', { method: 'dialog', onsubmit: async (e) => {
    e.preventDefault();
    const text = [
      `${feedback ? 'Feedback' : 'Report'}: ${reason.value}`,
      about ? `Note: ${about}` : '',
      details.value.trim() ? `Details: ${details.value.trim()}` : '',
      `App: NoteSaathi ${CONFIG.version} · ${navigator.userAgent}`,
      include.checked && content ? `\n--- Notes ---\n${content}` : '',
    ].filter(Boolean).join('\n');
    const how = await sendReport(text).catch(() => 'failed');
    close();
    toast({ sent: 'Thank you. Your report was sent.', email: 'Your email app opened with the report. Press send there.', none: 'Reporting is not set up yet. Please tell the person who shared NoteSaathi with you.', failed: 'Sending did not work. Check the internet and try again.' }[how]);
  } },
  el('h2', { id: 'report-title' }, feedback ? 'Send feedback' : 'Report a problem with these notes'),
  el('label', { htmlFor: 'report-reason' }, 'What is it about?'), reason,
  el('label', { htmlFor: 'report-details' }, 'Details'), details,
  content ? el('label', { class: 'check' }, include, el('span', {}, 'Include these notes so the problem can be checked')) : '',
  el('div', { class: 'row' }, el('button', {}, 'Send'), el('button', { type: 'button', class: 'plain', onclick: close }, 'Cancel'))));
  document.body.append(box);
  box.showModal();
}

function showHelp() {
  const q = (title, ...text) => el('details', {}, el('summary', {}, title), ...text.map((t) => el('p', {}, t)));
  view.replaceChildren(
    el('h1', {}, 'Help'),
    q('How do I start?', 'Open Settings, paste your free Gemini key from Google AI Studio, tick the box and press Save and check. Each phone or laptop needs the key once.'),
    q('Which sources work?', 'Listen: a person speaking in the room. Share: Zoom, Meet, Teams or a playing video on a laptop. Choose file: audio or video up to 2 GB. YouTube: public videos.'),
    q('What does “Only the main speaker” do?', 'It leaves out background noise, other people chatting, a TV or announcements. Turn it off for a meeting or panel with several speakers; then the transcript names each speaker where it can.'),
    q('How long can a class be?', 'Classes of an hour and trainings of 3 to 4 hours work. Long sessions are written hour by hour. If Google’s free daily limit runs out, press Continue the next day.'),
    q('Does it work without internet?', 'Recording keeps going without internet. The notes are made automatically when the internet is back, as long as NoteSaathi is open.'),
    q('How do I save to Google Drive or send by WhatsApp?', 'Open a note and press Save or share, then pick Drive, WhatsApp, Gmail or another app. Download Word saves a .docx file on this device.'),
    q('My phone locked and the recording stopped.', 'Live notes need the screen on. For a locked phone, record with the phone’s voice recorder and add the file with Choose file.'),
    q('Who can see my notes?', 'Your notes, recordings and key stay in this browser on this device. What you transcribe is sent to Google Gemini. On the free plan Google may use it to improve its products. NoteSaathi is for people aged 18 and over.'),
    el('div', { class: 'row' },
      el('button', { onclick: () => reportDialog({ feedback: true }) }, 'Send feedback'),
      el('a', { class: 'button plain', href: 'privacy.html', target: '_blank', rel: 'noopener' }, 'Privacy policy')),
  );
}

// ---------- Settings ----------
function showSettings() {
  const s = store.getSettings();
  const key = el('input', { type: 'password', id: 'key', value: s.key, autocomplete: 'off', spellcheck: false });
  const agree = el('input', { type: 'checkbox', id: 'agree', checked: s.accepted });
  const results = el('ul', { class: 'checks', role: 'status' });
  const save = el('button', {}, 'Save and check');
  view.replaceChildren(
    el('h1', {}, 'Settings'),
    el('form', { onsubmit: async (e) => {
      e.preventDefault();
      const value = key.value.trim();
      if (!value) { toast('Paste your Gemini key first.'); return; }
      if (!agree.checked) { toast('Tick the box to confirm you have read the conditions.'); return; }
      store.saveSettings({ key: value, accepted: true });
      save.disabled = true;
      await runChecks(value, results);
      save.disabled = false;
    } },
    el('label', { htmlFor: 'key' }, 'Your Gemini key'), key,
    el('p', { class: 'soft' }, 'Free from ', el('a', { href: 'https://aistudio.google.com/apikey', target: '_blank', rel: 'noopener' }, 'Google AI Studio'),
      '. Sign in with a Google account, create a key and paste it here. Leave billing off so that it cannot cost anything. The key stays in this browser and is sent only to Google.'),
    el('label', { class: 'check' }, agree, el('span', {}, 'I am 18 or older and not in the EEA, UK or Switzerland. I understand that on the free plan Google may use what I send to improve its products, and that people at Google may read it.')),
    el('div', { class: 'row' }, save, el('button', { type: 'button', class: 'plain', onclick: async () => {
      if (!(await confirmAction('Remove the key from this browser?', 'Remove'))) return;
      store.saveSettings({ key: '' });
      showSettings();
      toast('Key removed.');
    } }, 'Remove key'))),
    results,
    el('p', { class: 'soft' }, el('a', { href: '#help' }, 'Help and feedback'), ' · ', el('a', { href: 'privacy.html', target: '_blank', rel: 'noopener' }, 'Privacy policy')),
    el('h2', {}, 'On your phone'),
    el('p', {}, 'Open this page in Chrome or Safari and choose “Add to Home screen”. Live notes need the screen on. If the phone must be locked, use its voice recorder and add the file here afterwards.'),
  );
}

async function runChecks(key, list) {
  list.replaceChildren();
  const step = async (name, work) => {
    const li = el('li', {}, `${name}: checking…`);
    list.append(li);
    try { li.textContent = `${name}: ${(await work()) || 'works'}`; return true; }
    catch (e) { li.textContent = `${name}: ${explain(e)}${e.detail && e.detail !== e.message ? ` (${e.detail})` : ''}`; return false; }
  };
  const ok = await step('Key', async () => {
    const models = await checkKey(key);
    const missing = Object.values(MODELS).filter((m) => !models.includes(m));
    return missing.length ? `accepted, but Google did not list ${missing.join(', ')}` : 'works';
  });
  if (!ok) return;
  await step('Live listening', () => testLive(key));
  await step('File upload', async () => {
    const file = await upload({ key, blob: wav(new Int16Array(16000)), mime: 'audio/wav' });
    removeUpload(key, file.name);
  });
}

// ---------- start ----------
function route() {
  shown++;
  view.classList.remove('full');
  const hash = location.hash || '#new';
  document.querySelectorAll('.top nav a').forEach((a) => {
    if (a.getAttribute('href') === hash) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  view.replaceChildren();
  if (hash.startsWith('#note-')) showNote(hash.slice(6));
  else ({ '#library': showLibrary, '#settings': showSettings, '#live': showLive, '#help': showHelp }[hash] || showNew)();
  scrollTo(0, 0);
}

async function recoverInterrupted() {
  const held = new Set(((await navigator.locks?.query())?.held || []).map((l) => l.name));
  for (const note of await store.listNotes()) {
    if (note.backup && note.status === 'new') { settleRedo(note); await store.putNote(note); }
    if (note.status !== 'recording' || held.has(`recording-${note.id}`)) continue;
    note.status = note.segments.length ? 'transcribed' : 'new';
    note.error = 'This recording was interrupted because the page closed. Everything up to the last few seconds is saved.';
    await store.putNote(note);
    toast('An interrupted recording was saved in the Library.');
  }
}

addEventListener('beforeunload', (e) => { if (live || jobs.size) e.preventDefault(); });
addEventListener('hashchange', route);
// Work that stopped for lack of internet continues by itself when the connection is back.
async function resumeOffline() {
  if (!navigator.onLine || !store.getSettings().key) return;
  for (const stored of await store.listNotes()) {
    if (!stored.waitOnline || jobs.has(stored.id) || live?.note.id === stored.id) continue;
    const note = await loadNote(stored.id);
    if (!note) continue;
    if (note.status === 'new') processNote(note);
    else if (note.lostAudio && note.hasAudio) transcribeAgain(note);
    else if (!note.versions[note.lang]) runJob(note, (signal, onStatus) => writeInto(note, signal, onStatus));
    else { note.waitOnline = false; await store.putNote(note); }
  }
}
addEventListener('online', () => setTimeout(() => resumeOffline().catch(() => {}), 3000));
await recoverInterrupted().catch((e) => toast(`Notes cannot be saved in this browser: ${explain(e)}`));
navigator.storage?.persist?.().catch(() => {}); // asks the browser not to clear notes when space runs low
route();
resumeOffline().catch(() => {});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
