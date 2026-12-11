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

const DEFAULTS = { key: '', lang: '', accepted: false, focus: true };
const SETTINGS = 'sunlikh-settings';
try {
  if (!localStorage.getItem(SETTINGS) && localStorage.getItem('ai-notes')) {
    localStorage.setItem(SETTINGS, localStorage.getItem('ai-notes'));
    localStorage.removeItem('ai-notes');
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
