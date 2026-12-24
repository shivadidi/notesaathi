// The Chrome extension runs this same app in a panel beside the page. There, clicking the
// NoteSaathi icon gives the app that one tab's sound directly, without the sharing window.
// On the website everything here is switched off.
export const inExtension = location.protocol === 'chrome-extension:';

const cleanTitle = (title) => String(title || '').replace(/^\(\d+\)\s*/, '').replace(/\s+[-–|]\s+YouTube$/, '').trim();

// Calls start(tab) when the icon is clicked, also for the click that opened this panel.
export async function onIconClick(start) {
  if (!inExtension || await chrome.tabs.getCurrent()) return; // opened as a full page, not the panel
  const here = (await chrome.windows.getCurrent()).id;
  let done = 0;
  const take = (target) => {
    // An old click must not start notes when the panel is opened later.
    if (!target || target.windowId !== here || target.at === done || Date.now() - target.at > 15000) return;
    done = target.at;
    chrome.storage.session.remove('target');
    start(target);
  };
  chrome.storage.session.onChanged.addListener((changes) => take(changes.target?.newValue));
  take((await chrome.storage.session.get('target')).target);
}

// The sound of one tab: the clicked one, or the one in front. Chrome allows this only for a tab
// on which the icon was clicked, and stops playing a captured tab, so it is played on from here.
export async function tabSound(target) {
  const tab = target || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  let id;
  try { id = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }); }
  catch (e) {
    throw new Error(/active stream/i.test(e.message) ? 'This tab’s sound is already being used. Stop the other notes first.'
      : /chrome pages|cannot be captured/i.test(e.message) && /^(chrome|edge|about):/.test(tab?.url || '') ? 'Chrome does not allow notes on its own pages. Open the tab with your video first.'
        : 'Go to the tab with your video or call and click the NoteSaathi icon at the top right of Chrome.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id } }, video: false });
  const player = new AudioContext();
  player.createMediaStreamSource(stream).connect(player.destination);
  player.resume().catch(() => {});
  const close = () => { if (player.state !== 'closed') player.close().catch(() => {}); };
  for (const track of stream.getTracks()) {
    const stop = track.stop.bind(track);
    track.stop = () => { stop(); close(); };
    track.addEventListener('ended', close);
  }
  return { stream, title: cleanTitle(tab.title) };
}

// Chrome does not show its microphone question inside a side panel, so it is asked in a tab once.
export async function microphoneReady() {
  if (!inExtension || await chrome.tabs.getCurrent()) return;
  const { state } = await navigator.permissions.query({ name: 'microphone' });
  if (state === 'granted') return;
  await chrome.tabs.create({ url: chrome.runtime.getURL('index.html?microphone=1#new') });
  throw new Error('Allow the microphone in the tab that just opened, then press the button again.');
}
export const askingForMicrophone = inExtension && new URLSearchParams(location.search).has('microphone');
