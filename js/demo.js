// Small, pre-processed examples for visitors. These synthetic fixtures contain no audio
// and are never persisted or sent to a provider.
export const DEMOS = Object.freeze({
  'demo-lecture': Object.freeze({
    id: 'demo-lecture', demo: true, created: Date.UTC(2026, 0, 12, 9), title: 'Water conservation · bilingual lecture',
    source: { type: 'file', name: 'Sample lecture (demo)' }, lang: 'en', status: 'ready', duration: 742,
    segments: [
      { t: 8, text: 'Today we will discuss groundwater recharge and why local rainwater harvesting matters.' },
      { t: 31, text: 'भारत में कई शहरों में भूजल स्तर नीचे जा रहा है, इसलिए recharge pits और rooftop collection उपयोगी हैं।' },
      { t: 74, text: 'The speaker estimates that a 100 square metre roof can collect about 80,000 litres in a year, depending on rainfall.' },
      { t: 129, text: 'Students should compare two methods: percolation pits and storage tanks. [unclear: the exact cost figure]' },
      { t: 206, text: 'For the exercise, write one benefit, one limitation, and a question for your local area.' },
    ], partsDone: 1, versions: { en: { md: '# Water conservation\n\n## Summary\nRainwater harvesting can support groundwater recharge and reduce pressure on city water supplies. Rooftop collection may provide a useful local source, though yield depends on rainfall and roof area.\n\n## Key points\n- Recharge pits allow water to percolate into the ground.\n- Storage tanks keep collected water available for later use.\n- A 100 m² roof may collect about 80,000 litres per year in the example; actual yield varies.\n- The exact cost figure was unclear.\n\n## Review questions\n1. Compare a percolation pit with a storage tank.\n2. What affects the amount of rooftop rainwater collected?', model: 'demo-fixture', complete: true } },
    liveNotes: '', summaryCache: {}, qa: [],
  }),
  'demo-meeting': Object.freeze({
    id: 'demo-meeting', demo: true, created: Date.UTC(2026, 1, 4, 14), title: 'Community garden planning meeting',
    source: { type: 'mic' }, lang: 'en', status: 'ready', duration: 1860,
    segments: [
      { t: 14, text: 'We agreed to start with six raised beds and keep the first phase under 12,000 rupees.' },
      { t: 82, text: 'Asha will check compost availability by Friday. Ravi can confirm the water connection with the school.' },
      { t: 161, text: 'The group prefers Saturday morning for volunteer sessions, but we still need to check exam dates.' },
      { t: 244, text: 'One question is whether the north wall gets enough sunlight after 2 pm.' },
    ], partsDone: 1, versions: { en: { md: '# Community garden · decisions and follow-up\n\n## Decisions\n- Start with six raised beds.\n- Keep phase one under ₹12,000.\n- Plan volunteer sessions for Saturday mornings, subject to the exam calendar.\n\n## Action items\n| Owner | Action | Due |\n|---|---|---|\n| Asha | Check compost availability | Friday |\n| Ravi | Confirm the school water connection | Not stated |\n\n## Open question\n- Does the north wall receive enough sunlight after 2 pm?', model: 'demo-fixture', complete: true } },
    liveNotes: '', summaryCache: {}, qa: [],
  }),
});

export const DEMO_ANSWERS = Object.freeze({
  'demo-lecture': 'The lecture compares percolation pits, which help water soak into the ground, with storage tanks, which hold water for later. It gives an approximate 80,000-litre annual example for a 100 m² roof, with actual yield depending on rainfall.',
  'demo-meeting': 'The group agreed to begin with six raised beds and a phase-one budget below ₹12,000. Asha will check compost by Friday; Ravi will confirm the school water connection. The exam calendar and north-wall sunlight still need checking.',
});
