# NoteSaathi

Copyright © 2026 Vishwanath Zunjar. All rights reserved. This notice covers original NoteSaathi materials; third-party materials remain with their respective rights holders.

NoteSaathi (नोट साथी, "your notes companion") is a web app that listens to a class, talk, training, recording or YouTube video in any language, or a mix of languages, and writes notes in the language you choose. By default it calls Google's Gemini API with the user's own key; an optional Gemini-compatible operator proxy can use a same-origin path or a separately configured HTTPS origin.

## Set up (once per person and device)

1. Open https://aistudio.google.com/apikey, sign in with a Google account and create a key. Leave billing off.
2. In the app, open **Settings**, paste the key, read and tick the conditions, and choose **Save and check**.

## Take notes

| Source | How | Where |
|---|---|---|
| A person speaking near you | **Live Notes** (microphone). Only the words are kept unless **Keep a recording of the sound** is on. Keep the screen on. | Phone, laptop |
| Live dictation | Tap the notebook character in the corner, then **Dictation**. It shows a rolling transcript without saving audio; copy it or save it to the Library. | NoteSaathi open in browser |
| Existing transcript or text | Open **More capture options and language**, paste/type text, then press **Summarize transcript**. | Phone, laptop |
| YouTube, Zoom, Meet, Teams, an online course playing on this computer | **Computer sound**: share the tab, window or screen and turn on its audio. Optionally add your microphone for calls. A laptop microphone cannot hear the laptop's own speakers. | Laptop, Chrome or Edge |
| The same, without the sharing window | The NoteSaathi **Chrome extension**: click its icon on the tab with the video or call. Keep the panel open until you press Stop. | Laptop, Chrome or Edge |
| Audio or video file | Choose **File/Video to notes**, then choose a file | Phone, laptop |
| YouTube | Choose **File/Video to notes**, then paste a public link | Phone, laptop |
| Existing transcript | Choose **Paste/Import transcript → Summarize** | Phone, laptop |

To get a saved note in another language, change **Notes language** on the note.

**Save and send notes:** on a note, **Save or share** opens the phone's share menu with a Word file, to save it in Google Drive or send it by WhatsApp or Gmail. **Download Word** saves a .docx file, **Download text** a Markdown file, and **Print or save as PDF** a PDF.

**No internet?** Up to 2 minutes of sound wait for the connection to return. With a kept recording, anything longer is transcribed from the recording afterwards; without one, it is lost and the note says so. Dictation saves no audio.

**The notebook character:** it stays in the corner inside NoteSaathi. Tap it for **Live Notes** or **Dictation**. While either is running it moves, shows a red dot, and takes you back to it. A browser PWA cannot launch itself at computer login, listen while closed, overlay other apps, insert text into another app, or register an OS-wide shortcut. Those features require a signed desktop companion with explicit microphone permission.

**Help and reports:** the Help page answers common questions and has **Send feedback**. Each note has **Report a problem**, for notes that are wrong, offensive or in the wrong language. Reports go to the Google Form set in `js/config.js`, or by email to the address there.

**Only the main speaker** is off to begin with. Turn it on only in a noisy place with other people talking near you. Leave it off for meetings, for a speaker far from you, and for sound from a loudspeaker or TV, because it can miss their words.

**Kind of notes:** *Summary by topic* (the default) groups what was said under clear headings and ends with next steps. *Study notes* explain terms and tasks. Choose one under More capture options, or switch on any note.

**If words go missing:** all sound is sent to Google, and quiet sound is raised first. After 10 seconds of near silence, or 20 seconds without words, a warning appears at the top with the likely cause and a button to switch to Computer sound without losing the note. With fewer than about 20 words, NoteSaathi writes no notes and says “No speech detected” rather than inventing them. Notes made during the talk are never replaced by a weaker version: they stay under **Notes made during the talk**. **Connection details** on the live screen and on the note show which service listened, what reached it and any error code.

**Live listening with Soniox (optional, paid):** in **Settings, Live listening service**, choose Soniox and paste your own key from https://console.soniox.com. Soniox charges you directly, about $0.12 an hour while listening; a pause is not charged. Set a monthly limit in its console. Google still writes the notes. If Soniox refuses the key or its balance runs out, Google takes over and the app says so. To compare the two, take notes from the same video once with each.

## Good to know

- With the default bring-your-own-key setup, Google may use free-tier content to improve its products, and people may review it. Do not use it for confidential talks.
- Google requires users to be 18 or over, and does not allow free-tier apps to be offered in the EEA, UK or Switzerland.
- Free limits are set by Google and can change. See yours at https://aistudio.google.com/rate-limit.
- Notes, recordings (when enabled), and the key stay in the browser that made them. Live audio and selected audio/video or transcript content are sent to Google for processing; uploaded files are temporary and deletion is attempted after processing. Clearing site data deletes the local copy. There is no sync between devices, so download notes that matter.
- On iPhone and iPad, add NoteSaathi to the Home Screen (Share, then Add to Home Screen) and open it from there. Safari can clear a website's saved data after 7 days without a visit; apps on the Home Screen are kept.
- Everything published under the same `yourname.github.io` address shares one browser storage area. Publish only pages you trust under that account.
- Transcripts preserve language scripts (Hindi in Devanagari, Urdu in Urdu script, English in Latin letters, and mixed Hinglish). Notes of longer talks show topic times when available.
- Long sessions are fine: a 1-hour class or a 3 to 4 hour training. Files are uploaded once (up to 2 GB) and read in 10-minute sections (20 for video), with short waits to stay inside the free per-minute limit. A 33-minute test recording took under a minute; a 4-hour one will take several minutes, and video longer.
- Rolling live notes use incremental patches for summary, key points, decisions/numbers, action items, and open questions; they update about every 15–25 seconds when finalized speech is available. A transcript summary can also be generated on demand in Brief, Executive, or Action Items style.
- The Library includes local cross-session search and question answering, sample lecture/meeting sessions, resumable work, and text-only workspace JSON backup/import. Demos are bundled synthetic transcripts; they do not call Gemini.
- Summary presets include Brief, Executive, Action Items, Lecture + Flashcards/Questions, Lab/SOP, and Action Table. Pinned vocabulary in Settings is supplied to live and final note prompts.
- A waiting service-worker update is announced in the status banner and takes effect after the user presses **Update ready — reload**.
- Notes for sessions over about 75 minutes are written one hour at a time, then a title, summary and review questions for the whole session.
- If the daily free limit runs out part way, what is finished is saved and a Continue button finishes the rest the next day.

## Privacy policy

`terms.html` holds the terms and disclaimers. `privacy.html` is the public privacy policy. Google Play asks for its web address: `https://<your-name>.github.io/<repository>/privacy.html`.

## Run it on a computer

From this folder:

```powershell
python -m http.server 8321 --bind 127.0.0.1
```

Then open http://localhost:8321. Phones need the app on an `https://` address, because browsers block the microphone on other addresses.

## Change it

There is no build step. Model names are at the top of `js/gemini.js`, the instructions for the notes are in `js/notes.js`, and those for transcripts in `js/import.js`.
