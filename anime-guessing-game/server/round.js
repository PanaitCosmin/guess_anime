function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function similarity(a, b) {
  a = normalize(a); b = normalize(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  // Dice coefficient over character bigrams; tolerant of small typos.
  const bigrams = s => {
    const out = [];
    for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
    return out;
  };
  const aa = bigrams(a), bb = bigrams(b);
  if (!aa.length || !bb.length) return a === b ? 1 : 0;
  const counts = new Map();
  for (const x of aa) counts.set(x, (counts.get(x) || 0) + 1);
  let overlap = 0;
  for (const x of bb) {
    const n = counts.get(x) || 0;
    if (n > 0) { overlap++; counts.set(x, n - 1); }
  }
  return (2 * overlap) / (aa.length + bb.length);
}

const rewards = { Great: 1.5, Normal: 1, Rush: 0.75 };
const durations = [30, 60, 90, 120, 150, 180];

function guessers(room) {
  return [...room.players.values()].filter(p => p.connected && p.id !== room.currentSelectorId);
}

function createRound(room) {
  const duration = room.duration * 1000;
  const chars = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" })
    .segment(room.answerTitle), item => item.segment);
  const hidden = chars.map((_, i) => i).filter(i => !/\s/u.test(chars[i]));
  const entries = new Map(guessers(room).map(p => [p.id, {
    draft: "", typing: false, unlockAt: null, points: 0, guess: "", similarity: 0
  }]));
  return {
    duration, remaining: duration, period: "Great", selectorPoints: 0,
    cooldown: Math.min(15000, Math.max(5000, duration * 0.15)),
    chars, hidden, total: hidden.length, entries, votes: new Set(), changed: false
  };
}

// All thresholds use milliseconds remaining, so pausing freezes every clock.
function advance(room, now) {
  const r = room.round;
  r.remaining = Math.max(0, room.deadline - now);
  if (r.period === "Great" && r.remaining <= r.duration * 0.75) {
    if (![...r.entries.values()].some(e => e.points)) {
      r.selectorPoints = 1;
      room.players.get(room.currentSelectorId).score++;
    }
    r.period = "Normal";
  }
  if (r.remaining <= r.duration / 2) {
    r.period = "Rush";
    const left = Math.ceil(2 * r.remaining * r.total / r.duration);
    while (r.hidden.length > left) {
      r.hidden.splice(Math.floor(Math.random() * r.hidden.length), 1);
    }
  }
  if (!r.remaining) {
    for (const p of guessers(room)) {
      const e = r.entries.get(p.id);
      if (!e.points && e.draft.trim()) submit(room, p.id, e.draft, true);
    }
  }
}

function nextDelay(r) {
  const ms = r.remaining;
  let delay = Math.min(ms, ms % 1000 || 1000);
  if (r.period === "Great") delay = Math.min(delay, ms - r.duration * 0.75);
  if (r.hidden.length) {
    const next = (r.hidden.length - 1) * r.duration / (2 * r.total);
    delay = Math.min(delay, ms - next);
  }
  for (const e of r.entries.values()) {
    const wait = ms - e.unlockAt;
    if (e.unlockAt !== null && wait > 0) delay = Math.min(delay, wait % 1000 || 1000);
  }
  return Math.max(1, Math.ceil(delay));
}

function submit(room, id, answer, automatic = false) {
  const r = room.round;
  const e = r.entries.get(id);
  if (!e || e.points || waiting(r, e)) return;
  e.guess = answer.trim();
  e.draft = "";
  e.typing = false;
  e.automatic = automatic;
  const match = similarity(e.guess, room.answerTitle);
  e.similarity = Math.floor(match * 100);
  if (match >= 0.9) {
    e.points = automatic ? 0.5 : rewards[r.period];
    room.players.get(id).score += e.points;
  } else {
    e.unlockAt = Math.max(0, r.remaining - r.cooldown);
  }
}

function waiting(r, e) {
  return e.unlockAt !== null ? Math.max(0, r.remaining - e.unlockAt) : 0;
}

function view(room, id) {
  const r = room.round;
  const eligible = guessers(room);
  const hidden = new Set(r.entries.get(id)?.points ? [] : r.hidden);
  return {
    seconds: Math.ceil(r.remaining / 1000), period: r.period, reward: rewards[r.period],
    tiles: r.chars.map((ch, i) => hidden.has(i) ? null : ch),
    selectorPoints: r.selectorPoints, changed: r.changed,
    votes: eligible.filter(p => r.votes.has(p.id)).length,
    voted: r.votes.has(id), total: eligible.length,
    activity: eligible.map(p => {
      const e = r.entries.get(p.id);
      const wait = Math.ceil(waiting(r, e) / 1000);
      return { id: p.id, name: p.name, points: e.points, wait,
        status: e.points ? "Correct" : wait ? "Wrong Guess" : e.typing ? "Typing" : "Thinking" };
    })
  };
}

module.exports = { durations, normalize, similarity, guessers, createRound, advance, nextDelay, submit, waiting, view };
