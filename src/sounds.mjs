// Compare authoritative snapshots. Room updates also arrive on every timer tick.
export function cueFor(prev, room, id) {
  if (!id || !room) return;
  if (prev?.code !== room.code || prev?.roundNumber !== room.roundNumber) prev = null;
  if (room.phase === "timestamp" && room.timestampPlayerId === id &&
      (prev?.phase !== "timestamp" || prev.timestampPlayerId !== id)) return "turn";
  if (room.phase === "selecting" && room.currentSelectorId === id &&
      prev?.phase !== "selecting") return "turn";

  const mine = state => state?.round?.activity.find(p => p.id === id);
  const old = mine(prev);
  if (room.phase === "guessing") {
    const me = mine(room);
    if (me?.points && !old?.points) return "correct";
    if (me?.wait && !old?.wait) return "wrong";
    if (me && !me.points && room.round.period === "Rush" &&
        prev?.round?.period !== "Rush") return "rush";
  }
  // The last solve and automatic submissions can go straight to results.
  if (["reveal", "finalReveal", "results"].includes(room.phase) &&
      prev?.phase === "guessing" && !old?.points) {
    const result = room.lastResult?.answers.find(a => a.playerId === id);
    if (result?.correct) return "correct";
    if (result?.automatic) return "wrong";
  }
}

const clips = new Map();
let context, active;
export const soundEnabled = () => localStorage.getItem("gameSound") !== "off";

export function unlockSound() {
  if (!soundEnabled() || !window.AudioContext) return;
  try {
    context ??= new AudioContext();
    if (context.state !== "running") context.resume().catch(() => {});
    for (const name of ["correct", "wrong", "turn", "rush"]) {
      if (!clips.has(name)) {
        clips.set(name, fetch("/sounds/" + name + ".wav")
          .then(r => r.arrayBuffer()).then(data => context.decodeAudioData(data))
          .catch(() => { clips.delete(name); }));
      }
    }
  } catch { /* Audio availability should never block room entry. */ }
}

export function setSound(enabled) {
  localStorage.setItem("gameSound", enabled ? "on" : "off");
  if (enabled) unlockSound();
  else active?.stop();
}

export async function playCue(name) {
  if (!name || !soundEnabled() || !context) return;
  const buffer = await clips.get(name);
  if (!buffer || !soundEnabled() || context.state !== "running") return;
  active?.stop();
  active = context.createBufferSource();
  active.buffer = buffer;
  active.connect(context.destination);
  active.start();
}
