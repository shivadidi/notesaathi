// Icon buttons that explain themselves: pointing at one (or reaching it with the keyboard) shows
// its name and what it does. Touch screens have no pointer, so there a short name sits under it.
// label: [drawing on a 24 x 24 grid, short name, what it does]
const doc = 'M6 3h8l5 5v13H6z M14 3v5h5';
const dot = (x, y) => `M${x + 2.6} ${y}a2.6 2.6 0 1 1-5.2 0 2.6 2.6 0 1 1 5.2 0z`;
const ICONS = {
  'Edit': ['M4 20v-4L15.5 4.5l4 4L8 20z M13 7l4 4', 'Edit', 'Change the words of these notes yourself.'],
  'Copy': ['M9 9h11v11H9z M5.5 15H4V4h11v1.5', 'Copy', 'Copy everything, ready to paste into WhatsApp, email or a document.'],
  'Save or share': [`${dot(18, 5)} ${dot(6, 12)} ${dot(18, 19)} M8.3 10.7l7.4-4.3 M8.3 13.3l7.4 4.3`, 'Share', 'Send as a Word file by WhatsApp or email, or save it to Google Drive.'],
  'Download Word': [`${doc} M8.8 12l1.5 5.5 1.9-4 1.9 4 1.5-5.5`, 'Word', 'Save a Word file on this device that you can edit.'],
  'Download text': [`${doc} M9 12h7 M9 15h7 M9 18h4`, 'Text', 'Save a small plain text file that opens anywhere.'],
  'Print or save as PDF': ['M7 9V3h10v6 M7 17H4V9h16v8h-3 M7 14h10v7H7z', 'PDF', 'Print on paper, or choose “Save as PDF” in the window that opens.'],
  'Rename': ['M4 7V5h9v2 M8.5 5v13 M6.5 18h4 M17.5 4v16 M15.5 4h4 M15.5 20h4', 'Rename', 'Give this note another title.'],
  'Write again': ['M20 12a8 8 0 1 1-2.3-5.7L20 8.6 M20 3.5v5.1h-5.1', 'Rewrite', 'Make fresh notes from the same transcript, with your own notes added.'],
  'Report a problem': ['M5 21V4h12.5l-2.5 4.2 2.5 4.3H5', 'Report', 'Tell us about something wrong or harmful in these notes.'],
  'Delete': ['M4 7h16 M9 7V4h6v3 M6 7l1 14h10l1-14 M10 11v6 M14 11v6', 'Delete', 'Remove this note, its transcript and any recording. You are asked first.'],
};
export const hasIcon = (label) => label in ICONS;

// A row of icon buttons with one shared tip. add(label, onclick) puts a button in it.
export function iconBar() {
  const bar = document.createElement('div');
  bar.className = 'icon-bar';
  const tip = document.createElement('div');
  tip.className = 'icon-tip';
  tip.hidden = true;
  tip.setAttribute('aria-hidden', 'true'); // screen readers get the same words from the button
  bar.append(tip);
  const hide = () => { tip.hidden = true; };
  const showFor = (button, label, detail) => {
    const name = document.createElement('strong');
    name.textContent = label;
    tip.replaceChildren(name, detail);
    tip.hidden = false;
    // Centred under the icon, but never past the edge of the row.
    const wanted = button.offsetLeft + button.offsetWidth / 2 - tip.offsetWidth / 2;
    tip.style.left = `${Math.max(0, Math.min(wanted, bar.clientWidth - tip.offsetWidth))}px`;
    // With several rows, the tip of the first one goes above it, so it does not cover the others.
    const more = [...bar.querySelectorAll('.icon-button')].some((b) => b.offsetTop > button.offsetTop);
    tip.style.top = `${more ? button.offsetTop - tip.offsetHeight - 8 : button.offsetTop + button.offsetHeight + 8}px`;
  };
  bar.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
  const add = (label, onclick) => {
    const [path, short, detail] = ICONS[label];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `icon-button${label === 'Delete' ? ' is-delete' : ''}`;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-description', detail);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    line.setAttribute('d', path);
    svg.append(line);
    const caption = document.createElement('span');
    caption.textContent = short;
    button.append(svg, caption);
    button.addEventListener('click', (e) => { hide(); onclick(e); });
    button.addEventListener('pointerenter', (e) => { if (e.pointerType !== 'touch') showFor(button, label, detail); });
    button.addEventListener('pointerleave', hide);
    button.addEventListener('focus', () => { if (button.matches(':focus-visible')) showFor(button, label, detail); });
    button.addEventListener('blur', hide);
    bar.insertBefore(button, tip);
  };
  return { bar, add };
}
