import { cueFor, playCue, unlockSound, setSound, soundEnabled } from "./sounds.mjs";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { io } from "socket.io-client";
import "./anime-selection.css";

const socket = io("/", { autoConnect: true });
const api = (path, options = {}) => fetch(path, { headers: { "Content-Type": "application/json" }, ...options }).then(async r => {
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || "Request failed");
  return data;
});
const formatTime = seconds => {
  const m = Math.floor(seconds / 60), s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

export default function App() {
  const [name, setName] = useState(localStorage.getItem("playerName") || "");
  const [roomCode, setRoomCode] = useState("");
  const [room, setRoom] = useState(null);
  const [roomCodeCopied, setRoomCodeCopied] = useState(false);
  const [roundChoice, setRoundChoice] = useState("5");
  const [customRounds, setCustomRounds] = useState("10");
  const [audioOn, setAudioOn] = useState(soundEnabled);
  const previousRoom = useRef(null);
  const [playerId, setPlayerId] = useState(null);
  useEffect(() => {
    if (!room || !playerId) return;
    playCue(cueFor(previousRoom.current, room, playerId));
    previousRoom.current = room;
  }, [room, playerId]);

  const [query, setQuery] = useState("");
  const [videos, setVideos] = useState([]);
  const [browseVideos, setBrowseVideos] = useState([]);
  const [visibleBrowseCount, setVisibleBrowseCount] = useState(10);
  const [browseOffset, setBrowseOffset] = useState(0);
  const [hasMoreBrowse, setHasMoreBrowse] = useState(true);
  const [browseLoading, setBrowseLoading] = useState(false);
  const browseRequestRef = useRef(false);
  const browseSessionIdRef = useRef(null);
  const browseRequestIdRef = useRef(0);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingTitle, setEditingTitle] = useState(false);
  const [timestamp, setTimestamp] = useState("");
  const [answer, setAnswer] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [finalCountdown, setFinalCountdown] = useState(5);
  const [playlistId, setPlaylistId] = useState("");
  const [catalogue, setCatalogue] = useState([]);
  const [showCatalogue, setShowCatalogue] = useState(false);

  useEffect(() => {
    socket.on("room:update", setRoom);
    socket.on("game:error", setMessage);
    return () => {
      socket.off("room:update", setRoom);
      socket.off("game:error", setMessage);
    };
  }, []);

  useEffect(() => {
    if (!query.trim()) {
      setVideos([]);
      return;
    }

    const timer = setTimeout(() => {
      api(`/api/videos/search?q=${encodeURIComponent(query)}`)
        .then(setVideos)
        .catch(e => setMessage(e.message));
    }, 250);

    return () => clearTimeout(timer);
  }, [query]);

  async function loadBrowseBatch(reset = false) {
    if (!reset && (browseRequestRef.current || !hasMoreBrowse)) return;
    if (!reset && !browseSessionIdRef.current) return;

    const requestId = ++browseRequestIdRef.current;
    browseRequestRef.current = true;
    setBrowseLoading(true);

    try {
      const offset = reset ? 0 : browseOffset;
      const params = reset
        ? "newSession=1&limit=20"
        : `sessionId=${encodeURIComponent(browseSessionIdRef.current)}&offset=${offset}&limit=20`;
      const result = await api(`/api/videos/browse?${params}`);

      // Ignore responses from an older selection window if the player has already moved on.
      if (requestId !== browseRequestIdRef.current) return;

      browseSessionIdRef.current = result.sessionId;
      setBrowseVideos(current => reset ? result.items : [...current, ...result.items]);
      setBrowseOffset(offset + result.items.length);
      setHasMoreBrowse(result.hasMore);
      if (reset) setVisibleBrowseCount(10);
    } catch (e) {
      if (requestId === browseRequestIdRef.current) setMessage(e.message);
    } finally {
      if (requestId === browseRequestIdRef.current) {
        browseRequestRef.current = false;
        setBrowseLoading(false);
      }
    }
  }

  // Every time this player enters a new anime-selection window, request a fresh shuffle.
  // All later batches in that window use the same server-side snapshot.
  useEffect(() => {
    if (room?.phase !== "selecting" || room?.currentSelectorId !== playerId || !playerId) return;

    browseRequestIdRef.current += 1; // Invalidate any request left over from an earlier turn.
    browseRequestRef.current = false;
    browseSessionIdRef.current = null;
    setBrowseVideos([]);
    setVisibleBrowseCount(10);
    setBrowseOffset(0);
    setHasMoreBrowse(true);
    setQuery("");
    setVideos([]);
    loadBrowseBatch(true);
  }, [room?.phase, room?.roundNumber, room?.currentSelectorId, playerId]);

  useEffect(() => {
    if (room?.phase === "confirming" && room?.currentSelectorId === playerId && room.selectedVideo) {
      setTitleDraft(current => current || room.selectedVideo.animeTitle || "");
      setQuery(current => current || room.selectedVideo.animeTitle || "");
    }
  }, [room?.phase, room?.currentSelectorId, playerId, room?.selectedVideo?.videoId]);

  useEffect(() => {
    setAnswer("");
    setSending(false);
  }, [room?.code, room?.roundNumber]);

  useEffect(() => {
    setTimestamp("");
    setMessage("");
  }, [room?.phase, room?.roundNumber]);

  const me = room?.players?.find(p => p.id === playerId);
  const selector = room?.players?.find(p => p.id === room.currentSelectorId);
  const timestampPlayer = room?.players?.find(p => p.id === room.timestampPlayerId);
  const isHost = room?.hostId === playerId;
  const isSelector = room?.currentSelectorId === playerId;
  const isTimestampPlayer = room?.timestampPlayerId === playerId;
  const round = room?.round;
  const activity = round?.activity.find(p => p.id === playerId);
  const locked = sending || !!activity?.points || !!activity?.wait;

  useEffect(() => {
    if (!room) return;
    const presets = [5, 9, 15, 19];
    if (presets.includes(room.maxRounds)) {
      setRoundChoice(String(room.maxRounds));
      setCustomRounds(String(room.maxRounds));
    } else {
      setRoundChoice("custom");
      setCustomRounds(String(room.maxRounds || 1));
    }
  }, [room?.code, room?.maxRounds]);

  useEffect(() => {
    if (room?.phase !== "finalReveal" || !room.deadline) {
      setFinalCountdown(5);
      return;
    }

    const updateCountdown = () => {
      setFinalCountdown(Math.max(0, Math.ceil((room.deadline - Date.now()) / 1000)));
    };
    updateCountdown();
    const interval = setInterval(updateCountdown, 200);
    return () => clearInterval(interval);
  }, [room?.phase, room?.deadline]);

  const isFinalSkipReady = room?.finalRevealSkipIds?.includes(playerId);
  const finalSkipCount = room?.finalRevealSkipIds?.length || 0;
  const finalSkipTotal = room?.players?.filter(p => p.connected).length || 0;
  const isRematchReady = room?.rematchReadyIds?.includes(playerId);

  async function copyRoomCode() {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(room.code);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = room.code;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand("copy");
        textarea.remove();
        if (!copied) throw new Error("Clipboard copy is not available in this browser.");
      }
      setRoomCodeCopied(true);
    } catch (e) {
      setMessage("Could not copy the room code. Please copy it manually.");
    }
  }

  useEffect(() => {
    setRoomCodeCopied(false);
  }, [room?.code]);

  function emitWithAck(event, payload) {
    return new Promise(resolve => socket.emit(event, payload, resolve));
  }
  async function createRoom() {
    try {
      unlockSound();
      localStorage.setItem("playerName", name);
      const result = await emitWithAck("room:create", { name });
      if (!result.ok) throw new Error(result.error);
      setRoom(result.room); setPlayerId(result.playerId);
    } catch (e) { setMessage(e.message); }
  }
  async function joinRoom() {
    try {
      unlockSound();
      localStorage.setItem("playerName", name);
      const result = await emitWithAck("room:join", { code: roomCode, name });
      if (!result.ok) throw new Error(result.error);
      setRoom(result.room); setPlayerId(result.playerId);
    } catch (e) { setMessage(e.message); }
  }
  async function refreshCatalogue() { try { setCatalogue(await api('/api/videos')); } catch (e) { setMessage(e.message); } }

  useEffect(() => {
    if (room?.hostId && playerId && room.hostId === playerId) {
      refreshCatalogue();
    }
  }, [room?.hostId, playerId]);
  async function importPlaylist() {
    setBusy(true); setMessage("Importing playlist and cleaning anime titles...");
    try {
      const result = await api("/api/playlist/import", { method: "POST", body: JSON.stringify({ playlistId }) });
      setMessage(`Imported and cleaned ${result.imported} playlist videos.`); await refreshCatalogue();
    } catch (e) { setMessage(e.message); }
    finally { setBusy(false); }
  }
  async function startGame() {
    const result = await emitWithAck("game:start", {});
    if (!result.ok) setMessage(result.error);
  }

  async function updateRounds(value) {
    const result = await emitWithAck("game:set-rounds", { rounds: Number(value) });
    if (!result.ok) setMessage(result.error);
  }

  function handleRoundChoice(value) {
    setRoundChoice(value);
    if (value === "custom") {
      setCustomRounds(String(room?.maxRounds || 1));
      return;
    }
    updateRounds(value);
  }

  function handleCustomRounds(value) {
    setCustomRounds(value);
    if (!/^\d+$/.test(value)) return;
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100) updateRounds(parsed);
  }

  async function playAgain() {
    const result = await emitWithAck("game:play-again", {});
    if (!result.ok) setMessage(result.error);
    else if (result.transferred) setMessage("You joined the new game room.");
    else if (result.waiting && result.ready) setMessage("You're ready for another game. Waiting for the host and at least one other player...");
    else if (result.waiting && !result.ready) setMessage("You cancelled your rematch readiness.");
  }

  async function skipFinalResults() {
    const result = await emitWithAck("game:skip-final-results", {});
    if (!result.ok) setMessage(result.error);
  }
  async function selectVideo(video) {
    const result = await emitWithAck("turn:select-video", { videoId: video.videoId });
    if (!result.ok) {
      setMessage(result.error);
      return;
    }

    setTitleDraft(video.animeTitle || "");
    setEditingTitle(false);
    setQuery(video.animeTitle || "");
  }

  async function confirmVideoSelection() {
    const animeTitle = titleDraft.trim();
    if (!animeTitle) {
      setMessage("Enter an anime title before confirming.");
      return;
    }

    setBusy(true);
    const result = await emitWithAck("turn:confirm-video", {
      videoId: room.selectedVideo.videoId,
      animeTitle
    });
    if (!result.ok) setMessage(result.error);
    else {
      setMessage("Title confirmed. Preparing the selected video...");
      setEditingTitle(false);
    }
    setBusy(false);
  }

  function handleBrowseScroll(event) {
    const element = event.currentTarget;
    const nearBottom = element.scrollTop + element.clientHeight >= element.scrollHeight - 180;
    if (!nearBottom) return;

    if (visibleBrowseCount < browseVideos.length) {
      const nextVisibleCount = Math.min(visibleBrowseCount + 10, browseVideos.length);
      setVisibleBrowseCount(nextVisibleCount);

      // Fetch the following 20 records while the player is viewing this batch.
      if (nextVisibleCount >= browseVideos.length - 10 && hasMoreBrowse && !browseRequestRef.current) {
        loadBrowseBatch(false);
      }
    } else if (hasMoreBrowse && !browseRequestRef.current) {
      loadBrowseBatch(false);
    }
  }
  function handleTimestampChange(value) {
    // Build an MM:SS timestamp automatically. A manually typed ':' is ignored,
    // so entering it after the first two digits cannot produce "01::".
    const decimalIndex = value.indexOf(".");
    const wholePart = decimalIndex >= 0 ? value.slice(0, decimalIndex) : value;
    const digits = wholePart.replace(/\D/g, "").slice(0, 4);
    const hasDecimal = decimalIndex >= 0;
    const fraction = hasDecimal
      ? value.slice(decimalIndex + 1).replace(/\D/g, "").slice(0, 3)
      : "";

    let formatted = digits.length <= 2
      ? digits
      : `${digits.slice(0, 2)}:${digits.slice(2)}`;
    if (digits.length === 2) formatted += ":";
    if (hasDecimal && digits.length >= 4) formatted += `.${fraction}`;
    setTimestamp(formatted);
  }

  async function submitTimestamp() {
    setBusy(true);
    const result = await emitWithAck("timestamp:submit", { timestamp });
    if (!result.ok) setMessage(result.error);
    else setMessage("Timestamp accepted. Processing video and extracting image...");
    setBusy(false);
  }
  async function submitGuess(e) {
    e.preventDefault();
    if (locked || !answer.trim()) return;
    setSending(true);
    const result = await emitWithAck("guess:submit", { answer, roundNumber: room.roundNumber });
    if (!result.ok) setMessage(result.error);
    else setAnswer("");
    setSending(false);
  }

  async function setting(event, payload) {
    const result = await emitWithAck(event, payload);
    if (!result.ok) setMessage(result.error);
  }

  async function nextRound() {
    const result = await emitWithAck("game:next", {});
    if (!result.ok) setMessage(result.error);
  }

  if (!room) return <main className="shell">
    <header className="brand"><div className="brandIcon">ア</div><div><h1>Anime Guessing</h1><p>Opening & ending party game</p></div></header>
    <section className="panel entry">
      <h2>Join the game</h2>
      <label>Your player name</label>
      <input value={name} onChange={e => setName(e.target.value)} placeholder="Enter your name" maxLength="24" />
      <div className="entryActions">
        <button disabled={!name.trim()} onClick={createRoom}>Create room</button>
        <div className="joinRow"><input value={roomCode} onChange={e => setRoomCode(e.target.value.toUpperCase())} placeholder="ROOM CODE" maxLength="5"/><button className="secondary" disabled={!name.trim() || roomCode.length < 4} onClick={joinRoom}>Join</button></div>
      </div>
    </section>
    {message && <p className="notice">{message}</p>}
  </main>;

  return <main className="shell">
    <header className="topbar">
      <div className="brand"><div className="brandIcon">ア</div><div><h1>Anime Guessing</h1><p>Room {room.code} · {room.phase === "lobby" || room.phase === "results" ? `${room.maxRounds} rounds` : `Round ${room.roundNumber} / ${room.maxRounds}`}</p></div></div>
      <div style={{display:"flex", gap:10, alignItems:"center", flexWrap:"wrap"}}>
        <button type="button" className="secondary" aria-label="Sound effects"
          aria-pressed={audioOn} onClick={() => {
            setSound(!audioOn);
            setAudioOn(!audioOn);
          }}>Sound {audioOn ? "on" : "off"}</button>
        <div className="youTag">Playing as <b>{me?.name || name}</b></div>
      </div>
    </header>

    <div className="layout">
      <aside className="panel scoreboard">
        <div className="sectionTitle"><h2>Players</h2><span>{room.players.length}/8</span></div>
        {room.players.map((p, i) => <div className={`player ${p.id === playerId ? "self" : ""}`} key={p.id}>
          <div className="avatar">{p.name.slice(0,1).toUpperCase()}</div>
          <div className="playerName"><b>{p.name}</b><small>{p.id === room.currentSelectorId ? "Choosing anime" : p.id === room.timestampPlayerId ? "Choosing timestamp" : p.connected ? "Connected" : "Disconnected"}</small></div>
          <strong>{p.score}</strong>
        </div>)}
        {room.phase === "lobby" && isHost && <button className="full" onClick={startGame} disabled={room.players.length < 2}>Start game</button>}
        {room.phase === "lobby" && <p className="muted roomCodeShare">
          Share room code <b>{room.code}</b>{" "}
          <button type="button" className="copyRoomCodeButton" onClick={copyRoomCode}>
            {roomCodeCopied ? "COPIED!" : "COPY"}
          </button>{" "}with your friends.
        </p>}
      </aside>

      <section className="panel game">
        <div className="phaseLine"><span className="liveDot"/>{phaseLabel(room.phase)}</div>

        {room.phase === "lobby" && <div className="emptyState lobbyState">
          <div className="bigIcon">🎮</div>
          <h2>Waiting for players</h2>
          <p>At least two players are needed to start.</p>
          <div className="roundSettings">
            <label htmlFor="duration">Round duration</label>
            <select id="duration" value={room.duration} disabled={!isHost}
              onChange={e => setting("game:set-duration", { duration: Number(e.target.value) })}>
              {room.durations.map(d => <option key={d} value={d}>{formatTime(d)}</option>)}
            </select>
            <small>Great and Normal each last a quarter of the round. Rush takes the final half.</small>
            <label htmlFor="round-count">Number of rounds</label>
            <select
              id="round-count"
              value={roundChoice}
              disabled={!isHost}
              onChange={e => handleRoundChoice(e.target.value)}
            >
              <option value="5">5 Rounds</option>
              <option value="9">9 Rounds</option>
              <option value="15">15 Rounds</option>
              <option value="19">19 Rounds</option>
              <option value="custom">Custom</option>
            </select>
            {roundChoice === "custom" && <input
              className="customRoundsInput"
              type="number"
              min="1"
              max="100"
              step="1"
              value={customRounds}
              disabled={!isHost}
              onChange={e => handleCustomRounds(e.target.value)}
              placeholder="Enter rounds (1–100)"
            />}
            <small>{isHost ? "Choose how many rounds this game will last." : `The host selected ${room.maxRounds} rounds.`}</small>
          </div>
        </div>}

        {room.phase === "selecting" && <div className="stage">
          <h2>{isSelector ? "Choose an anime opening or ending" : `${selector?.name || "A player"} is choosing an anime`}</h2>
          {isSelector ? <>
            <p className="muted">Search the imported playlist or browse the catalogue. Select the exact OP or ED video you want to use.</p>
            <input className="searchInput" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search anime title..." autoFocus/>
            <div className="videoResults" onScroll={!query.trim() ? handleBrowseScroll : undefined}>
              {(query.trim() ? videos : browseVideos.slice(0, visibleBrowseCount)).map(v => (
                <button className="videoOption" key={v.videoId} onClick={() => selectVideo(v)}>
                  <img
                    className="videoThumbnail"
                    src={`https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`}
                    alt=""
                    loading="lazy"
                  />
                  <span className="videoOptionInfo">
                    <b>{v.animeTitle}</b>
                    <small>{formatTime(v.durationSeconds)} · {v.title}</small>
                  </span>
                  <span className="arrow">Select →</span>
                </button>
              ))}
              {query.trim() && videos.length === 0 && <p className="muted">No matching playlist videos found.</p>}
              {!query.trim() && browseVideos.length === 0 && browseLoading && <Waiting text="Loading anime catalogue..."/>}
              {!query.trim() && browseVideos.length === 0 && !browseLoading && <p className="muted">No videos found. Import a playlist first.</p>}
              {!query.trim() && browseLoading && browseVideos.length > 0 && <p className="muted browseLoading">Loading more anime...</p>}
              {!query.trim() && !hasMoreBrowse && browseVideos.length > 0 && <p className="muted browseLoading">End of catalogue.</p>}
            </div>
          </> : <Waiting text="Waiting for the anime selection..." />}
        </div>}

        {room.phase === "confirming" && <div className="stage">
          <h2>{isSelector ? "Confirm your anime selection" : `${selector?.name || "A player"} is confirming an anime`}</h2>
          {isSelector && room.selectedVideo ? <>
            <p className="muted">Check the selected clip and make sure its anime title is correct. You can edit the title before continuing.</p>
            <input
              className="searchInput"
              value={query}
              readOnly
              aria-label="Selected anime search title"
            />
            <img
              className="selectedVideoThumbnail"
              src={`https://i.ytimg.com/vi/${room.selectedVideo.videoId}/hqdefault.jpg`}
              alt="Selected YouTube video thumbnail"
            />
            <div className="selectedTitleRow">
              <div className="selectedTitleText">
                <small>Anime title used for answer checking</small>
                {editingTitle ? (
                  <input
                    className="titleEditInput"
                    value={titleDraft}
                    onChange={e => setTitleDraft(e.target.value)}
                    maxLength={120}
                    autoFocus
                  />
                ) : (
                  <strong>{titleDraft || room.selectedVideo.animeTitle}</strong>
                )}
              </div>
              <button
                type="button"
                className="secondary titleEditButton"
                onClick={() => {
                  if (!editingTitle) setTitleDraft(titleDraft || room.selectedVideo.animeTitle || "");
                  setEditingTitle(value => !value);
                }}
              >
                {editingTitle ? "Done" : "Edit"}
              </button>
            </div>
            <p className="muted selectedVideoMeta">
              {formatTime(room.selectedVideo.durationSeconds)} · {room.selectedVideo.title}
            </p>
            <button className="full" disabled={busy || !titleDraft.trim()} onClick={confirmVideoSelection}>
              {busy ? "Preparing video..." : "Confirm selection"}
            </button>
          </> : <Waiting text="Waiting for the player to confirm the anime title..." />}
        </div>}

        {room.phase === "timestamp" && <div className="stage">
          <h2>{isTimestampPlayer ? "Choose the timestamp" : `${timestampPlayer?.name || "A player"} is choosing the timestamp`}</h2>
          {round && <p>Paused at {formatTime(round.seconds)} · Choose a different timestamp to resume.</p>}
          {isTimestampPlayer ? <div className="timestampForm">
          <label>
            Timestamp (00:00 MIN - {formatTime(Math.max(0, room.selectedVideo.durationSeconds - 15))} MAX)
          </label>
            <input value={timestamp} onChange={e => handleTimestampChange(e.target.value)} placeholder="Example: 01:24" inputMode="numeric"/>
            <button disabled={!timestamp.trim()} onClick={submitTimestamp}>Submit timestamp</button>
          </div> : <Waiting text="Waiting for a valid timestamp..." />}
        </div>}

        {room.phase === "validating" && <div className="emptyState">
          <div className="spinner"/>
          <h2>Checking selected video</h2>
          <p>
            The host computer is downloading the selected video
            to make sure it can be processed.
          </p>
          <p className="muted">
            Please wait. Timestamp selection will begin if the download succeeds.
          </p>
        </div>}

        {room.phase === "processing" && <Waiting text={round ? "Round paused while the new frame loads…" : "Extracting the frame…"}/>}

        {room.phase === "guessing" && round && <div className="stage">
          <div className={`roundClock ${round.period}`}>
            <strong>{round.period} Time</strong>
            <b>{formatTime(round.seconds)}</b>
            <span>+{round.reward} pts</span>
          </div>
          <img className="questionImage" src={room.imageUrl} alt="Anime frame to identify"/>
          <TitleTiles tiles={round.tiles}/>
          {isSelector ? <p className="center">{round.period === "Great"
            ? "Earn 1 point if nobody solves it during Great Time."
            : round.selectorPoints ? "You earned 1 point." : "Solved during Great Time · 0 selector points"}</p>
          : <>
            <form className="guessForm" onSubmit={submitGuess}>
              <input value={answer} disabled={locked} maxLength={120} autoComplete="off"
                aria-label="Anime title" placeholder={activity?.points ? "Correct!" : "Enter anime title…"}
                onChange={e => {
                  setAnswer(e.target.value);
                  socket.emit("guess:draft", { answer: e.target.value, roundNumber: room.roundNumber });
                }}/>
              <button disabled={locked || !answer.trim()}>Submit guess</button>
            </form>
            {!!activity?.wait && <p className="penalty" role="status">Wrong Answer. Try again in {activity.wait} sec</p>}
            {!!activity?.points && <p className="earned">Correct! +{activity.points} points</p>}
          </>}
          <div className="activityList">
            <div className="activityRow muted"><span>Player</span><span>Status</span><span>Round pts</span></div>
            {round.activity.map(p => <div className="activityRow" key={p.id}>
              <b>{p.name}{p.id === playerId ? " (you)" : ""}</b>
              <span className={p.wait ? "penalty" : p.status}>{p.status}{p.wait ? ` [${p.wait}s]` : ""}</span>
              <strong className={p.points ? "earned" : ""}>{p.points}</strong>
            </div>)}
          </div>
          {/* <button className="full secondary" disabled={isSelector || round.voted || round.changed} */}
          <button className="full secondary" disabled={isSelector || round.voted || round.changed}
            onClick={() => setting("timestamp:vote", { roundNumber: room.roundNumber })}>
            Vote New Timestamp [{round.votes} / {round.total}]{round.changed ? " · Used" : round.voted ? " · Voted" : ""}
          </button>
        </div>}

        {(room.phase === "reveal" || room.phase === "finalReveal") && <div className="stage">
          <h2>Answer revealed</h2>
          {room.imageUrl && <img className="questionImage revealImage" src={room.imageUrl} alt="Anime frame"/>}
          <div className="correctAnswer"><small>Correct anime</small><h2>{room.lastResult?.correctTitle}</h2></div>
          <p>Selector · {room.lastResult.selectorPlayerName} +{room.lastResult.selectorPoints}</p>
          <div className="answerList">
            {(room.lastResult?.answers || []).map(a => <div className="answerRow" key={a.playerId}><span>{a.playerName}</span><b>{a.guess}{a.automatic && " (at 00:00)"}</b><span className={a.correct ? "good" : "bad"}>{a.correct ? `+${a.points} · ${a.similarity}%` : `${a.similarity}%`}</span></div>)}
          </div>
          {room.phase === "finalReveal" ? (
            <div className="finalRevealActions">
              <button type="button" className="secondary finalCountdownButton" disabled>
                Results ({finalCountdown}s)
              </button>
              <button
                type="button"
                className="full finalSkipButton"
                onClick={skipFinalResults}
                disabled={isFinalSkipReady}
              >
                {isFinalSkipReady ? "Skipped" : `Skip (${finalSkipCount} / ${finalSkipTotal})`}
              </button>
            </div>
          ) : (
            isHost ? <button className="full" onClick={nextRound}>Start next round</button> : <Waiting text="Waiting for the host to start the next round..."/>
          )}
        </div>}

        {room.phase === "results" && <div className="stage finalResults">
          <h2>Game Over</h2>
          <p className="muted">All {room.maxRounds} rounds have been completed.</p>
          <FinalLeaderboard players={room.players} />
          <div className="rematchPanel">
            <h3>Play another game?</h3>
            <p className="muted">{room.rematchReadyIds?.length || 0} / {room.players.filter(p => p.connected).length} players ready. The host and at least one other player must be ready to create a new room.</p>
            <button className="full" onClick={playAgain}>
              {isRematchReady ? "Cancel Play Again" : "Play Again"}
            </button>
          </div>
        </div>}
      </section>
    </div>
    
    {room.hostId === socket.id && (
      <section className="panel hostTools">
        <div>
          <h3>Host setup</h3>
          <p className="muted">
            Import your YouTube playlist. Anime titles are cleaned automatically
            and used for searching and answer checking.
          </p>
        </div>

        <div className="importRow">
          <input
            value={playlistId}
            onChange={e => setPlaylistId(e.target.value)}
            placeholder="YouTube playlist URL or ID"
          />
          <button
            className="secondary"
            disabled={busy}
            onClick={importPlaylist}
          >
            Import playlist
          </button>
        </div>

        <div className="catalogueMap">
          <div className="sectionTitle">
            <h3>Imported anime titles</h3>
            <span>{catalogue.length} videos</span>
          </div>
          <div className="importRow">
            <button className="secondary" onClick={refreshCatalogue}>
              Refresh catalogue
            </button>
            <button
              className="secondary"
              onClick={() => setShowCatalogue(value => !value)}
            >
              {showCatalogue ? "Hide titles" : "Show titles"}
            </button>
          </div>
          {showCatalogue && (
            <div className="mappingList" style={{ maxHeight: "360px", overflowY: "auto" }}>
              {catalogue.map(v => (
                <div className="mappingRow" key={v.videoId}>
                  <span>
                    <b>{v.animeTitle || "Title could not be cleaned"}</b>
                    <small>Original YouTube title: {v.title}</small>
                    <small>{v.durationSeconds ? formatTime(v.durationSeconds) : "Duration unavailable"}</small>
                  </span>
                </div>
              ))}
              {catalogue.length === 0 && (
                <p className="muted">No videos imported yet. Import a playlist first.</p>
              )}
            </div>
          )}
        </div>
      </section>
    )}
    {message && <p className="notice">{message}</p>}
    <footer>Host computer processes the video. Other players receive only the extracted image.</footer>
  </main>;
}

function TitleTiles({ tiles }) {
  const words = [[]];
  for (const tile of tiles) {
    if (tile !== null && /\s/u.test(tile)) words.push([]);
    else words[words.length - 1].push(tile);
  }
  return <div className="titleTiles" aria-label={tiles.map(t => t ?? "_").join("")}>
    {words.map((word, i) => <div key={i} className="tileWord">
      {word.map((ch, j) => <span key={j} className={ch === null ? "" : "visibleTile"}>{ch}</span>)}
    </div>)}
  </div>;
}

function FinalLeaderboard({ players }) {
  const ranked = [...players].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const podium = ranked.slice(0, 3);
  const placeLabels = ["1st", "2nd", "3rd"];
  return <div className="leaderboardFinal">
    <div className="podium">
      {[1, 0, 2].map(index => {
        const player = podium[index];
        if (!player) return <div className={`podiumPlace podium${index + 1}`} key={index} />;
        return <div className={`podiumPlace podium${index + 1}`} key={player.id}>
          <div className="podiumMedal">{["🥇", "🥈", "🥉"][index]}</div>
          <b>{player.name}</b>
          <strong>{player.score} pts</strong>
          <div className="podiumBlock">{placeLabels[index]}</div>
        </div>;
      })}
    </div>
    <div className="fullLeaderboard">
      <h3>Final leaderboard</h3>
      {ranked.map((player, index) => {
        const rank = ranked.findIndex(other => other.score === player.score) + 1;
        return <div className="finalRankRow" key={player.id}>
          <span>{rank}.</span><b>{player.name}</b><strong>{player.score} pts</strong>
        </div>;
      })}
    </div>
  </div>;
}

function Waiting({ text }) { return <div className="waiting"><div className="spinner small"/><p>{text}</p></div>; }
function phaseLabel(phase) {
  return ({
    lobby: "LOBBY",
    selecting: "ANIME SELECTION",
    confirming: "CONFIRM ANIME",
    validating: "CHECKING VIDEO",
    timestamp: "TIMESTAMP SELECTION",
    processing: "PROCESSING",
    guessing: "GUESS THE ANIME",
    reveal: "ROUND RESULTS",
    finalReveal: "FINAL ROUND RESULTS",
    results: "FINAL RESULTS"
  })[phase] || phase.toUpperCase();
}
