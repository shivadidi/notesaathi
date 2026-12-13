# NoteSaathi

NoteSaathi (नोट साथी, "your notes companion") is a web app that listens to a class, talk, training, recording or YouTube video in any language, or a mix of languages, and writes notes in the language you choose. It uses Google's Gemini API on its free tier and has no server of its own.

## Set up (once per person and device)

1. Open https://aistudio.google.com/apikey, sign in with a Google account and create a key. Leave billing off.
2. In the app, open **Settings**, paste the key, read and tick the conditions, and choose **Save and check**.

## Take notes

| Source | How | Where |
|---|---|---|
| A person speaking | **Listen**. Keep the screen on. | Phone, laptop |
| Zoom, Meet, Teams, a playing video | **Share**, pick a tab or screen, turn on its audio | Laptop, Chrome or Edge |
| Audio or video file | **Choose file** | Phone, laptop |
| YouTube | Paste a public link | Phone, laptop |

To get a saved note in another language, change **Notes language** on the note.

**Save and send notes:** on a note, **Save or share** opens the phone's share menu with a Word file, to save it in Google Drive or send it by WhatsApp or Gmail. **Download Word** saves a .docx file, **Download text** a Markdown file, and **Print or save as PDF** a PDF.

**No internet?** Recording carries on. When the connection comes back, NoteSaathi finishes the transcript and notes by itself, as long as it is open.

**Help and reports:** the Help page answers common questions and has **Send feedback**. Each note has **Report a problem**, for notes that are wrong, offensive or in the wrong language. Reports go to the Google Form set in `js/config.js`, or by email to the address there.

**Only the main speaker** (on the New screen, on by default) keeps the notes to the person giving the talk:

- With **Listen**, the microphone's sound is cleaned before it is sent: hum, fans and hiss are filtered out, and sound much quieter than the speaker (people chatting further away, a TV, noise between sentences) is turned down. The speaker is never turned down, and the saved recording keeps everything that was heard.
- For every source, other voices are left out of the transcript and the notes.
- Turn it off for a meeting or panel with several speakers, or to keep questions from the audience.
- It works best with the phone or laptop close to the speaker.

## Good to know

- On the free tier Google may use what you send to improve its products, and people may read it. Do not use it for confidential talks.
- Google requires users to be 18 or over, and does not allow free-tier apps to be offered in the EEA, UK or Switzerland.
- Free limits are set by Google and can change. See yours at https://aistudio.google.com/rate-limit.
- Notes, recordings and the key stay in the browser that made them. Clearing site data deletes them. There is no sync between devices, so download notes that matter.
- On iPhone and iPad, add NoteSaathi to the Home Screen (Share, then Add to Home Screen) and open it from there. Safari can clear a website's saved data after 7 days without a visit; apps on the Home Screen are kept.
- Everything published under the same `yourname.github.io` address shares one browser storage area. Publish only pages you trust under that account.
- Transcripts keep each language in its own script (Hindi in Devanagari, English in Latin letters), name each speaker when "Only the main speaker" is off (Teacher and Student are reliable; two students may get the same name), and copy slides and screens exactly for videos. Notes of longer talks show the time of each topic so you can find it in the recording.
- Long sessions are fine: a 1-hour class or a 3 to 4 hour training. Files are uploaded once (up to 2 GB) and read in 15-minute sections (20 for video), with short waits to stay inside the free per-minute limit. A 33-minute test recording took under a minute; a 4-hour one will take several minutes, and video longer.
- Notes for sessions over about 75 minutes are written one hour at a time, then a title, summary and review questions for the whole session.
- If the daily free limit runs out part way, what is finished is saved and a Continue button finishes the rest the next day.

## Privacy policy

`privacy.html` is the public privacy policy. Google Play asks for its web address: `https://<your-name>.github.io/<repository>/privacy.html`.

## Run it on a computer

From this folder:

```powershell
python -m http.server 8321 --bind 127.0.0.1
```

Then open http://localhost:8321. Phones need the app on an `https://` address, because browsers block the microphone on other addresses.

## Change it

There is no build step. Model names are at the top of `js/gemini.js`, the instructions for the notes are in `js/notes.js`, and those for transcripts in `js/import.js`.
