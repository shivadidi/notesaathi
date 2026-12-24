// The small NoteSaathi window that stays on top of everything, also when the browser is minimized
// or another app is in front. Chrome and Edge on a computer have it; elsewhere nothing changes.
import { inExtension } from './extension.js';

export let canFloat = 'documentPictureInPicture' in window;
const SIZE = { width: 340, height: 132 };
let app = null; // what the page gives: {state(), start(kind), stop(), open(), again(), on(), changed()}
let small = null; // the small window while it is open
let parts = {};
let notice = ''; // a message meant for the user, for example a problem, shown for a few seconds
let noticeTimer;

export const floating = () => !!small;

export function setUpFloat(given) {
  app = given;
}

const button = (label, action, plain) => {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  if (plain) node.className = 'plain';
  node.addEventListener('click', action);
  return node;
};

// Browsers open it only from a click. Returns true if this call opened it.
export async function openFloat() {
  if (!canFloat || small) return false;
  let win;
  try { win = await documentPictureInPicture.requestWindow({ ...SIZE, disallowReturnToOpener: true }); }
  catch { return false; } // no click, or not allowed here: the app works without it
  if (inExtension) { // from the side panel the browser closes it again at once
    await new Promise((done) => setTimeout(done, 250));
    if (win.closed || !win.innerWidth) { canFloat = false; app.changed(); return false; }
  }
  small = win;
  const doc = win.document;
  doc.title = 'NoteSaathi';
  doc.documentElement.lang = 'en';
  // Browsers show this window dark by default; it follows the page instead.
  doc.documentElement.style.colorScheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const style = doc.createElement('link');
  style.rel = 'stylesheet';
  style.href = new URL('style.css', location.href).href;
  doc.head.append(style);
  doc.body.className = 'float-window';
  const face = document.createElement('span');
  face.className = 'buddy';
  face.append(...[...document.querySelector('#dock-buddy').children].map((c) => c.cloneNode(true)));
  const says = document.createElement('strong');
  says.setAttribute('role', 'status');
  const words = document.createElement('p');
  words.dir = 'auto';
  const text = document.createElement('div');
  text.className = 'float-text';
  text.append(says, words);
  const row = document.createElement('div');
  row.className = 'float-buttons';
  doc.body.append(face, text, row);
  parts = { face, says, words, row, kind: null };
  win.addEventListener('pagehide', () => {
    if (small !== win) return;
    small = null;
    document.body.classList.remove('floating');
    app.changed();
  });
  document.body.classList.add('floating');
  app.changed(); // also draws this window
  return true;
}

export function closeFloat() { small?.close(); }

// For starting notes: opens the small window if the user wants it. When the browser refuses because
// there was no click (the extension's icon was used), the next click in the page opens it.
export async function floatForWork() {
  if (!canFloat || small || !app.on()) return false;
  const opened = await openFloat();
  if (!opened && canFloat) document.addEventListener('click', () => { if (app.on() && app.state().busy) openFloat(); }, { once: true });
  return opened;
}

export function floatNotice(text) {
  if (!small) return;
  notice = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice = ''; drawFloat(); }, 6000);
  drawFloat();
}

const start = (kind) => () => {
  // A question from the browser (what to share, use of the microphone) appears in the main window.
  app.start(kind);
  if (kind === 'computer') window.focus();
  else navigator.permissions?.query({ name: 'microphone' }).then((p) => { if (p.state === 'prompt') window.focus(); }, () => {});
};

export function drawFloat() {
  if (!small) return;
  const { busy, stopping, says, words, ready } = app.state();
  parts.face.classList.toggle('is-listening', !!busy);
  const line = notice || says;
  if (parts.says.textContent !== line) parts.says.textContent = line;
  // Only the newest words fit, so a long line loses its beginning, not its end.
  const tail = words && words.length > 90 ? `…${words.slice(-90).replace(/^\S*\s/, '')}` : words || '';
  if (parts.words.textContent !== tail) parts.words.textContent = tail;
  // The buttons are replaced only when they change, so a click is never lost.
  const kind = busy ? (stopping ? 'stopping' : 'busy') : ready ? 'ready' : 'idle';
  if (kind === parts.kind) return;
  parts.kind = kind;
  const open = (label) => button(label, () => { window.focus(); app.open(); }, true);
  parts.row.replaceChildren(...(busy
    ? [Object.assign(button(stopping ? 'Finishing…' : 'Stop', () => app.stop()), { disabled: !!stopping }), open('Open')]
    : ready ? [Object.assign(open('Open the notes'), { className: '' }), button('New', () => app.again(), true)]
      : [button('Room', start('mic')), button('Computer', start('computer')), button('Dictate', start('dictation')), open('Open')]));
}
