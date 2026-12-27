// Everything is kept in this browser: notes and recordings in IndexedDB,
// settings (including the Gemini key) in localStorage.
let opening;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('ai-notes', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('notes', { keyPath: 'id' });
      req.result.createObjectStore('audio', { keyPath: ['noteId', 'part', 'seq'] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { opening = undefined; reject(req.error); };
  });
  return opening;
}

async function run(store, mode, work) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = work(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

const audioRange = (id) => IDBKeyRange.bound([id, 0, 0], [id, Infinity, Infinity]);

export const listNotes = async () =>
  (await run('notes', 'readonly', (s) => s.getAll())).sort((a, b) => b.created - a.created);
export const getNote = (id) => run('notes', 'readonly', (s) => s.get(id));
export const putNote = (note) => {
  note.updated = Date.now();
  return run('notes', 'readwrite', (s) => s.put(note));
};
export async function deleteNote(id) {
  await deleteAudio(id);
  await run('notes', 'readwrite', (s) => s.delete(id));
}

export const addAudio = (noteId, part, seq, blob) =>
  run('audio', 'readwrite', (s) => s.put({ noteId, part, seq, blob }));
export const deleteAudio = (noteId) => run('audio', 'readwrite', (s) => s.delete(audioRange(noteId)));

// Each part is a complete, separately playable file.
export async function getAudioParts(noteId) {
  const rows = await run('audio', 'readonly', (s) => s.getAll(audioRange(noteId)));
  const parts = new Map();
  for (const r of rows) parts.set(r.part, [...(parts.get(r.part) || []), r.blob]);
  return [...parts.values()].map((blobs) => new Blob(blobs, { type: blobs[0].type }));
}

// mainOnly replaces the older setting "focus", which was on by default and lost talks that came
// from a loudspeaker or from further away. The new name makes every device start with it off.
// keepRecording: Live Notes saves the sound only when asked. mixMic: with Computer sound, also
// listen to the microphone (the user's own voice in a Meet or Zoom call).
// liveService: 'google' or 'soniox' (paid, with the user's own sonioxKey) turns live speech into words.
// floatIcon: a small window stays on top of other apps while the app listens (js/float.js).
// saveWord: each session also saves a Word file to the Downloads folder (saveCopy in app.js). It is off
// on iPhone and iPad to begin with, because Safari asks about every download there.
// pendingKey: a pasted key kept safe until the 18+ conditions are ticked. It is never used.
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const DEFAULTS = { key: '', pendingKey: '', lang: '', accepted: false, mainOnly: false, style: 'topics', micId: '', keepRecording: false, mixMic: false, liveSource: '', liveService: 'google', sonioxKey: '', floatIcon: true, saveWord: !ios };
const SETTINGS = 'notesaathi-settings';
// Settings saved under the app's earlier names are moved once, so saved keys are not lost.
try {
  for (const old of ['sunlikh-settings', 'ai-notes']) {
    if (!localStorage.getItem(SETTINGS) && localStorage.getItem(old)) localStorage.setItem(SETTINGS, localStorage.getItem(old));
    localStorage.removeItem(old);
  }
} catch { /* storage blocked */ }
export function getSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS) || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
export function saveSettings(changes) {
  const next = { ...getSettings(), ...changes };
  localStorage.setItem(SETTINGS, JSON.stringify(next));
  return next;
}
