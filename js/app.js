import * as store from './store.js';
import { LiveCapture, testLive } from './live.js';
import { testSoniox, sonioxKeyLooksRight } from './soniox.js';
import { transcribeFile, transcribeRecording, transcribeYouTube, youtubeId, youtubeInfo, parseTranscriptText, wav } from './import.js';
import { writeNotes, updateLiveScribe, askAboutTalk, askAcrossSessions, catchUp, shortSummary, summarizeText, summarizeTranscript, hasUsableSpeech, enoughSpeech, speechLetters, CATCH_UP_MINUTES, titleOf, transcriptText, clock, LANGUAGES, languageLabel } from './notes.js';
import { checkKey, upload, removeUpload, MODELS, GeminiError, waitReason } from './gemini.js';
import { render } from './markdown.js';
import { showInterpreter, interpreting, interpreterFinishing, stopInterpreter } from './interpreter.js';
import { canFloat, floating, setUpFloat, openFloat, closeFloat, floatForWork, floatNotice, drawFloat } from './float.js';
import { toDocx } from './docx.js';
import { CONFIG } from './config.js';
import { DEMOS, DEMO_ANSWERS } from './demo.js';
import { iconBar, hasIcon } from './icons.js';
import { inExtension, onIconClick, tabSound, askingForMicrophone } from './extension.js';

const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');
// Live notes come fast at first. Later they are spaced out, so that a 4-hour training needs about
// 200 of Google's free daily requests instead of more than 1,000.
const FIRST_NOTES = 12;
const liveNotesEvery = (elapsed) => (elapsed < 300 ? 20 : elapsed < 1800 ? 45 : 90);
const jobs = new Map(); // noteId -> {status, abort}
const openNotes = new Map(); // one object per note, shared by the screen and running work
let live = null; // the talk being recorded in this tab
let dictationSession = null; // ephemeral speech-to-text; audio is never stored
let shown = 0; // increases on each screen change, so late results do not draw on the wrong screen
let pendingSummaryPreset = null;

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
  floatNotice(text);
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

function showUpdateReady(worker) {
  const banner = $('#status-banner');
  if (!banner || !worker) return;
  banner.hidden = false;
  banner.className = 'status-banner is-ready no-print update-ready';
  const button = el('button', { class: 'plain', onclick: () => {
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    worker.postMessage('SKIP_WAITING');
  } }, 'Update ready — reload');
  banner.replaceChildren(el('span', {}, 'A new NoteSaathi version is ready. '), button);
}

async function registerWorker() {
  if (inExtension || !('serviceWorker' in navigator)) return; // Chrome keeps the extension's files itself
  try {
    const registration = await navigator.serviceWorker.register('sw.js');
    if (registration.waiting) showUpdateReady(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      installing?.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) showUpdateReady(installing);
      });
    });
    // A tab left open keeps running the version it opened with: look for a new one when the
    // tab comes back into view, and every half hour.
    const check = () => { if (!live && !dictationSession?.running && !interpreting()) registration.update().catch(() => {}); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    setInterval(check, 30 * 60 * 1000);
  } catch { /* online app still works without the offline shell */ }
}

function defaultLanguage() {
  const { lang } = store.getSettings();
  if (lang) return lang;
  const wanted = navigator.language || 'en';
  return LANGUAGES.find((l) => l === wanted) || LANGUAGES.find((l) => l === wanted.split('-')[0]) || 'en';
}

// Two ways to write the same talk. Each language and style is kept separately in note.versions;
// notes made before styles existed have no style and count as study notes.
const STYLES = { topics: 'Summary by topic, with next steps', study: 'Study notes, with review questions' };
const styleOf = (note) => note.style || 'study';
const versionKey = (note) => (styleOf(note) === 'topics' ? `${note.lang}:topics` : note.lang);
function styleSelect(id, value) {
  const select = el('select', { id }, ...Object.entries(STYLES).map(([v, label]) => el('option', { value: v }, label)));
  select.value = value;
  return select;
}

function thinMessage(note) {
  const words = transcriptText(note.segments).replace(/\[[^\]]+\]/g, '').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  const heard = words ? `Only about ${words} word${words === 1 ? ' was' : 's were'} recognised` : 'No words were recognised';
  const how = note.source.type === 'mic'
    ? ' A laptop microphone cannot hear a video playing on the same laptop: use Computer sound for that. Earbuds hear only the wearer.'
    : note.source.type === 'computer' ? ' Check that the tab with the talk was shared with its audio turned on.' : '';
  return `No speech detected. ${heard}, which is too little to write notes from without inventing them.${how}`;
}
const textLength = (segments) => segments.reduce((n, s) => n + s.text.length, 0);
// Even slow speech gives more than 2 characters a second. Less than that over 20 seconds or
// more of real sound means that words were probably lost.
const tooThin = (note) => note.heard > 20 && textLength(note.segments) < note.heard * 2;

function languageSelect(id, value) {
  const select = el('select', { id });
  for (const code of ['same', ...LANGUAGES]) select.append(el('option', { value: code }, languageLabel(code)));
  select.value = value;
  return select;
}

const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
// The Library's groups: Today, Yesterday, This week, Earlier this month, then one for each month. Samples come last.
function dateGroup(note, now = new Date()) {
  if (note.demo) return 'Samples';
  const day = (back) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
  const at = note.created;
  if (at >= day(0)) return 'Today';
  if (at >= day(1)) return 'Yesterday';
  if (at >= day((now.getDay() + 6) % 7)) return 'This week'; // from Monday
  if (at >= new Date(now.getFullYear(), now.getMonth(), 1).getTime()) return 'Earlier this month';
  return monthOf(at);
}
const monthOf = (ms) => new Date(ms).toLocaleDateString([], { month: 'long', year: 'numeric' });
// The notes arrive with the newest first, and stay in that order inside each group.
function byDate(notes) {
  const groups = new Map();
  for (const n of [...notes.filter((x) => !x.demo), ...notes.filter((x) => x.demo)]) {
    const name = dateGroup(n);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(n);
  }
  return [...groups];
}
// Words to find a note by its date: "26 Dec 2026", "26 December".
const dateWords = (n) => (n.demo ? '' : `${when(n.created)} ${new Date(n.created).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' })} ${new Date(n.created).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })}`);
const SOURCE = { mic: 'Live talk', computer: 'Computer sound', file: 'File', youtube: 'YouTube', dictation: 'Dictation or text' };

const heldFiles = new Map();

// The small notebook character in the corner. It opens two choices, and while notes or dictation
// are running it goes back to them. A first-time visitor is greeted until it is used once.
const buddyBusy = () => !!live || !!dictationSession?.running || interpreting();
function updateCaptureDock() {
  const buddy = $('#dock-buddy');
  if (!buddy) return;
  const says = live ? (live.note.keepAudio ? 'Taking notes, and recording' : 'I’m taking notes…') : dictationSession?.running ? 'I’m typing what you say…' : interpreting() ? 'I’m interpreting…' : 'Tap me to take notes';
  $('#dock-status').textContent = says;
  buddy.setAttribute('aria-label', live ? 'Go back to the notes being taken' : dictationSession?.running ? 'Go back to dictation' : interpreting() ? 'Go back to the interpreter' : 'Start notes or dictation');
  buddy.classList.toggle('is-listening', buddyBusy());
  if (buddyBusy()) openBuddy(false);
  $('#dock-float').hidden = !canFloat;
  const again = $('#float-again');
  if (again) again.hidden = !canFloat || floating();
  drawFloat();
}
// What the small always-on-top window shows and does.
let dictationDone = null; // a finished dictation the user has moved on from
let lastTalk = null; // the talk that just ended, until the small window has offered its notes
const FLOAT_SAYS = { connecting: 'Connecting…', paused: 'Paused', finishing: 'Finishing the last words…', 'no-speech': 'I hear almost no sound', 'no-words': 'I hear sound, but no words yet', reconnecting: 'Connection lost. Reconnecting…' };
setUpFloat({
  on: () => store.getSettings().floatIcon,
  changed: updateCaptureDock,
  state: () => {
    const talk = live || (dictationSession?.running ? dictationSession : null);
    if (talk) {
      const segments = live ? live.note.segments : talk.segments;
      const stopping = talk.state === 'finishing' || !!talk.finishing;
      return { busy: true, stopping, words: talk.interim || segments.at(-1)?.text || '',
        says: FLOAT_SAYS[stopping ? 'finishing' : talk.state] || (talk.state === 'recording-only' ? talk.message : live ? (live.note.keepAudio ? 'Taking notes, and recording' : 'I’m taking notes…') : 'I’m typing what you say…') };
    }
    if (interpreting()) return { busy: true, stopping: interpreterFinishing(), says: interpreterFinishing() ? FLOAT_SAYS.finishing : 'I’m interpreting…' };
    if (lastTalk) return { ready: true, says: jobs.has(lastTalk.id) ? 'Writing your notes…' : lastTalk.status === 'ready' && !lastTalk.error ? 'Your notes are ready' : 'Your words are saved' };
    if (dictationSession?.segments.length && dictationSession !== dictationDone) return { ready: true, says: 'Dictation finished' };
    return { says: 'Where is the talk?' };
  },
  start: (kind) => {
    if (needKey()) { window.focus(); return; }
    if (kind === 'dictation') startDictation(); else startLive(kind);
  },
  stop: () => { if (live) live.capture.stop(); else if (dictationSession?.running) finishDictation(dictationSession); else stopInterpreter(); },
  open: () => {
    if (live) location.hash = '#live';
    else if (dictationSession?.running) location.hash = '#dictation';
    else if (interpreting()) location.hash = '#interpret';
    else if (lastTalk) location.hash = `#note-${lastTalk.id}`;
    else if (dictationSession?.segments.length) location.hash = '#dictation';
  },
  again: () => { lastTalk = null; if (!dictationSession?.running) dictationDone = dictationSession; drawFloat(); },
});
function openBuddy(open) {
  $('#dock-menu').hidden = !open;
  $('#dock-buddy').setAttribute('aria-expanded', String(open));
  $('#capture-dock').classList.toggle('is-open', open);
}
$('#dock-buddy').addEventListener('click', () => {
  $('#capture-dock').classList.remove('greet');
  localStorage.setItem('notesaathi-buddy', 'met');
  if (live) { location.hash = '#live'; return; }
  if (dictationSession?.running) { location.hash = '#dictation'; return; }
  if (interpreting()) { location.hash = '#interpret'; return; }
  openBuddy($('#dock-menu').hidden);
});
$('#dock-dictation').addEventListener('click', () => { openBuddy(false); if (dictationSession) location.hash = '#dictation'; else startDictation(); });
$('#dock-notetaker').addEventListener('click', () => { openBuddy(false); chooseAndStart(); });
$('#dock-float').addEventListener('click', async () => { openBuddy(false); if (!await openFloat() && !floating()) toast(inExtension ? 'The small window does not work from this side panel. Use the NoteSaathi website for it.' : 'This browser did not allow the small window here.'); });
document.addEventListener('pointerdown', (e) => { if (!e.target.closest?.('#capture-dock')) openBuddy(false); });
$('#capture-dock').addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#dock-menu').hidden) { openBuddy(false); $('#dock-buddy').focus(); } });
if (!localStorage.getItem('notesaathi-buddy')) {
  $('#capture-dock').classList.add('greet');
  setTimeout(() => $('#capture-dock').classList.remove('greet'), 8000);
}

function syncProxyCsp() {
  const meta = $('meta[http-equiv="Content-Security-Policy"]');
  if (!meta || (!CONFIG.proxyBase && !CONFIG.proxyOrigin)) return;
  try {
    const u = new URL(CONFIG.proxyOrigin || CONFIG.proxyBase, location.origin);
    const origins = [u.origin];
    if (u.protocol === 'https:') origins.push(`wss://${u.host}`);
    if (u.protocol === 'http:') origins.push(`ws://${u.host}`);
    const policy = meta.content.replace(/(connect-src[^;]*)/, (part) => `${part} ${origins.join(' ')}`);
    meta.content = [...new Set(policy.split(';').map((x) => x.trim()).filter(Boolean))].join('; ');
  } catch { console.error('CONFIG.proxyBase must be a valid URL or same-origin path.'); }
}
syncProxyCsp();
document.body.classList.toggle('in-extension', inExtension);

function newNote(source, title) {
  const note = {
    id: crypto.randomUUID(), created: Date.now(), title, source, lang: defaultLanguage(),
    status: 'new', segments: [], partsDone: 0, versions: {}, liveNotes: '', duration: 0, error: '', copy: '',
    style: store.getSettings().style,
    focus: store.getSettings().mainOnly, // keep only the main speaker
    vocabulary: [...new Set(String(store.getSettings().vocabulary || '').split(/[\n,;]/).map((x) => x.trim()).filter(Boolean))],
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
  saveCopy(note);
  jobs.delete(note.id);
  if (!note.deleted) await store.putNote(note);
  refresh(note.id);
  drawFloat();
}

// ---------- a Word copy in the Downloads folder ----------
// Some browsers delete a website's data when they close, and a website cannot see that setting.
// So each session leaves one Word file outside the browser: the notes with all the words. When the
// notes could not be written, it holds only the words, and the notes follow once they are ready.
// note.copy: '' nothing yet, 'words' or 'notes'. Notes from before this existed do not have it.
//
// Browsers limit files that a page saves by itself (measured in Chrome 159 and Edge, 2026-12): the
// first file of a tab is allowed at any time, and after that one file for each click, even much
// later. One file that breaks this rule blocks all later files, also from the Download Word button,
// until the user answers a question from the browser, and the page is not told. So a copy that is
// not surely allowed waits in a bar with its own button.
// The first file is remembered for the tab, because the browser counts across reloads.
const FIRST_FILE = 'notesaathi-saved-a-file';
const allowsLater = /Chrome\//.test(navigator.userAgent); // Chrome, Edge and their relatives; others were not measured
const waitingCopies = new Set();
let freshClick = false;
for (const type of ['pointerdown', 'keydown']) addEventListener(type, (e) => { if (e.isTrusted) freshClick = true; }, true);
const mayDownload = () => {
  try { if (!sessionStorage.getItem(FIRST_FILE)) return true; } catch { /* storage blocked */ }
  return allowsLater && freshClick;
};
const copyBar = el('div', { class: 'share-bar copy-bar no-print', role: 'status', hidden: true });
$('#view').before(copyBar);
function drawCopyBar() {
  for (const n of waitingCopies) if (n.deleted) waitingCopies.delete(n);
  const [note] = waitingCopies;
  copyBar.hidden = !note;
  if (note) copyBar.replaceChildren(
    el('span', { dir: 'auto' }, `A Word copy of “${note.title.length > 60 ? `${note.title.slice(0, 60)}…` : note.title}” is ready.${waitingCopies.size > 1 ? ` ${waitingCopies.size - 1} more after this.` : ''}`),
    el('button', { onclick: () => {
      waitingCopies.delete(note);
      saveCopy(note, true);
      if (!note.deleted) store.putNote(note).catch(() => {});
      drawCopyBar();
    } }, 'Save Word copy'),
    el('button', { class: 'plain', onclick: () => { waitingCopies.delete(note); drawCopyBar(); } }, 'Not now'));
}
function saveCopy(note, pressed = false) {
  const version = note.versions[versionKey(note)];
  const kind = version ? 'notes' : 'words';
  if (note.deleted || note.copy === undefined || note.copy === 'notes' || note.copy === kind || !store.getSettings().saveWord) return;
  const segments = !version && note.backup?.length ? note.backup : note.segments;
  // An unfinished file or video is still where it came from, so half of its words are not saved.
  if (!version && note.status === 'new' && !note.backup?.length) return;
  const words = transcriptText(segments).trim();
  if (!words) return;
  if (!pressed && !mayDownload()) {
    waitingCopies.add(note);
    drawCopyBar();
    return;
  }
  try {
    const made = new Date(note.created);
    const notes = (version?.md || note.liveNotes || '').replace(/^\s*#\s+.*\n?/, '').trim();
    const md = [
      `# ${note.title}`,
      made.toLocaleString([], { dateStyle: 'long', timeStyle: 'short' }),
      version ? '' : '*The finished notes were not written yet when this copy was saved.*',
      notes && `${notes}\n\n*${AI_NOTE}*`,
      note.mine?.trim() && `## What I wrote myself\n\n${note.mine.trim()}`,
      `## All the words\n\n${words}`,
    ].filter(Boolean).join('\n\n');
    const day = new Date(note.created - made.getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
    download(new Blob([toDocx(md, note.title)], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), `NoteSaathi ${day} ${note.title.slice(0, 80)}.docx`);
    note.copy = kind;
    waitingCopies.delete(note);
    drawCopyBar();
    toast(`${version ? 'Your notes' : 'The words'} are saved. A Word copy goes to your Downloads folder.`);
  } catch (e) { console.error('Word copy', e.message); }
}

async function writeInto(note, signal, onStatus) {
  if (!note.segments.length) throw new GeminiError('other', thinMessage(note));
  if (note.source.type !== 'dictation' && !enoughSpeech(note.segments)) throw new GeminiError('other', thinMessage(note));
  const label = `Writing your ${styleOf(note) === 'topics' ? 'summary' : 'notes'} in ${note.lang === 'same' ? 'the speaker’s language' : languageLabel(note.lang)}`;
  onStatus(`${label}…`);
  const { lang } = note;
  const style = styleOf(note);
  const key = versionKey(note);
  const mine = note.mine || '';
  const { text, model, complete } = await writeNotes({
    key: store.getSettings().key, segments: note.segments, lang, style, focus: !!note.focus, vocabulary: note.vocabulary || [], mine, signal, end: note.duration || 0,
    saved: note.draft?.key === key && note.draft.count === note.segments.length ? note.draft.parts : [],
    onSaved: async (parts) => { note.draft = { key, count: note.segments.length, parts }; if (!note.deleted) await store.putNote(note); },
    onWait: (s, e) => onStatus(`${label}. ${waitReason(e)}, trying again in ${s} seconds…`),
    onProgress: (i, n) => onStatus(`${label}, part ${i} of ${n}…`),
  });
  note.draft = null;
  if (!text) throw new GeminiError('other', 'Google returned empty notes. Try again.');
  note.versions[key] = { md: text, model, complete, edited: false, mine };
  if (!note.renamed) note.title = titleOf(text) || note.title;
  note.status = 'ready';
  // Without "keep the recording" the sound is only a backup. It stays when words seem to be
  // missing, because then it is the only way to get them back.
  if (note.keepAudio === false && note.hasAudio && complete && !note.lostAudio && !tooThin(note)) {
    await store.deleteAudio(note.id);
    note.hasAudio = false;
  }
}

async function transcribeInto(note, signal, onStatus) {
  const onPart = async (i, segments) => {
    note.segments.push(...segments);
    note.partsDone = i + 1;
    if (!note.deleted) await store.putNote(note);
    const fresh = note.segments.slice(note.liveScribeAt || 0);
    if (enoughSpeech(note.segments) && hasUsableSpeech(fresh) && transcriptText(fresh).length >= 24) {
      try {
        const result = await updateLiveScribe({
          key: store.getSettings().key,
          current: note.liveScribe || { summary: '', keyPoints: [], decisionsNumbers: [], actionItems: [], openQuestions: [] },
          segments: fresh,
          lang: note.lang,
          focus: !!note.focus,
          vocabulary: note.vocabulary || [],
          signal,
        });
        note.liveScribe = result.state;
        note.liveNotes = result.text;
        note.liveScribeAt = note.segments.length;
        note.liveScribeError = '';
        if (!note.deleted) await store.putNote(note);
        refresh(note.id);
      } catch (error) {
        // A rolling-note failure must not discard the transcript or stop file processing.
        note.liveScribeError = explain(error);
      }
    }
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
  if (note.backup && textLength(note.segments) < textLength(note.backup) / 2) {
    note.segments = note.backup;
    if (note.talkNotes) note.liveNotes = note.talkNotes;
    toast('The recording gave fewer words than before, so the earlier transcript was kept.');
  }
  note.status = 'transcribed';
  note.backup = null;
  note.lostAudio = false;
  if (note.deleted) return;
  await store.putNote(note);
  if (note.source.type === 'file') { heldFiles.delete(note.id); await store.deleteAudio(note.id); } // the original is still where it came from
}

const step = (i, onStatus) => (text) => onStatus(`Step ${i} of 2: ${text}`);
async function transcribeAndWrite(note, signal, onStatus) {
  await transcribeInto(note, signal, step(1, onStatus));
  await writeInto(note, signal, step(2, onStatus));
}
const processNote = (note) => runJob(note, (signal, onStatus) =>
  (note.status === 'new' ? transcribeAndWrite : writeInto)(note, signal, onStatus));

// The old transcript is kept until the new one is complete.
// When "transcribe again" stops part way, the parts already done are kept and Continue
// finishes the job; the old transcript stays in note.backup until the new one is complete.
// With nothing done yet, the old transcript is simply put back.
function settleRedo(note) {
  if (!note.backup) return;
  if (note.partsDone > 0) { note.status = 'new'; return; }
  Object.assign(note, { segments: note.backup, status: note.versions[versionKey(note)] ? 'ready' : 'transcribed', partsDone: 0, backup: null });
  if (!note.liveNotes && note.talkNotes) note.liveNotes = note.talkNotes;
}
const transcribeAgain = (note) => runJob(note, async (signal, onStatus) => {
  // The notes made during the talk are kept as talkNotes: a weaker transcript must never replace them.
  Object.assign(note, { backup: note.segments.length ? note.segments : note.backup || null, talkNotes: note.talkNotes || note.liveNotes || '', segments: [], partsDone: 0, liveScribe: null, liveNotes: '', liveScribeAt: 0, liveScribeError: '', status: 'new' });
  try { await transcribeInto(note, signal, step(1, onStatus)); }
  catch (e) { settleRedo(note); throw e; }
  await writeInto(note, signal, step(2, onStatus));
});

// ---------- New ----------
function needKey() {
  if (CONFIG.proxyBase || store.getSettings().key) return false;
  toast(store.getSettings().pendingKey ? 'One step left: tick the box in Settings to use your key.' : 'Add your free Gemini key first.');
  location.hash = '#settings';
  return true;
}

// Earbud and headset microphones sit in the wearer's ear: they hear the wearer, not a
// speaker across the room, and not a video playing into the earbuds themselves.
const EARBUD = /hands-?free|headset|buds|airpods|bluetooth|\bbt\b/i;
const isEarbud = (label) => EARBUD.test(label || '');
const EARBUD_HELP = 'This is an earbud or headset microphone. It hears only the person wearing it: not a speaker in the room, and not a video playing into the earbuds. Choose the laptop or phone microphone under “More capture options”, or use Computer sound for a video on this computer.';
const canShareSound = () => !!navigator.mediaDevices?.getDisplayMedia && !/Android|iPhone|iPad/i.test(navigator.userAgent);
function sourcePref() {
  const select = el('select', { id: 'live-source', onchange: (e) => store.saveSettings({ liveSource: e.target.value }) },
    el('option', { value: '' }, 'Ask each time'), el('option', { value: 'computer' }, 'Use this computer’s sound'), el('option', { value: 'mic' }, 'Use the microphone'));
  select.value = store.getSettings().liveSource || '';
  return select;
}
function micLabel(stream) { return stream?.getAudioTracks?.()[0]?.label || ''; }

// Earphones or earbuds are the device's sound output: the sound then never reaches a microphone.
async function earphonesOn() {
  const outs = (await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || []).filter((d) => d.kind === 'audiooutput');
  const current = outs.find((d) => d.deviceId === 'default') || outs[0];
  return /headphone|earphone|headset|buds|airpods|hands-?free|bluetooth/i.test(current?.label || '');
}

// On a laptop, Live Notes first asks where the sound is: a microphone cannot hear a video or a
// call playing on the same laptop (its speakers are cancelled as echo, and earphones are silent
// to it), while the computer's own sound can be taken directly.
async function chooseAndStart(recording) {
  if (!canShareSound()) return startLive('mic', recording);
  const remembered = store.getSettings().liveSource;
  if (shareOpen() && remembered !== 'mic') return startLive('computer', recording);
  if (remembered === 'mic' || remembered === 'computer') return startLive(remembered, recording);
  const ears = await earphonesOn();
  const remember = el('input', { type: 'checkbox' });
  const dialog = el('dialog', { class: 'source-dialog', 'aria-labelledby': 'source-title' });
  const pick = (type) => {
    if (remember.checked) store.saveSettings({ liveSource: type });
    dialog.close();
    dialog.remove();
    startLive(type, recording); // still inside the click, as the browser requires for sharing
  };
  dialog.append(
    el('h2', { id: 'source-title' }, 'Where is the sound coming from?'),
    el('button', { class: 'source-choice', onclick: () => pick('computer') },
      el('strong', {}, 'This computer'), el('small', {}, 'A YouTube or Zoom video, an online class, a Meet or Teams call. Works with earphones.'),
      shareOpen() || inExtension ? '' : el('small', {}, 'Next, the browser opens a window: click the tab with your video, then press Share.'),
      ears ? el('em', {}, 'Earphones are connected: choose this for anything playing on the laptop.') : ''),
    el('button', { class: 'source-choice plain', onclick: () => pick('mic') },
      el('strong', {}, 'The room'), el('small', {}, 'A teacher or people speaking near this laptop, heard by its microphone.')),
    el('label', { class: 'check' }, remember, el('span', {}, 'Remember my choice (change it under More capture options)')),
    el('div', { class: 'row' }, el('button', { class: 'plain', onclick: () => { dialog.close(); dialog.remove(); } }, 'Cancel')));
  document.body.append(dialog);
  dialog.showModal();
}

// Browsers show their sharing window on every request and no website can skip it. So the share
// is kept open after a note ends and the next notes use copies of it, without asking again,
// until the user stops sharing or closes the app. Between notes nothing listens to it.
let share = null;
const shareOpen = () => !!share && share.getAudioTracks().some((t) => t.readyState === 'live');
async function computerSound() {
  if (!shareOpen()) {
    // The browser's Share button stays grey until a tab is clicked, which is easy to miss.
    const bar = $('#share-bar');
    if (bar) {
      bar.hidden = false;
      bar.replaceChildren(el('span', {}, 'In the browser’s window: 1. Click the tab with your video or call. 2. Keep the tab audio switch on. 3. Press Share.'));
    }
    let stream;
    try { stream = await LiveCapture.openComputerSound(); }
    catch (e) { drawShare(); throw e; }
    stopShare();
    share = stream;
    stream.getTracks().forEach((t) => t.addEventListener('ended', () => { if (share === stream) stopShare(); }));
  }
  drawShare();
  return share.clone(); // a note stops its own copy when it ends, not the share
}
function stopShare() {
  const old = share;
  share = null;
  old?.getTracks().forEach((t) => t.stop());
  drawShare();
}
function drawShare() {
  const bar = $('#share-bar');
  if (!bar) return;
  bar.hidden = !shareOpen() || !!live;
  if (!bar.hidden) bar.replaceChildren(
    el('span', {}, 'Sharing is still on, so the next note starts without asking. Nothing is being listened to now. '),
    el('button', { class: 'plain', onclick: stopShare }, 'Stop sharing'));
}

async function micSelect() {
  const select = el('select', { id: 'mic' }, el('option', { value: '' }, 'The device’s usual microphone'));
  const fill = async () => {
    const mics = (await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || []).filter((d) => d.kind === 'audioinput' && d.deviceId && !['default', 'communications'].includes(d.deviceId));
    const chosen = store.getSettings().micId;
    select.replaceChildren(el('option', { value: '' }, 'The device’s usual microphone'),
      ...mics.map((d, i) => el('option', { value: d.deviceId, selected: d.deviceId === chosen }, (d.label || `Microphone ${i + 1}`) + (isEarbud(d.label) ? ' (earbuds: hears only the wearer)' : ''))));
    return mics.length;
  };
  // Names are shown only after the browser has been allowed to use the microphone once.
  const named = await fill();
  select.addEventListener('change', () => store.saveSettings({ micId: select.value }));
  select.addEventListener('focus', async () => {
    const list = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || [];
    if (named && list.some((d) => d.kind === 'audioinput' && d.label)) return;
    try { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop()); await fill(); } catch { /* left as it is */ }
  }, { once: true });
  return select;
}

function showNew() {
  $('#status-banner').hidden = true;
  const canShare = !!navigator.mediaDevices?.getDisplayMedia && !/Android|iPhone|iPad/i.test(navigator.userAgent);
  const lang = languageSelect('lang', defaultLanguage());
  lang.addEventListener('change', () => store.saveSettings({ lang: lang.value }));
  const micBox = el('span', { class: 'mic-box' }, el('select', { id: 'mic', disabled: true }, el('option', {}, 'Loading…')));
  micSelect().then((s) => micBox.replaceChildren(s));
  const style = styleSelect('style', store.getSettings().style);
  style.addEventListener('change', () => store.saveSettings({ style: style.value }));
  const picker = el('input', { type: 'file', accept: 'audio/*,video/*,.m4a,.mp3,.wav,.ogg,.opus,.aac,.flac', hidden: true, onchange: () => picker.files[0] && addFile(picker.files[0]) });
  const link = el('input', { type: 'text', inputMode: 'url', id: 'yt', placeholder: 'https://youtu.be/…', autocomplete: 'off', 'aria-label': 'YouTube link' });
  const dictation = el('textarea', { id: 'dictation', dir: 'auto', rows: 7, placeholder: 'Speak using your keyboard’s microphone, or paste/type a transcript or rough notes here.' });
  const mode = el('select', { id: 'capture-mode' },
    el('option', { value: 'live' }, 'Real-time notes'),
    el('option', { value: 'file' }, 'File/Video to notes'),
    el('option', { value: 'transcript' }, 'Paste/Import transcript → Summarize'));
  const source = (title, text, ...actions) => el('li', {}, el('div', {}, el('h2', {}, title), el('p', { class: 'soft' }, text)), ...actions);
  const liveSources = el('ul', { class: 'sources mode-panel', id: 'live-sources' },
    source('A person speaking', 'Class, demo, lecture, meeting, course or training.', el('button', { onclick: () => startLive('mic') }, 'Use microphone')),
    source('Tab, window or screen audio', canShare ? 'YouTube, Meet, Zoom or an online course: share the tab or screen and turn on its audio.' : 'Available in desktop Chrome and Edge.', el('button', { disabled: !canShare, onclick: () => startLive('computer', undefined, false) }, 'Share tab/screen')));
  const setting = (name, label, help) => el('label', { class: 'check' },
    el('input', { type: 'checkbox', checked: !!store.getSettings()[name], onchange: (e) => store.saveSettings({ [name]: e.target.checked }) }),
    el('span', {}, el('strong', {}, label), help ? el('small', { class: 'soft block' }, help) : ''));
  const fileSources = el('ul', { class: 'sources mode-panel', id: 'file-sources', hidden: true },
    source('A recording', 'Audio or video file, including your phone’s voice recordings.', el('button', { onclick: () => picker.click() }, 'Choose file'), picker),
    source('YouTube video', 'Public videos only.', el('form', { class: 'wide row grow', onsubmit: (e) => { e.preventDefault(); addYouTube(link.value); } }, link, el('button', {}, 'Make notes'))));
  const transcriptPanel = el('section', { class: 'dictation mode-panel', id: 'transcript-mode', hidden: true },
    el('h2', {}, 'Import transcript'), el('p', { class: 'soft' }, 'Paste or dictate text here. No audio is recorded.'),
    el('label', { htmlFor: 'dictation' }, 'Transcript text'), dictation,
    el('button', { onclick: () => summarizeDictation(dictation.value) }, 'Summarize transcript'));
  const liveSettings = el('div', { class: 'mode-panel live-settings' },
    setting('keepRecording', 'Keep a recording of the sound', 'Off: only the words are kept. On: the sound is saved on this device, to play back or transcribe again.'),
    setting('saveWord', 'Save a Word copy after each session', 'The notes and all the words go to your Downloads folder, so they stay even if the browser deletes its data. Anyone who uses this device can open the file.'),
    canShare ? el('label', {}, 'When I press Live Notes', sourcePref()) : '',
    canFloat && !inExtension ? setting('floatIcon', 'Keep a small window on top', 'While it listens, NoteSaathi stays in view when you minimize the browser or use another app.') : '',
    canShare ? setting('mixMic', 'With Computer sound, also use my microphone', 'For Meet or Zoom calls, so your own voice is in the notes too.') : '');
  const updateMode = () => {
    const v = mode.value;
    liveSources.hidden = v !== 'live';
    liveSettings.hidden = v !== 'live';
    fileSources.hidden = v !== 'file';
    transcriptPanel.hidden = v !== 'transcript';
  };
  mode.addEventListener('change', updateMode);
  const focusToggle = el('label', { class: 'check focus-quick' }, el('input', { type: 'checkbox', id: 'focus', checked: store.getSettings().mainOnly, onchange: (e) => store.saveSettings({ mainOnly: e.target.checked }) }),
    el('span', { title: 'For a noisy place. It can miss quiet or distant speakers.' }, el('strong', {}, 'Only the main speaker'), ' (noisy places)'));
  const quickButton = (label, sub, action) => el('button', { class: 'plain quick', onclick: action }, el('strong', {}, label), el('small', {}, sub));
  const ytQuick = el('input', { type: 'text', inputMode: 'url', placeholder: 'YouTube link', autocomplete: 'off', 'aria-label': 'YouTube link for notes' });
  const moreOptions = el('details', { class: 'capture-options' }, el('summary', {}, 'More capture options and language'),
    el('label', { htmlFor: 'capture-mode' }, 'Capture mode'), mode,
    el('label', { htmlFor: 'lang' }, 'Write my notes in'), lang,
    el('p', { class: 'soft' }, 'The speaker can use any language, or mix several.'),
    el('label', { htmlFor: 'style' }, 'Kind of notes'), style,
    el('label', { htmlFor: 'mic' }, 'Microphone'), micBox,
    el('p', { class: 'soft' }, 'Earbuds and headsets hear only the person wearing them. For a class, a meeting room or a loudspeaker, choose the laptop or phone microphone. For a video or online meeting on this computer, use Computer sound.'),
    el('p', { class: 'soft' }, 'Leave “Only the main speaker” off for meetings, for a speaker far from you and for sound from a loudspeaker or TV, because it can miss their words.'),
    liveSources, liveSettings, fileSources, transcriptPanel,
    el('p', { class: 'soft' }, 'Ask before you record people. On the free plan Google may use what you send to improve its products, so keep confidential talks out of it. Notes are written by AI and can be wrong. ', el('a', { href: 'terms.html', target: '_blank', rel: 'noopener' }, 'Terms and disclaimers'), '.'));
  const quick = el('section', { class: 'quick-capture', 'aria-label': 'Quick capture' },
    el('p', { class: 'quick-title' }, el('strong', {}, 'Where is the talk?')),
    inExtension ? quickButton('This tab', 'The video or call in the tab beside this panel. Works with earphones.', () => startLive('computer')) : '',
    quickButton('Live Notes', canShare ? 'Live transcript and notes from a person in the room, or from a video or call on this computer' : 'Someone speaking near you: a class, meeting or training', () => chooseAndStart()),
    quickButton('Computer sound', inExtension ? 'The Zoom or Teams app, or another window. Chrome asks what to share.' : canShare ? 'YouTube, Meet, Zoom or any video playing on this computer' : 'Only on a laptop or desktop. On a phone, paste the YouTube link below.',
      () => { if (canShare) startLive('computer', undefined, false); else { toast('On a phone, paste the video’s YouTube link instead.'); ytQuick.focus(); } }),
    quickButton('File', 'A recording or video saved on this device', () => { moreOptions.open = true; mode.value = 'file'; updateMode(); picker.click(); }),
    quickButton('Dictation', 'Your own voice, typed as you speak', () => startDictation()),
    quickButton('Interpreter', 'Hear a speaker in your own language, or talk with someone across two languages', () => { location.hash = '#interpret'; }),
    el('form', { class: 'quick-link row grow', onsubmit: (e) => { e.preventDefault(); addYouTube(ytQuick.value); } }, ytQuick, el('button', {}, inExtension ? 'Open video' : 'Notes from link')),
    focusToggle);
  const demoShelf = el('section', { class: 'demo-shelf' }, el('strong', {}, 'Try NoteSaathi without a key'),
    el('a', { href: '#note-demo-lecture' }, 'Sample bilingual lecture'), el('a', { href: '#note-demo-meeting' }, 'Sample meeting'));

  view.replaceChildren(
    el('h1', {}, 'Start in one click'),
    el('p', { class: 'soft' }, 'Dictation gives you a live transcript. Live Notes creates a saved transcript and rolling notes while you speak.'),
    store.getSettings().key ? '' : el('div', { class: 'notice' }, el('p', {}, store.getSettings().pendingKey ? 'Your key is pasted. One step left: ' : 'One-time setup: the app needs your own free Gemini key. ', el('a', { href: '#settings' }, store.getSettings().pendingKey ? 'tick the box in Settings' : 'Add it in Settings'))),
    live ? el('div', { class: 'notice' }, el('p', {}, 'A talk is being recorded. ', el('a', { href: '#live' }, 'Go back to it'))) : '',
    quick, demoShelf,
    moreOptions,
  );
  updateMode();
}

const AI_NOTE = 'Written by AI from the talk. Check names, numbers and dates before you rely on them.';
const sonioxInUse = (s = store.getSettings()) => s.liveService === 'soniox' ? s.sonioxKey : '';

async function startDictation() {
  if (interpreting()) { toast('Stop the interpreter first.'); location.hash = '#interpret'; return; }
  if (live) { toast('Finish Live Notes before starting Dictation.'); location.hash = '#live'; return; }
  if (dictationSession?.running) { location.hash = '#dictation'; return; }
  if (needKey()) return;
  let stream;
  const opened = await floatForWork();
  try { stream = await LiveCapture.openMicrophone(false, store.getSettings().micId); }
  catch (e) { if (opened) closeFloat(); toast(explain(e)); return; }
  lastTalk = null;
  const capture = new LiveCapture(store.getSettings().key, { focus: false, recording: false, soniox: sonioxInUse() });
  const session = dictationSession = { capture, stream, segments: [], interim: '', state: 'connecting', running: true };
  const on = (name, fn) => capture.addEventListener(name, (e) => fn(e.detail));
  on('segment', (segment) => { session.segments.push(segment); drawDictation(); });
  on('interim', ({ text }) => { session.interim = text; drawDictation(); });
  on('state', ({ state, message }) => { session.state = state; session.message = message; drawDictation(); });
  on('notice', ({ message }) => toast(message));
  on('ended', () => { session.running = false; session.state = 'finished'; updateCaptureDock(); drawDictation(); });
  try {
    await capture.start(stream);
    keepAwake();
    location.hash = '#dictation';
    if (location.hash === '#dictation') showDictation();
    updateCaptureDock();
  } catch (e) {
    session.running = false;
    stream.getTracks().forEach((track) => track.stop());
    updateCaptureDock();
    toast(explain(e));
  }
}

function drawDictation() {
  drawFloat();
  const session = dictationSession;
  if (!session || !$('#dictation-session-status')) return;
  const status = session.running
    ? session.state === 'no-speech' ? 'Listening — no speech detected' : session.state === 'listening' ? 'Listening — live transcript' : session.message || 'Connecting to live transcription…'
    : 'Dictation finished';
  $('#dictation-session-status').textContent = status;
  $('#dictation-session-status').className = `lane-state ${session.state === 'no-speech' ? 'is-warning' : session.running ? 'is-live' : ''}`;
  $('#dictation-session-lines').replaceChildren(...session.segments.map((s, i) => lineItem(s, session.segments[i - 1])));
  $('#dictation-interim').textContent = session.interim || '';
  $('#dictation-stop').hidden = !session.running;
  $('#dictation-start').hidden = session.running;
  $('#dictation-save').disabled = !hasUsableSpeech(session.segments);
  $('#dictation-copy').disabled = !hasUsableSpeech(session.segments);
  $('#dictation-stop').disabled = !!session.finishing;
  $('#dictation-stop').textContent = session.finishing ? 'Finishing…' : 'Finish';
  $('#dictation-summarize').disabled = !hasUsableSpeech(session.segments) || session.running;
  const banner = $('#status-banner');
  if (banner) {
    banner.hidden = false;
    banner.className = `status-banner no-print ${session.running ? session.state === 'no-speech' ? 'is-warning' : 'is-live' : 'is-ready'}`;
    banner.textContent = session.running
      ? session.state === 'no-speech' ? 'Listening — no speech detected. Check your microphone or move closer.' : 'Dictation listening — transcript appears as speech is recognized.'
      : 'Dictation finished. Copy or save the transcript when ready.';
  }
  updateCaptureDock();
}

function showDictation() {
  const session = dictationSession;
  if (!session) {
    view.replaceChildren(el('h1', {}, 'Dictation'), el('p', { class: 'soft' }, 'Live dictation stays in this page until you copy or save the transcript. No audio is recorded.'),
      el('button', { onclick: startDictation }, 'Start dictation'));
    return;
  }
  view.replaceChildren(
    el('div', { class: 'dictation-head' }, el('div', {}, el('h1', {}, 'Dictation'), el('p', { class: 'soft' }, 'Live speech-to-text · audio is not saved')),
      el('div', { class: 'row' },
        el('button', { id: 'dictation-start', hidden: session.running, onclick: startDictation }, 'Start dictation'),
        el('button', { id: 'dictation-stop', class: 'plain', hidden: !session.running, onclick: () => finishDictation(session) }, 'Finish'))),
    el('p', { id: 'dictation-session-status', class: 'lane-state', role: 'status', 'aria-live': 'polite' }),
    el('ul', { id: 'dictation-session-lines', class: 'lines', 'aria-label': 'Dictation transcript' }),
    el('p', { id: 'dictation-interim', class: 'soft interim-text', dir: 'auto', 'aria-live': 'polite' }),
    el('div', { class: 'row no-print' },
      el('button', { id: 'dictation-save', disabled: !hasUsableSpeech(session.segments), onclick: saveDictation }, 'Save transcript to Library'),
      el('button', { id: 'dictation-copy', class: 'plain', disabled: !hasUsableSpeech(session.segments), onclick: async () => {
        try { await navigator.clipboard.writeText(transcriptText(session.segments)); toast('Transcript copied.'); }
        catch { toast('The browser did not allow copying.'); }
      } }, 'Copy transcript'),
      el('button', { id: 'dictation-summarize', class: 'plain', disabled: !hasUsableSpeech(session.segments) || session.running, onclick: () => summarizeDictation(transcriptText(session.segments)) }, 'Make notes from transcript')),
  );
  drawDictation();
}

async function saveDictation() {
  const session = dictationSession;
  if (!session || !hasUsableSpeech(session.segments)) return;
  const save = $('#dictation-save');
  if (save) save.disabled = true;
  await finishDictation(session);
  const note = newNote({ type: 'dictation' }, `Dictation, ${when(Date.now())}`);
  note.segments = session.segments.map((s) => ({ ...s }));
  note.duration = session.capture.elapsed;
  note.status = 'transcribed';
  note.error = '';
  await store.putNote(note);
  openNotes.set(note.id, note);
  dictationSession = null;
  updateCaptureDock();
  location.hash = `#note-${note.id}`;
  toast('Transcript saved to your Library.');
  saveCopy(note);
  await store.putNote(note);
}

async function finishDictation(session) {
  if (!session?.running) return;
  if (!session.finishing) {
    session.finishing = new Promise((resolve) => session.capture.addEventListener('ended', resolve, { once: true }));
    session.capture.stop();
    drawDictation();
  }
  await session.finishing; // the last words can take a few seconds
  wake?.release().catch(() => {});
  wake = null;
}

// The Interpreter has its own file; this is what it needs from the page.
const openInterpreter = () => showInterpreter({
  view, store, toast, explain, needKey, floatForWork, closeFloat,
  busy: () => {
    if (!live && !dictationSession?.running) return false;
    toast(live ? 'Stop Live Notes first.' : 'Finish Dictation first.');
    location.hash = live ? '#live' : '#dictation';
    return true;
  },
  keepAwake: (on = true) => { if (on) keepAwake(); else { wake?.release().catch(() => {}); wake = null; } },
  changed: updateCaptureDock,
  save: async ({ title, segments, duration }) => {
    const note = newNote({ type: 'dictation' }, title);
    Object.assign(note, { segments, duration, status: 'transcribed', renamed: true });
    await store.putNote(note);
    location.hash = `#note-${note.id}`;
    toast('Saved. Press Write these notes for a summary.');
    saveCopy(note);
    await store.putNote(note);
  },
});

async function summarizeDictation(text) {
  if (needKey()) return;
  if (!text.trim()) { toast('Dictate, type or paste some text first.'); return; }
  const note = newNote({ type: 'dictation' }, 'Dictated notes');
  note.segments = parseTranscriptText(text.trim());
  note.status = 'transcribed';
  await store.putNote(note);
  openNotes.set(note.id, note);
  location.hash = `#note-${note.id}`;
  runJob(note, async (signal, onStatus) => {
    onStatus('Summarizing your text…');
    const key = versionKey(note);
    const { text: md, model, complete } = await summarizeText({ key: store.getSettings().key, text, lang: note.lang, style: styleOf(note), signal,
      onWait: (sec, e) => onStatus(`Summarizing your text… ${waitReason(e)}, trying again in ${sec} seconds.`) });
    note.versions[key] = { md, model, complete, edited: false, mine: '' };
    note.title = titleOf(md) || note.title;
    note.status = 'ready';
  });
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
  if (inExtension) { // YouTube's small player, which reports the title and length, does not run inside extensions
    await chrome.tabs.create({ url: `https://www.youtube.com/watch?v=${id}` });
    toast('Press play on the video, then click the NoteSaathi icon at the top right of Chrome.');
    return;
  }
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
  await transcribeAndWrite(note, signal, onStatus);
});

// ---------- Questions, catching up and my own notes ----------
// note.qa holds questions and answers, oldest first; note.mine holds the listener's own notes.
function drawAnswers(note) {
  const list = $('#answers');
  if (!list) return;
  list.replaceChildren(...(note.qa || []).slice().reverse().map((x) => el('div', { class: 'answer' },
    el('p', { class: 'q', dir: 'auto' }, x.q),
    x.a ? el('div', { class: 'md', dir: 'auto', innerHTML: render(x.a) }) : el('p', { class: 'soft', role: 'status' }, 'Thinking…'))));
}

async function askNote(note, question, work) {
  if (needKey()) return;
  if (!note.segments.length) { toast('Nothing has been said yet. Ask again once the talk has started.'); return; }
  note.qa ||= [];
  const item = { q: question, a: '', at: Date.now() };
  note.qa.push(item);
  drawAnswers(note);
  try { item.a = await work(); }
  catch (e) {
    note.qa.splice(note.qa.indexOf(item), 1);
    toast(explain(e));
  }
  drawAnswers(note);
  if (!note.deleted) await store.putNote(note).catch(() => {});
}

function askPanel(note, { isLive = false } = {}) {
  const input = el('input', { type: 'text', id: 'ask-input', dir: 'auto', enterKeyHint: 'send', autocomplete: 'off',
    placeholder: isLive ? 'Ask anything about what is being said…' : 'Ask about this talk, for example: What is the homework?' });
  const send = (e) => {
    e.preventDefault();
    const question = input.value.trim();
    if (!question) return;
    input.value = '';
    askNote(note, question, () => askAboutTalk({ key: store.getSettings().key, segments: note.segments, question, lang: note.lang, focus: !!note.focus }));
  };
  const box = el('section', { class: 'ask no-print' });
  const form = el('form', { class: 'row grow', onsubmit: send }, el('label', { htmlFor: 'ask-input', class: 'hidden' }, 'Question'), input, el('button', {}, 'Ask'));
  if (isLive) box.append(el('div', { class: 'live-ask-row' }, form,
    el('button', { class: 'plain', onclick: () => askNote(note, `What did I miss? (last ${CATCH_UP_MINUTES} minutes)`,
      () => catchUp({ key: store.getSettings().key, segments: note.segments, lang: note.lang, focus: !!note.focus })) }, 'What did I miss?'),
    el('button', { class: 'plain', onclick: () => askNote(note, 'Summary so far',
      () => shortSummary({ key: store.getSettings().key, segments: note.segments, lang: note.lang, focus: !!note.focus })) }, 'Summarise so far')));
  else box.append(form);
  box.append(el('div', { id: 'answers', 'aria-live': 'polite' }));
  return box;
}

let mineTimer;
function mineBox(note) {
  const save = () => { clearTimeout(mineTimer); if (!note.deleted) store.putNote(note).catch((e) => toast(explain(e))); };
  const area = el('textarea', { class: 'mine', id: 'mine', dir: 'auto', value: note.mine || '',
    placeholder: 'Type your own points, questions or reminders. They are added to the final notes, marked ✍.' });
  area.addEventListener('input', () => { note.mine = area.value; clearTimeout(mineTimer); mineTimer = setTimeout(save, 800); });
  area.addEventListener('change', save);
  return el('div', {}, el('label', { htmlFor: 'mine' }, 'My notes'), area);
}

// ---------- Live ----------
// tab: in the extension, take one tab's sound directly. true means the tab in front, false means
// ask with the browser's sharing window (for the Zoom or Teams app, or the whole computer).
async function startLive(type, recording = store.getSettings().keepRecording, tab = inExtension) {
  if (live) { location.hash = '#live'; return; }
  if (interpreting()) { toast('Stop the interpreter first.'); location.hash = '#interpret'; return; }
  if (dictationSession?.running) { toast('Finish the active dictation before starting Live Notes.'); location.hash = '#dictation'; return; }
  if (needKey()) return;
  let stream, title;
  const opened = await floatForWork(); // needs the click, so it comes before the browser's own questions
  // The sound itself is cleaned only for the microphone: shared computer sound is already clean.
  const focusSound = type === 'mic' && store.getSettings().mainOnly;
  try { stream = await (type === 'mic' ? LiveCapture.openMicrophone(focusSound, store.getSettings().micId) : tab ? tabSound(tab === true ? null : tab).then((t) => { title = t.title; return t.stream; }) : computerSound()); }
  catch (e) { if (opened) closeFloat(); toast(explain(e)); return; }
  const micName = type === 'mic' ? micLabel(stream) : '';
  // For a Meet or Zoom call the shared tab has the others' voices; the microphone adds yours.
  let extra = null;
  if (type === 'computer' && store.getSettings().mixMic) {
    try { extra = await LiveCapture.openMicrophone(false, store.getSettings().micId); }
    catch { toast('The microphone could not be added, so only the shared sound is used.'); }
  }

  const note = newNote({ type }, title || `${SOURCE[type]}, ${when(Date.now())}`);
  note.status = 'recording';
  // `recording` off: no sound is saved at all, only the words. On: the sound is kept.
  note.keepAudio = recording;
  note.heard = 0; // seconds of sound loud enough to be speech
  const capture = new LiveCapture(store.getSettings().key, { focus: focusSound, recording, soniox: sonioxInUse() });
  const session = { note, capture, type, micName, interim: '', state: 'connecting', message: '', usedSegments: 0, notesAt: 0, level: 0, saves: [], notesState: 'waiting', scribeState: note.liveScribe || { summary: '', keyPoints: [], decisionsNumbers: [], actionItems: [], openQuestions: [] } };
  live = session;
  lastTalk = null;
  drawShare();
  updateCaptureDock();
  // Other tabs check this lock before treating the note as interrupted.
  navigator.locks?.request(`recording-${note.id}`, () => new Promise((resolve) => { session.release = resolve; }));
  navigator.storage?.persist?.();

  const on = (name, fn) => capture.addEventListener(name, (e) => fn(e.detail));
  on('segment', (s) => {
    note.segments.push(s);
    note.duration = capture.elapsed;
    store.putNote(note).catch((e) => toast(explain(e)));
    drawLines();
    maybeUpdateNotes(session, true);
  });
  on('interim', ({ text }) => { session.interim = text; drawLines(); });
  on('level', ({ level }) => { session.level = level; if (level >= 0.01) note.heard += 0.1; drawMeter(); maybeUpdateNotes(session); });
  on('state', ({ state, message }) => { session.state = state; session.message = message || ''; drawState(); });
  on('recording', ({ part, seq, blob }) => {
    note.hasAudio = true;
    session.saves.push(store.addAudio(note.id, part, seq, blob).catch((e) => toast(explain(e))));
  });
  on('notice', ({ message }) => { toast(message); drawService(); });
  on('ended', ({ lostAudio }) => endLive(session, lostAudio));

  try {
    await store.putNote(note);
    capture.sourceName = micName || (tab ? 'browser tab' : 'shared tab or screen');
    await capture.start(stream, extra);
    session.snapshotTimer = setInterval(() => {
      if (live === session && note.status === 'recording') {
        note.snapshotAt = Date.now();
        store.putNote(note).catch(() => {});
      }
    }, 15000);
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    extra?.getTracks().forEach((t) => t.stop());
    live = null;
    drawShare();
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
  if ((!live && !dictationSession?.running && !interpreting()) || document.visibilityState !== 'visible') return;
  try { wake = await navigator.wakeLock?.request('screen'); } catch { /* low battery; the screen may turn off */ }
}
document.addEventListener('visibilitychange', keepAwake);

async function maybeUpdateNotes(session, finalized = false) {
  const { note, capture } = session;
  if (session.updating || capture.elapsed < (session.retryAt || 0)) return;
  if (capture.elapsed - session.notesAt < (note.liveNotes ? liveNotesEvery(capture.elapsed) : FIRST_NOTES)) return;
  const fresh = note.segments.slice(session.usedSegments);
  const deltaLength = transcriptText(fresh).length;
  if (!enoughSpeech(note.segments) || !hasUsableSpeech(fresh) || deltaLength < (finalized ? 24 : 80)) return;
  session.updating = true;
  session.notesAt = capture.elapsed;
  const count = note.segments.length;
  session.notesState = 'updating';
  drawLiveNotes();
  try {
    const result = await updateLiveScribe({ key: store.getSettings().key, current: session.scribeState, segments: fresh, lang: note.lang, focus: !!note.focus, vocabulary: note.vocabulary || [] });
    session.scribeState = result.state;
    note.liveScribe = result.state;
    note.liveNotes = result.text;
    session.usedSegments = count;
    session.notesError = '';
    session.retryAt = 0;
    session.notesState = 'ready';
    if (!note.deleted) await store.putNote(note);
  } catch (e) { session.notesError = explain(e); session.notesState = 'error'; session.retryAt = capture.elapsed + 10; }
  finally {
    session.updating = false;
    drawLiveNotes();
  }
}

async function endLive(session, lostAudio) {
  const { note } = session;
  await Promise.all(session.saves);
  clearInterval(session.snapshotTimer);
  wake?.release().catch(() => {});
  note.duration = session.capture.elapsed;
  note.lostAudio = lostAudio;
  note.diag = diagText(session.capture);
  // Without a recording, missing sound cannot be fetched again: say so on the note.
  if (lostAudio && !note.hasAudio) note.gap = 'Some sound was not turned into words (the connection dropped or the device was busy), and without a recording it cannot be transcribed again.';
  note.status = 'transcribed';
  live = null;
  lastTalk = note;
  drawShare();
  updateCaptureDock();
  await store.putNote(note);
  session.release?.();
  const watching = location.hash === '#live';
  // With missing speech, the full recording gives better notes than a transcript with holes.
  if ((lostAudio || tooThin(note)) && note.hasAudio) {
    if (!lostAudio) note.focus = false; // the filter may be what lost the words
    transcribeAgain(note);
  } else if (enoughSpeech(note.segments)) processNote(note);
  else {
    // Too little to write from: keep what was heard, write nothing, and say why.
    note.status = 'transcribed';
    note.error = thinMessage(note) + (note.hasAudio ? ' The recording is kept, so you can transcribe it again.' : '');
    saveCopy(note);
    await store.putNote(note);
  }
  if (watching) location.replace(`#note-${note.id}`);
  else toast(enoughSpeech(note.segments) ? 'The talk has ended. Its notes are being written.' : 'The talk ended, but no clear speech was found.');
}

// Recordings made in a browser do not state their length, so the player shows 0:00 and cannot
// jump to a time. Seeking far past the end makes it find the length; then it goes back to the start.
function withLength(audio) {
  audio.addEventListener('loadedmetadata', () => {
    if (audio.duration !== Infinity) return;
    audio.addEventListener('durationchange', function back() {
      if (!Number.isFinite(audio.duration)) return;
      audio.removeEventListener('durationchange', back);
      audio.currentTime = 0;
    });
    audio.currentTime = 1e9;
  }, { once: true });
  return audio;
}

const lineItem = (s, previous, note) => {
  const uncertain = /\[(?:unclear|uncertain|inaudible)/i.test(s.text) || Number(s.confidence) < 0.45;
  const stamp = s.t == null || s.t === previous?.t ? '' : note?.hasAudio
    ? el('button', { class: 'timestamp', title: `Play from ${clock(s.t)}`, onclick: async () => {
      const players = [...document.querySelectorAll('audio[data-note-audio]')].filter((a) => a.dataset.noteAudio === note.id);
      if (!players.length) { toast('The recording is not available on this device.'); return; }
      let offset = s.t;
      let player = players[0];
      for (const candidate of players) {
        if (!Number.isFinite(candidate.duration)) break;
        if (offset <= candidate.duration) { player = candidate; break; }
        offset -= candidate.duration;
      }
      player.currentTime = Math.max(0, offset);
      await player.play().catch(() => toast('Tap the recording player to allow playback.'));
    } }, clock(s.t))
    : clock(s.t);
  return el('li', { class: uncertain ? 'uncertain' : '' },
    el('time', {}, stamp),
    el('p', { dir: 'auto' }, uncertain ? [el('span', { class: 'uncertainty-flag' }, 'Check'), ' ', s.text] : s.text));
};

function showLive() {
  if (!live) { location.replace('#new'); return; }
  view.classList.add('full');
  live.activeTab ||= 'transcript';
  const tab = (name, label) => el('button', { id: `live-tab-${name}`, role: 'tab', 'aria-controls': `live-panel-${name}`, 'aria-selected': String(live.activeTab === name), onclick: () => { live.activeTab = name; showLive(); } }, label);
  const transcript = el('section', { class: 'live-tab-panel', id: 'live-panel-transcript', role: 'tabpanel', 'aria-labelledby': 'live-tab-transcript', hidden: live.activeTab !== 'transcript' },
    el('h2', {}, 'Transcript'), el('ul', { class: 'lines', id: 'lines', 'aria-label': 'Live transcript' }));
  const thoughts = el('section', { class: 'live-tab-panel', id: 'live-panel-mine', role: 'tabpanel', 'aria-labelledby': 'live-tab-mine', hidden: live.activeTab !== 'mine' },
    el('h2', {}, 'My thoughts'), mineBox(live.note));
  const summary = el('section', { class: 'live-tab-panel', id: 'live-panel-summary', role: 'tabpanel', 'aria-labelledby': 'live-tab-summary', hidden: live.activeTab !== 'summary' },
    el('h2', {}, 'Live notes'), el('div', { id: 'live-notes-state', class: 'lane-state', role: 'status', 'aria-live': 'polite' }, 'Waiting for speech…'), el('div', { id: 'live-notes', class: 'md' }));
  view.replaceChildren(
    el('header', { class: 'live-session-heading' }, el('h1', { dir: 'auto' }, live.note.renamed ? live.note.title : 'New note'), el('p', { class: 'soft' }, `Today · ${when(live.note.created)}`)),
    el('div', { class: 'live-transcript-meta' }, el('span', {}, '●'), el('span', { class: 'time', id: 'time' }),
      el('meter', { id: 'meter', min: 0, max: 1, value: 0, 'aria-label': 'Sound level' }),
      store.getSettings().sonioxKey ? el('span', { id: 'service', class: 'soft' }, `Words by ${live.capture.service}`) : ''),
    live.micName ? el('p', { class: 'soft mic-in-use' }, `Microphone: ${live.micName}`) : '',
    el('p', { id: 'live-alert', class: 'warning mic-warning', role: 'alert', hidden: true }),
    el('details', { class: 'diag no-print' }, el('summary', {}, 'Connection details'), el('p', { id: 'diag', class: 'soft' })),
    isEarbud(live.micName) ? el('p', { class: 'warning mic-warning', role: 'alert' }, EARBUD_HELP) : '',
    live.type === 'mic' && canShareSound() ? el('div', { class: 'switch-source' },
      el('p', { id: 'source-help', class: 'warning mic-warning', role: 'alert', hidden: true }),
      el('button', { class: 'plain', onclick: switchToComputer }, 'Is the talk playing on this computer? Use its sound instead')) : '',
    el('div', { class: 'tabs live-tabs', role: 'tablist', 'aria-label': 'Live session views' }, tab('mine', 'My thoughts'), tab('transcript', 'Transcript'), tab('summary', 'Live notes')),
    transcript, thoughts, summary,
    el('footer', { class: 'live-controls no-print' },
      el('p', { class: 'soft consent' }, live.note.keepAudio
        ? 'The sound is being recorded on this device. Ask before recording others.'
        : 'Nothing is recorded: only the words are kept. Ask before taking notes of others.', inExtension ? ' Keep this panel open until you press Stop.' : ''),
      el('div', { class: 'live-action-row' },
        el('div', { class: 'live-action-status' }, el('span', { id: 'state', class: 'lane-state', role: 'status', 'aria-live': 'polite' }),
          el('span', {}, live.note.keepAudio ? 'Recording is kept' : 'Recording not kept')),
        el('div', { class: 'livebar buttons' },
          el('button', { class: 'plain', id: 'float-again', hidden: !canFloat || floating(), title: 'A small window that stays in view when you minimize the browser', onclick: () => openFloat() }, 'Keep on top'),
          el('button', { class: 'plain', id: 'pause', onclick: () => live?.capture.setPaused(!live.capture.paused) }, 'Pause'),
          el('button', { id: 'stop', onclick: () => live?.capture.stop() }, 'Stop'))),
      askPanel(live.note, { isLive: true })),
  );
  drawState(); drawLines(); drawMeter(); drawLiveNotes(); drawAnswers(live.note);
}

// The microphone cannot hear a video playing on the same laptop (its echo cancelling removes
// the speakers' sound). Switch the running note to the computer's own sound.
async function switchToComputer() {
  if (!live) return;
  let stream;
  try { stream = inExtension ? (await tabSound()).stream : await computerSound(); }
  catch (e) { toast(explain(e)); return; }
  if (!live) { stream.getTracks().forEach((t) => t.stop()); return; }
  await live.capture.switchSource(stream);
  live.capture.sourceName = 'shared tab or screen';
  Object.assign(live, { type: 'computer', micName: '', state: 'listening', message: '' });
  live.note.source = { type: 'computer' };
  store.putNote(live.note).catch((e) => toast(explain(e)));
  toast('Now listening to the computer’s sound.');
  showLive();
}

function diagText(capture) {
  const d = capture.diag || {};
  return [`Source: ${capture.sourceName || 'unknown'}${capture.extra ? ' + microphone' : ''}`,
    `sound sent: ${Math.round(capture.elapsed)} s`, `live service: ${d.switched ? 'Soniox, then Google' : capture.service}`, `sessions opened: ${d.sessions || 0}`, `replies: ${d.messages || 0}`, `words received: ${d.words || 0}`,
    d.closes?.length ? `closed with: ${d.closes.join(', ')}` : '', d.last ? `last problem: ${d.last}` : '',
    capture.recordingEnabled ? 'recording: on' : 'recording: off'].filter(Boolean).join(' · ');
}

const STATES = {
  connecting: 'Connecting…', listening: 'Listening', paused: 'Paused', finishing: 'Finishing the last words…',
  'no-speech': 'Listening — almost no sound', 'no-words': 'Listening — no words recognised yet',
  reconnecting: 'Connection lost. Still recording, and reconnecting. If the internet stays off, the notes are made from the recording when it is back.',
};
function drawState() {
  drawFloat();
  if (!live || !$('#state')) return;
  const banner = $('#state');
  banner.textContent = live.state === 'recording-only'
    ? live.capture.recordingEnabled ? `${live.message} Still recording; the app will transcribe it when you stop.` : `${live.message} Nothing is being recorded.`
    : (live.message || STATES[live.state]);
  const warn = live.state === 'no-speech' || live.state === 'no-words';
  const help = $('#source-help');
  if (help) {
    help.hidden = !warn;
    help.textContent = 'No words are coming through. A laptop microphone cancels the laptop’s own speakers, so it cannot hear a video playing on this computer. Press the button below and choose the tab with the video, with “Share tab audio” turned on. Nothing said so far is lost.';
  }
  // The status line under the buttons is hidden on this screen, so problems are shown at the top.
  const alert = $('#live-alert');
  if (alert) {
    const problem = (warn && !help) || ['reconnecting', 'recording-only'].includes(live.state);
    alert.hidden = !problem;
    const computerHelp = live.type === 'computer' && warn
      ? 'No words are coming through. Check that the tab with the video was shared, with “Share tab audio” turned on, and that the video is playing with its sound on.' : '';
    const stopped = live.capture.recordingEnabled ? `${live.message} Still recording; the app will transcribe it when you stop.` : `${live.message} The live service stopped listening and nothing is being recorded, so words from now on are lost. Stop, fix the problem, and start again.`;
    if (problem) alert.textContent = live.state === 'recording-only' ? stopped : (computerHelp || live.message || STATES[live.state]);
  }
  banner.className = `soft lane-state ${warn ? 'is-warning' : live.state === 'listening' ? 'is-live' : ''}`;
  const globalBanner = $('#status-banner');
  if (globalBanner) {
    globalBanner.hidden = false;
    globalBanner.className = `status-banner no-print ${warn ? 'is-warning' : 'is-live'}`;
    globalBanner.textContent = warn ? live.message : live.notesState === 'updating' ? 'Live notes updating…' : 'Listening — transcript is live.';
  }
  const notesState = $('#live-notes-state');
  if (notesState) notesState.textContent = live.notesState === 'updating' ? 'Live notes updating…' : live.notesState === 'ready' ? 'Live notes updating as speech arrives' : live.state === 'no-speech' ? 'No speech detected' : 'Listening for speech…';
  $('#pause').textContent = live.capture.paused ? 'Resume' : 'Pause';
  $('#pause').disabled = live.state === 'finishing';
  $('#stop').disabled = live.state === 'finishing';
}
function drawService() {
  if (live && $('#service')) $('#service').textContent = `Words by ${live.capture.service}`;
}
function drawMeter() {
  if (!live || !$('#meter')) return;
  $('#meter').value = Math.min(1, Math.sqrt(live.level) * 1.8);
  const time = clock(live.capture.elapsed);
  if ($('#time').textContent !== time) {
    $('#time').textContent = time;
    if ($('#diag')) $('#diag').textContent = diagText(live.capture);
  }
}
function drawLines() {
  drawFloat();
  const list = $('#lines');
  if (!live || !list) return;
  const { segments } = live.note;
  // Follow the talk only if the reader is already at the bottom of the page.
  const atEnd = innerHeight + scrollY > document.documentElement.scrollHeight - 120;
  const rows = segments.slice(-40).map((s, i, all) => lineItem(s, all[i - 1]));
  if (live.interim) rows.push(el('li', { class: 'interim' }, el('time'), el('p', { dir: 'auto' }, live.interim)));
  if (!rows.length) rows.push(el('li', {}, el('time'), el('p', { class: 'soft' }, 'Words appear here as they are spoken.')));
  list.replaceChildren(...rows);
  const typing = /^(mine|ask-input)$/.test(document.activeElement?.id);
  if (atEnd && segments.length && !typing) scrollTo(0, document.documentElement.scrollHeight);
}
function drawLiveNotes() {
  const box = $('#live-notes');
  if (!live || !box) return;
  if (live.note.liveNotes) box.innerHTML = render(live.note.liveNotes);
  else box.replaceChildren(el('p', { class: 'soft' }, 'Live notes appear when enough transcript text is available. The transcript shows words as they are recognized.'));
  if (live.notesError) box.append(el('p', { class: 'soft' }, `Notes could not update: ${live.notesError}`));
  const state = $('#live-notes-state');
  if (state) state.textContent = live.notesState === 'updating' ? 'Live notes updating…' : live.notesState === 'ready' ? 'Live notes updating as speech arrives' : live.state === 'no-speech' ? 'No speech detected' : 'Waiting for enough speech to create notes';
}

// ---------- Note ----------
async function loadNote(id) {
  if (DEMOS[id]) return structuredClone(DEMOS[id]);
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
  const banner = $('#status-banner');
  if (banner) {
    banner.hidden = false;
    const activeJob = jobs.get(id);
    banner.className = `status-banner no-print ${activeJob ? 'is-live' : note.versions[versionKey(note)] ? 'is-ready' : note.liveNotes ? 'is-live' : 'is-warning'}`;
    banner.textContent = activeJob ? activeJob.status : note.versions[versionKey(note)] ? 'Notes ready' : note.liveNotes ? 'Live notes saved. Final notes are available from the transcript.' : note.error || 'No speech detected';
  }
  if (live?.note === note) { location.replace('#live'); return; }

  const version = note.versions[versionKey(note)];
  const job = jobs.get(id);
  const lang = languageSelect('note-lang', note.lang);
  lang.disabled = !!job;
  lang.addEventListener('change', async () => { note.lang = lang.value; await store.putNote(note); showNote(id); });

  const style = styleSelect('note-style', styleOf(note));
  style.disabled = !!job || !!note.demo;
  style.addEventListener('change', async () => { note.style = style.value; await store.putNote(note); showNote(id); });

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
  const summaryTools = summaryToolbar(note);
  rest.push(
    el('div', { class: 'no-print choices' },
      el('div', {}, el('label', { htmlFor: 'note-lang' }, 'Notes language'), lang),
      el('div', {}, el('label', { htmlFor: 'note-style' }, 'Kind of notes'), style)),
    summaryTools,
    el('div', { class: 'tabs', role: 'tablist' }, ...[['notes', 'Notes'], ['transcript', 'Transcript'], ['mine', 'My notes'], ['ask', 'Ask']].map(([key, label]) =>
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

  if (pendingSummaryPreset?.id === id) {
    const preset = pendingSummaryPreset.style;
    pendingSummaryPreset = null;
    const select = $('select', summaryTools);
    const button = $('button', summaryTools);
    if (select && button) { select.value = preset; button.click(); }
  }

  if (tab === 'mine') {
    panel.append(mineBox(note), el('p', { class: 'soft' }, version
      ? 'To add changes here to the notes, open Notes and press Write again.'
      : 'These are added to the notes when they are written.'));
  } else if (tab === 'ask') {
    if (note.demo) panel.append(el('p', { class: 'soft' }, 'Demo answer · based only on this sample transcript.'), el('div', { class: 'answer', dir: 'auto' }, DEMO_ANSWERS[note.id]));
    else panel.append(el('p', { class: 'soft' }, 'Answers come only from what was said, with the time it was said.'), askPanel(note));
  } else if (tab === 'transcript') {
    if (note.segments.length) panel.append(el('ul', { class: 'lines' }, ...note.segments.map((s, i) => lineItem(s, note.segments[i - 1], note))));
    else panel.append(el('p', { class: 'soft' }, note.error || (note.status === 'new' ? 'No transcript yet.' : 'No words were recognised.')));
    if (note.gap) panel.append(el('p', { class: 'soft' }, note.gap));
    if (note.diag) panel.append(el('details', { class: 'diag no-print' }, el('summary', {}, 'Connection details'), el('p', { class: 'soft' }, note.diag)));
  } else if (version) {
    panel.append(el('div', { class: 'md', innerHTML: render(version.md) }));
    if ((note.mine || '').trim() !== (version.mine || '').trim() && !version.edited) panel.append(el('p', { class: 'soft no-print' }, 'Your own notes have changed since these were written. Press Write again to add them.'));
    if (!version.complete) panel.append(el('p', { class: 'soft' }, 'Google stopped before the end, so these notes may be cut short. Write them again to retry.'));
    if (note.gap) panel.append(el('p', { class: 'notice' }, note.gap));
    panel.append(el('p', { class: 'soft ai-note' }, AI_NOTE));
    if (version.model === MODELS.fast) panel.append(el('p', { class: 'soft no-print' }, 'Written with the lighter model because the better one was not available or had reached its free limit.'));
  } else if (note.liveNotes || note.talkNotes) {
    panel.append(el('p', { class: 'soft' }, 'Notes made during the talk. Final notes are written from the whole transcript; these stay available.'), el('div', { class: 'md', innerHTML: render(note.liveNotes || note.talkNotes) }));
  } else if (!job && note.segments.length) panel.append(el('p', { class: 'soft' }, enoughSpeech(note.segments) || note.source.type === 'dictation' ? 'Not written yet in this language and style.' : thinMessage(note)));
  // The notes made during the talk stay one tap away under the final version.
  const during = note.talkNotes || note.liveNotes;
  if (version && during && tab === 'notes') panel.append(el('details', { class: 'talk-notes no-print' }, el('summary', {}, 'Notes made during the talk'), el('div', { class: 'md', innerHTML: render(during) })));

  if (tab === 'ask') drawAnswers(note);
  if (frame && note.autoStart) {
    note.autoStart = false;
    startYouTube(note, frame);
  } else if (!job && (tab === 'notes' || tab === 'transcript')) {
    const actions = await noteActions(note, version, tab);
    if (mine === shown) panel.after(actions);
  }
}

function transcriptFingerprint(segments) {
  let h = 2166136261;
  for (const c of transcriptText(segments)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

function summaryToolbar(note) {
  const style = el('select', { 'aria-label': 'Summary style' },
    el('option', { value: 'brief' }, 'Brief'), el('option', { value: 'executive' }, 'Executive'), el('option', { value: 'actions' }, 'Action Items'),
    el('option', { value: 'lecture' }, 'Lecture + Flashcards/Questions'), el('option', { value: 'lab' }, 'Lab / SOP'), el('option', { value: 'actionTable' }, 'Action Table'));
  const key = `${note.lang}:${transcriptFingerprint(note.segments)}`;
  const out = el('div', { class: 'summary-output md', 'aria-live': 'polite' });
  const cached = note.summaryCache?.[key]?.[style.value];
  if (cached) out.innerHTML = render(cached.text);
  const button = el('button', { onclick: async () => {
    const preset = style.value;
    const hit = note.summaryCache?.[key]?.[preset];
    if (hit) { out.innerHTML = render(hit.text); return; }
    if (note.demo) { out.innerHTML = render(demoSummary(note.id, preset)); return; }
    if (needKey()) return;
    if (!hasUsableSpeech(note.segments)) { out.textContent = 'No speech detected in this transcript.'; return; }
    button.disabled = true;
    out.textContent = 'Summarizing transcript…';
    try {
      const result = await summarizeTranscript({ key: store.getSettings().key, segments: note.segments, lang: note.lang, style: preset,
        onWait: (sec, e) => { out.textContent = `Summarizing transcript… ${waitReason(e)}, trying again in ${sec} seconds.`; } });
      note.summaryCache ||= {};
      note.summaryCache[key] ||= {};
      note.summaryCache[key][preset] = { text: result.text, model: result.model, at: Date.now() };
      await store.putNote(note);
      out.innerHTML = render(result.text);
    } catch (e) { out.textContent = explain(e); }
    finally { button.disabled = false; }
  } }, 'Summarize');
  return el('section', { class: 'summary-toolbar no-print' }, el('div', { class: 'row grow' }, el('strong', {}, 'Summarize transcript'), style, button), out);
}

function demoSummary(id, preset) {
  const lecture = id === 'demo-lecture';
  const content = {
    brief: lecture ? 'Rainwater harvesting can support groundwater recharge. Rooftop yield depends on roof area and rainfall; compare recharge pits with storage tanks.' : 'The team chose six raised beds and a phase-one budget below ₹12,000. Compost and water access need follow-up.',
    executive: lecture ? 'The lecture recommends local rainwater harvesting as one response to falling groundwater. It compares infiltration and storage approaches and flags cost and rainfall as local variables.' : 'The meeting set a six-bed pilot under ₹12,000. Named follow-ups are assigned to Asha and Ravi; sunlight and the exam calendar remain unresolved.',
    actions: lecture ? '- Compare a percolation pit and storage tank.\n- Estimate local roof yield using rainfall data.\n- Clarify the exact cost figure.' : '- Asha: check compost availability by Friday.\n- Ravi: confirm the school water connection.\n- Check the exam calendar and north-wall sunlight.',
    lecture: '- **Concept:** recharge pits help rainwater percolate.\n- **Example:** a 100 m² roof may collect about 80,000 litres annually, depending on rainfall.\n- **Flashcard:** What is one difference between a recharge pit and a tank? A pit supports infiltration; a tank stores water.\n- **Question:** What local factors change rooftop yield?',
    lab: '## Purpose\nReview local rainwater collection options.\n\n## Procedure\n1. Compare rooftop collection and recharge methods.\n2. Estimate yield from local rainfall and roof area.\n\n## Unknowns\nThe cost figure is unclear; verify it before planning.',
    actionTable: lecture ? '| Task | Owner | Due |\n|---|---|---|\n| Compare pit and tank methods | Students | Not stated |\n| Verify cost estimate | Not stated | Not stated |' : '| Task | Owner | Due |\n|---|---|---|\n| Check compost | Asha | Friday |\n| Confirm water connection | Ravi | Not stated |\n| Check exam dates and sunlight | Not stated | Not stated |',
  };
  return `## ${preset === 'lecture' ? 'Lecture + Flashcards / Questions' : preset === 'lab' ? 'Lab / SOP' : preset === 'actionTable' ? 'Action Table' : preset === 'actions' ? 'Action Items' : preset[0].toUpperCase() + preset.slice(1)}\n\n${content[preset] || content.brief}`;
}

async function noteActions(note, version, tab) {
  const box = el('div', { class: 'no-print' });
  const row = el('div', { class: 'row' });
  const icons = iconBar();
  box.append(el('h2', {}, 'Use this note'), row, icons.bar);
  // The next step stays a button with words; everything else is an icon that explains itself.
  const button = (label, onclick, cls = 'plain') => (cls === 'plain' && hasIcon(label) ? icons.add(label, onclick) : row.append(el('button', { class: cls, onclick }, label)));
  const text = () => {
    if (tab === 'transcript') return transcriptText(note.segments);
    const notes = version?.md || note.liveNotes;
    return notes && `${notes}\n\n*${AI_NOTE}*`; // people who receive the file need to know it too
  };
  const write = () => { if (!needKey()) runJob(note, (signal, onStatus) => writeInto(note, signal, onStatus)); };

  if (note.status === 'new') button(note.partsDone ? 'Continue' : 'Try again', () => { if (!needKey()) processNote(note); }, '');
  else if (!version) button(note.error || note.draft ? 'Continue' : 'Write these notes', write, '');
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
  if (!note.demo) button('Rename', () => renameNote(note));
  if (version) {
    button('Write again', async () => {
      if (version.edited && !(await confirmAction('Writing the notes again replaces your edits in this language.', 'Replace'))) return;
      write();
    });
  }
  if (text() && tab === 'notes') button('Report a problem', () => reportDialog({ about: note.title, content: text() }));
  if (!note.demo) button('Delete', async () => {
    if (!(await confirmAction(`Delete “${note.title}” with its transcript and recording? This cannot be undone. Word copies in your Downloads folder stay.`, 'Delete'))) return;
    note.deleted = true;
    drawCopyBar();
    await store.deleteNote(note.id);
    openNotes.delete(note.id);
    location.hash = '#library';
  });

  if (note.source.type === 'mic' || note.source.type === 'computer') {
    const parts = await store.getAudioParts(note.id);
    if (parts.length) {
      const size = parts.reduce((n, b) => n + b.size, 0) / 1e6;
      const ext = parts[0].type.includes('mp4') ? 'm4a' : 'webm';
      box.append(el('h2', {}, 'Recording'), ...parts.map((b, i) => withLength(el('audio', { controls: true, preload: 'metadata', src: URL.createObjectURL(b), 'data-note-audio': note.id, 'data-audio-part': i }))),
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
  freshClick = false;
  try { sessionStorage.setItem(FIRST_FILE, '1'); } catch { /* storage blocked */ }
  const url = URL.createObjectURL(blob);
  const dot = name.lastIndexOf('.');
  el('a', { href: url, download: safeName(name.slice(0, dot)) + name.slice(dot) }).click(); // a long title must not cut off “.docx”
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------- Library ----------
async function showLibrary() {
  const mine = ++shown;
  const notes = await store.listNotes();
  if (mine !== shown) return;
  const index = [...Object.values(DEMOS), ...notes].map((n) => [n, [n.title, dateWords(n), ...Object.values(n.versions).map((v) => v.md), ...n.segments.map((s) => s.text), ...(n.tags || [])].join('\n').toLowerCase()]);
  const list = el('div', { 'aria-live': 'polite' });
  const progress = (n) => (n.demo ? 'Sample' : jobs.has(n.id) ? 'Working…' : live?.note.id === n.id ? 'Recording' : n.status === 'ready' ? 'Ready' : n.error ? 'Interrupted · Continue' : 'Notes not finished');
  const sourceBadge = (n) => n.demo ? 'Demo' : ({ mic: 'Live', computer: 'Live', file: /video/i.test(n.source.name || '') ? 'Video' : 'Audio', youtube: 'YouTube', dictation: 'Transcript' }[n.source.type] || 'Live');
  const scriptTags = (n) => {
    const text = n.segments.map((s) => s.text).join('');
    const tags = [];
    if (/[A-Za-z]/.test(text)) tags.push(/[\u0900-\u097F]/.test(text) ? 'Hinglish' : 'EN');
    if (/[\u0900-\u097F]/.test(text)) tags.push('HI');
    if (/[\u0600-\u06FF]/.test(text)) tags.push('UR');
    return tags.length ? tags : [n.lang?.toUpperCase() || 'Language unset'];
  };
  const card = (n) => {
    const tags = [sourceBadge(n), n.duration ? clock(n.duration) : 'Duration pending', ...scriptTags(n), progress(n)];
    const open = el('a', { class: 'card-title', href: `#note-${n.id}` }, el('strong', { dir: 'auto' }, n.title), el('span', { class: 'soft' }, when(n.created)));
    const actions = el('div', { class: 'row card-actions' },
      el('a', { class: 'button', href: `#note-${n.id}` }, 'Open'),
      el('button', { class: 'plain', onclick: () => {
        pendingSummaryPreset = { id: n.id, style: 'actions' };
        location.hash = `#note-${n.id}`;
      } }, 'Action Items'),
      el('button', { class: 'plain', onclick: () => {
        const content = n.versions?.[n.lang]?.md || n.liveNotes || transcriptText(n.segments);
        download(new Blob([content], { type: 'text/markdown' }), `${n.title}.md`);
      } }, 'Export'));
    return el('article', { class: 'session-card' }, open, el('div', { class: 'tag-row' }, ...tags.map((t) => el('span', { class: 'tag' }, t))), actions);
  };
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const found = index.filter(([, text]) => text.toLowerCase().includes(q)).map(([n]) => n);
    list.replaceChildren(...byDate(found).map(([name, some]) => el('section', { class: 'day-group' }, el('h3', {}, name, el('span', { class: 'soft' }, ` (${some.length})`)), el('div', { class: 'cards' }, ...some.map(card)))));
    if (!found.length) list.append(el('p', { class: 'soft' }, notes.length ? 'Nothing matches that search.' : 'Your notes will be listed here.'));
  };
  const search = el('input', { type: 'search', placeholder: 'Search words or a date, such as 26 December', 'aria-label': 'Search all sessions', oninput: draw });
  const pending = notes.filter((n) => !['ready', 'transcribed'].includes(n.status) || n.error || n.waitOnline);
  const resume = el('div', { class: 'resume-strip' }, el('strong', {}, pending.length ? `${pending.length} session${pending.length === 1 ? '' : 's'} need attention` : 'All sessions are up to date'),
    ...pending.slice(0, 4).map((n) => el('a', { href: `#note-${n.id}` }, `${n.title} · ${n.error?.includes('limit') ? 'Daily limit · Continue' : 'Resume / Continue'}`)));
  const qInput = el('input', { type: 'search', placeholder: 'Ask across your saved sessions', 'aria-label': 'Question across sessions' });
  const qAnswer = el('div', { class: 'answer md', role: 'status', 'aria-live': 'polite' });
  const askAcross = el('form', { class: 'row grow cross-ask', onsubmit: async (e) => {
    e.preventDefault();
    if (!qInput.value.trim() || needKey()) return;
    const sources = notes.filter((n) => hasUsableSpeech(n.segments));
    if (!sources.length) { qAnswer.textContent = 'Add or capture a transcript first.'; return; }
    qAnswer.textContent = 'Searching your local transcripts…';
    try { const result = await askAcrossSessions({ key: store.getSettings().key, sessions: sources, question: qInput.value.trim(), lang: defaultLanguage() }); qAnswer.innerHTML = render(result.text); }
    catch (e2) { qAnswer.textContent = explain(e2); }
  } }, qInput, el('button', {}, 'Ask'));
  const backupInput = el('input', { type: 'file', accept: 'application/json,.json', hidden: true });
  backupInput.addEventListener('change', async () => {
    try {
      const payload = JSON.parse(await backupInput.files[0].text());
      if (payload.schemaVersion !== 1 || !Array.isArray(payload.notes)) throw new Error('This is not a NoteSaathi workspace backup.');
      for (const original of payload.notes) {
        const hasVersions = Object.keys(original?.versions || {}).length > 0;
        if (!original || !Array.isArray(original.segments) || typeof original.title !== 'string' || (!hasVersions && !original.segments.length)) continue;
        const restored = { ...original, id: crypto.randomUUID(), created: Number(original.created) || Date.now(), status: hasVersions ? 'ready' : 'transcribed', restoredFrom: payload.createdAt, hasAudio: false };
        delete restored.error; delete restored.waitOnline; delete restored.backup; delete restored.draft; delete restored.lostAudio;
        await store.putNote(restored);
      }
      toast('Workspace text restored. Audio is not included in JSON backups.');
      showLibrary();
    } catch (err) { toast(`Could not import backup: ${err.message}`); }
    finally { backupInput.value = ''; }
  });
  const storage = el('span', { class: 'tag', role: 'status' }, 'Checking local storage…');
  Promise.all([navigator.storage?.estimate?.(), navigator.storage?.persisted?.()]).then(([estimate, persistent]) => {
    const used = estimate?.usage ? `${(estimate.usage / 1048576).toFixed(1)} MB used` : 'Local storage';
    storage.textContent = `${used} · ${persistent ? 'persistence requested' : 'browser may evict data; export a backup'}`;
    storage.classList.toggle('warning', !persistent);
  }).catch(() => { storage.textContent = 'Browser storage may be cleared; export a backup'; storage.classList.add('warning'); });
  const exportBackup = el('button', { class: 'plain', onclick: async () => {
    const safeNotes = notes.map((n) => {
      const { error, waitOnline, backup, draft, deleted, ...safe } = n;
      return safe;
    });
    download(new Blob([JSON.stringify({ app: 'NoteSaathi', schemaVersion: 1, createdAt: new Date().toISOString(), includesAudio: false, notes: safeNotes }, null, 2)], { type: 'application/json' }), 'NoteSaathi-workspace.json');
  } }, 'Export workspace JSON');
  const importBackup = el('button', { class: 'plain', onclick: () => backupInput.click() }, 'Import workspace JSON');
  view.replaceChildren(el('h1', {}, 'Your sessions'),
    el('section', { class: 'health-strip' }, storage, exportBackup, importBackup, backupInput),
    pending.length ? resume : '',
    el('section', { class: 'cross-search' }, el('h2', {}, 'Search and ask across sessions'), search, askAcross, qAnswer),
    el('div', { class: 'library-heading' }, el('h2', {}, 'Library'), el('a', { class: 'button', href: '#new' }, 'New capture')),
    list,
    el('p', { class: 'soft' }, 'Notes and transcripts are stored in this browser, and each session saves a Word copy to your Downloads folder unless you turn that off. Export a workspace backup before clearing site data. Safari may remove website data after inactivity.'));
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
    q('Why am I asked for the key again?', 'The key is kept separately for each web address, each browser and each Chrome profile, so use the same one every time. Private (Incognito) windows and a browser set to clear site data when it closes forget it. If your browser offers to save the key as a password, choose Save: NoteSaathi can then bring it back.'),
    q('Which sources work?', 'Listen: a person speaking in the room. Share: Zoom, Meet, Teams or a playing video on a laptop. Choose file: audio or video up to 2 GB. YouTube: public videos.'),
    q('What does “Only the main speaker” do?', 'It is for a noisy place with other people talking near you, and it is off to begin with. Leave it off for meetings, for a speaker far from you and for sound from a loudspeaker or TV, because it can miss their words.'),
    q('What are the two kinds of notes?', 'Summary by topic groups what was said under clear headings and ends with next steps. Study notes explain terms and tasks. You can switch between them on any note.'),
    inExtension ? q('How do I take notes from a video or call?', 'Open it in a Chrome tab and click the NoteSaathi icon at the top right of Chrome. Notes start in this panel. Keep the panel open, and press Stop when you have finished. For the Zoom or Teams app, use Computer sound on the Home page.') : '',
    q('Why does the browser ask what to share?', 'For your safety, browsers never let a website listen to other tabs without asking. NoteSaathi asks once: after that, new notes use the same share until you press Stop sharing or close NoteSaathi. To move to another video, open it in the same tab, or press “Share this tab instead” at the top of the other tab. A YouTube link pasted on the Home page needs no sharing.'),
    inExtension ? '' : q('Can I minimize the window while it takes notes?', 'Yes, in Chrome and Edge on a computer. When you start, a small NoteSaathi window opens and stays on top of everything. It shows the newest words and has a Stop button. To open it yourself, tap the notebook at the bottom right and choose Stay on top. Minimize the main window, but do not close it: closing it stops the notes. You can turn this off with “Keep a small window on top”.'),
    q('What does the Interpreter do?', 'It translates while someone is speaking. “Listen to a speaker” gives you a voice and text in your language, from the room or from a call or video on this computer. “Talk with someone” translates both ways between two people. More than 80 languages have a voice; other languages appear as text, and rare ones can contain more mistakes. It uses Google’s service and saves nothing unless you press Save to my notes.'),
    q('Is a recording kept?', 'Not unless you ask. Live Notes keeps only the words. Turn on “Keep a recording of the sound” under More capture options to save the sound on this device, so you can play it or transcribe it again later. Dictation never saves sound.'),
    q('Can I make notes without recording?', 'Yes. Dictation saves no sound. You can also open More capture options, choose Paste/Import transcript, and paste or type your text.'),
    q('Why are live notes delayed?', 'The words appear as they are spoken. The first notes follow after about 15 seconds of speech, then update every 20 seconds at first and less often in a long talk, to stay inside Google’s free daily limit.'),
    q('How long can a class be?', 'Classes of an hour and trainings of 3 to 4 hours work. Long sessions are written hour by hour. If Google’s free daily limit runs out, press Continue the next day.'),
    q('Does it work without internet?', 'Recording keeps going without internet. The notes are made automatically when the internet is back, as long as NoteSaathi is open.'),
    q('How do I save to Google Drive or send by WhatsApp?', 'Open a note and press Save or share, then pick Drive, WhatsApp, Gmail or another app. Download Word saves a .docx file on this device.'),
    q('What if my browser forgets my notes?', 'Some browsers are set to delete a website’s data when they close, and NoteSaathi cannot see that setting. So after each session it saves a Word copy to your Downloads folder, with the notes and all the words. When the browser does not allow that by itself, NoteSaathi shows a bar with a Save Word copy button. You can turn the copy off under More capture options. On an iPhone or iPad it is off to begin with.'),
    q('My phone locked and the recording stopped.', 'Live notes need the screen on. For a locked phone, record with the phone’s voice recorder and add the file with Choose file.'),
    q('Who can see my notes?', 'Your notes, recordings and key stay on this device: in this browser, and as Word copies in your Downloads folder. What you transcribe is sent to Google Gemini, and the live sound to Soniox if you chose it in Settings. On the free plan Google may use it to improve its products. NoteSaathi is for people aged 18 and over.'),
    el('div', { class: 'row' },
      el('button', { onclick: () => reportDialog({ feedback: true }) }, 'Send feedback'),
      el('a', { class: 'button plain', href: 'privacy.html', target: '_blank', rel: 'noopener' }, 'Privacy policy'),
      el('a', { class: 'button plain', href: 'terms.html', target: '_blank', rel: 'noopener' }, 'Terms and disclaimers')),
  );
}

// ---------- Settings ----------
// The browser's own password manager can hold a second copy of the key, if the user agrees when
// the browser asks. It survives cleared site data and lets the app open ready to use.
const KEY_ID = 'NoteSaathi Gemini key';
const canKeepKey = () => !inExtension && !CONFIG.proxyBase && 'PasswordCredential' in window && !!navigator.credentials;
async function rememberKey(value) {
  if (!canKeepKey()) return;
  try { await navigator.credentials.store(new PasswordCredential({ id: KEY_ID, name: KEY_ID, password: value })); }
  catch { /* the user said no, or the browser does not offer it */ }
}
async function restoreKey(mediation) {
  if (!canKeepKey() || store.getSettings().key) return false;
  const found = await navigator.credentials.get({ password: true, mediation }).catch(() => null);
  if (found?.id !== KEY_ID || !found.password || store.getSettings().key) return false;
  // It is stored only after the conditions were accepted.
  store.saveSettings({ key: found.password, pendingKey: '', accepted: true });
  return true;
}

function showSettings() {
  const s = store.getSettings();
  const proxy = !!CONFIG.proxyBase;
  const key = el('input', { type: 'password', id: 'key', value: s.key || s.pendingKey, autocomplete: 'off', spellcheck: false });
  const keyState = el('p', { class: 'soft', id: 'key-state', role: 'status' });
  // The key is kept as soon as it is pasted and used as soon as the box is ticked, so leaving
  // this page without pressing Save does not lose it.
  const keepKey = () => {
    const value = key.value.trim();
    const now = store.getSettings();
    if (value.length >= 20 && !/\s/.test(value)) {
      if (agree.checked) { if (value !== now.key) store.saveSettings({ key: value, pendingKey: '', accepted: true }); }
      else if (value !== now.key) store.saveSettings({ pendingKey: value });
    }
    const saved = store.getSettings();
    keyState.textContent = saved.pendingKey ? 'One step left: tick the box below.' : saved.key ? `Your key is saved in this browser. You do not need to paste it again.${inExtension ? ' Now go to the tab with your video and click the NoteSaathi icon.' : ''}` : '';
  };
  const vocabulary = el('textarea', { id: 'vocabulary', rows: 4, value: s.vocabulary || '', placeholder: 'BIS, IS 456, speaker names, acronyms…' });
  const agree = el('input', { type: 'checkbox', id: 'agree', checked: s.accepted });
  key.addEventListener('input', keepKey);
  agree.addEventListener('change', keepKey);
  keepKey();
  const service = el('select', { id: 'live-service' },
    el('option', { value: 'google' }, 'Google (free with your Gemini key)'), el('option', { value: 'soniox' }, 'Soniox (paid, with your own Soniox key)'));
  service.value = s.liveService;
  const sonioxKey = el('input', { type: 'password', id: 'soniox-key', value: s.sonioxKey, autocomplete: 'off', spellcheck: false });
  const sonioxState = el('p', { class: 'soft', id: 'soniox-state', role: 'status' });
  const sonioxBox = el('div', {});
  // Kept at once, like the Gemini key.
  const keepSoniox = () => {
    const value = sonioxKey.value.trim();
    store.saveSettings({ liveService: service.value, ...(!value || sonioxKeyLooksRight(value) ? { sonioxKey: value } : {}) });
    sonioxBox.hidden = service.value !== 'soniox';
    sonioxState.textContent = !value ? 'Google listens until you paste a Soniox key.'
      : sonioxKeyLooksRight(value) ? 'Saved. Soniox turns live speech into words from the next note.' : 'This does not look like a Soniox key. Copy it again.';
  };
  service.addEventListener('change', keepSoniox);
  sonioxKey.addEventListener('input', keepSoniox);
  const checkSoniox = el('button', { type: 'button', class: 'plain', onclick: async () => {
    if (!sonioxKeyLooksRight(sonioxKey.value.trim())) { toast('Paste your Soniox key first.'); return; }
    checkSoniox.disabled = true;
    sonioxState.textContent = 'Checking…';
    try { await testSoniox(sonioxKey.value.trim()); sonioxState.textContent = 'Soniox works.'; }
    catch (e) { sonioxState.textContent = explain(e); }
    checkSoniox.disabled = false;
  } }, 'Check Soniox');
  sonioxBox.append(el('label', { htmlFor: 'soniox-key' }, 'Your Soniox key'), sonioxKey, sonioxState,
    el('p', { class: 'soft' }, 'From ', el('a', { href: 'https://console.soniox.com', target: '_blank', rel: 'noopener' }, 'console.soniox.com'),
      '. Soniox charges you directly, about $0.12 for each hour of listening. Set a small monthly limit there under Organization, Limits. The key stays in this browser and is sent only to Soniox, together with the live sound. Soniox says it does not store the sound or train on it. Google still writes the notes.'),
    el('div', { class: 'row' }, checkSoniox, el('button', { type: 'button', class: 'plain', onclick: () => { sonioxKey.value = ''; service.value = 'google'; keepSoniox(); toast('Soniox key removed.'); } }, 'Remove Soniox key')));
  sonioxBox.hidden = s.liveService !== 'soniox';
  sonioxState.textContent = s.sonioxKey ? 'Your Soniox key is saved in this browser.' : 'Google listens until you paste a Soniox key.';
  const results = el('ul', { class: 'checks', role: 'status' });
  const save = el('button', {}, 'Save and check');
  view.replaceChildren(
    el('h1', {}, 'Settings'),
    el('form', { onsubmit: async (e) => {
      e.preventDefault();
      const value = key.value.trim();
      if (!value && !proxy) { toast('Paste your Gemini key first.'); return; }
      if (!agree.checked) { toast('Tick the box to confirm you have read the conditions.'); return; }
      store.saveSettings({ key: value, pendingKey: '', accepted: true, vocabulary: vocabulary.value });
      keepKey();
      save.disabled = true;
      const works = await runChecks(value, results);
      save.disabled = false;
      if (works && !proxy) await rememberKey(value);
    } },
    proxy ? el('p', { class: 'notice' }, 'NoteSaathi is configured to use its secure API proxy. No Gemini key is stored in this browser.') : el('label', { htmlFor: 'key' }, 'Your Gemini key'), proxy ? '' : key, proxy ? '' : keyState,
    !s.key && canKeepKey() ? el('button', { type: 'button', class: 'plain', onclick: async () => {
      if (await restoreKey('optional')) { showSettings(); toast('Your saved key is back.'); }
      else toast('No NoteSaathi key was found in this browser’s password manager.');
    } }, 'Use the key saved in my browser') : '',
    proxy ? '' : el('p', { class: 'soft' }, 'Free from ', el('a', { href: 'https://aistudio.google.com/apikey', target: '_blank', rel: 'noopener' }, 'Google AI Studio'),
      '. Sign in with a Google account, create a key and paste it here. Leave billing off so that it cannot cost anything. The key stays in this browser and is sent only to Google.'),
    el('label', { class: 'check' }, agree, el('span', {}, proxy
      ? 'I am 18 or older. I understand that the selected audio/transcript is sent to the configured NoteSaathi service and Google for processing.'
      : 'I am 18 or older and not in the EEA, UK or Switzerland. I understand that on the free plan Google may use what I send to improve its products, and that people at Google may read it. I accept the ', el('a', { href: 'terms.html', target: '_blank', rel: 'noopener' }, 'Terms and disclaimers'), '.')),
    el('div', { class: 'row' }, save, el('button', { type: 'button', class: 'plain', onclick: async () => {
      if (!(await confirmAction('Remove the key from this browser?', 'Remove'))) return;
      store.saveSettings({ key: '', pendingKey: '' });
      navigator.credentials?.preventSilentAccess?.().catch(() => {}); // or it would come straight back
      showSettings();
      toast('Key removed.');
    } }, 'Remove key'))),
    el('section', { class: 'settings-extra' }, el('h2', {}, 'Live listening service'),
      el('label', { htmlFor: 'live-service' }, 'Who turns live speech into words'), service, sonioxBox),
    el('section', { class: 'settings-extra' }, el('h2', {}, 'Pinned vocabulary and names'),
      el('p', { class: 'soft' }, 'Add acronyms, technical codes, domain terms, and speaker names. They guide live notes and final notes without forcing a term into unrelated speech.'),
      el('label', { htmlFor: 'vocabulary' }, 'One term per line or comma-separated'), vocabulary),
    el('section', { class: 'settings-extra' }, el('h2', {}, 'Connection health'),
      el('p', { class: 'soft' }, proxy ? 'Check that the configured proxy can reach the required Gemini services.' : 'Check the saved Gemini key, live connection, and file upload path.'),
      el('button', { type: 'button', class: 'plain', disabled: !proxy && !s.key, onclick: async (e) => { const button = e.currentTarget; button.disabled = true; await runChecks(proxy ? '' : s.key, results); button.disabled = false; } }, 'Run health check')),
    results,
    el('p', { class: 'soft' }, el('a', { href: '#help' }, 'Help and feedback'), ' · ', el('a', { href: 'privacy.html', target: '_blank', rel: 'noopener' }, 'Privacy policy'), ' · ', el('a', { href: 'terms.html', target: '_blank', rel: 'noopener' }, 'Terms and disclaimers')),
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
  if (!ok) return false;
  await step('Live listening', () => testLive(key));
  await step('File upload', async () => {
    const file = await upload({ key, blob: wav(new Int16Array(16000)), mime: 'audio/wav' });
    removeUpload(key, file.name);
  });
  return true;
}

// ---------- start ----------
function route() {
  shown++;
  view.classList.remove('full');
  const hash = location.hash || '#new';
  document.body.classList.toggle('live-active', hash === '#live');
  document.body.classList.toggle('interpreting', hash === '#interpret');
  if (hash !== '#interpret') document.body.classList.remove('interpret-big');
  document.querySelectorAll('.top nav a').forEach((a) => {
    if (a.getAttribute('href') === hash) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  view.replaceChildren();
  if (hash.startsWith('#note-')) showNote(hash.slice(6));
  else ({ '#library': showLibrary, '#settings': showSettings, '#live': showLive, '#dictation': showDictation, '#interpret': openInterpreter, '#help': showHelp }[hash] || showNew)();
  updateCaptureDock();
  scrollTo(0, 0);
}

async function recoverInterrupted() {
  let found = 0;
  const held = new Set(((await navigator.locks?.query())?.held || []).map((l) => l.name));
  for (const note of await store.listNotes()) {
    if (note.backup && note.status === 'new') { settleRedo(note); await store.putNote(note); }
    if (note.status !== 'recording' || live?.note.id === note.id || held.has(`recording-${note.id}`)) continue;
    found++;
    note.status = note.segments.length ? 'transcribed' : 'new';
    note.error = `These notes stopped because the ${inExtension ? 'panel' : 'page'} was closed. Everything up to the last few seconds is saved.${note.segments.length ? ' Press Continue to write the notes.' : ''}`;
    await store.putNote(note);
    saveCopy(await loadNote(note.id));
    toast('Notes that were interrupted are saved in the Library.');
  }
  return found;
}

addEventListener('beforeunload', (e) => { if (live || dictationSession?.running || interpreting() || jobs.size || waitingCopies.size) e.preventDefault(); });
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
    else if (!note.versions[versionKey(note)]) runJob(note, (signal, onStatus) => writeInto(note, signal, onStatus));
    else { note.waitOnline = false; await store.putNote(note); }
  }
}
addEventListener('online', () => setTimeout(() => resumeOffline().catch(() => {}), 3000));
// On a slow computer the browser can take ten seconds to say what other tabs are doing. The page does not wait
// for that; notes found later are shown then.
let started = false;
const recovering = recoverInterrupted().then((found) => { if (found && started && ['', '#new', '#library'].includes(location.hash)) route(); })
  .catch((e) => toast(`Notes cannot be saved in this browser: ${explain(e)}`));
await Promise.race([recovering, new Promise((r) => setTimeout(r, 1000))]);
started = true;
navigator.storage?.persist?.().catch(() => {}); // asks the browser not to clear notes when space runs low
// Never hold up the start for more than a moment.
await Promise.race([restoreKey('silent').catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
route();
resumeOffline().catch(() => {});
registerWorker();
if (askingForMicrophone) {
  view.replaceChildren(el('h1', {}, 'Allow the microphone'), el('p', {}, 'Choose Allow in Chrome’s question. NoteSaathi uses the microphone only when you start notes or dictation with it.'));
  navigator.mediaDevices.getUserMedia({ audio: true })
    .then((s) => { s.getTracks().forEach((t) => t.stop()); view.replaceChildren(el('h1', {}, 'The microphone is ready'), el('p', {}, 'Close this tab, go back to the NoteSaathi panel and press the button again.')); })
    .catch((e) => view.replaceChildren(el('h1', {}, 'The microphone is not allowed yet'), el('p', {}, explain(e)), el('button', { onclick: () => location.reload() }, 'Try again')));
}
onIconClick((tab) => {
  if (live) { toast('Notes are already being taken. Press Stop first to start on another tab.'); location.hash = '#live'; return; }
  startLive('computer', undefined, tab);
}).catch((e) => toast(explain(e)));
