import React, { useEffect, useMemo, useState } from "react";
import { io } from "socket.io-client";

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
  const [playerId, setPlayerId] = useState(null);
  const [query, setQuery] = useState("");
  const [videos, setVideos] = useState([]);
  const [timestamp, setTimestamp] = useState("");
  const [answer, setAnswer] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [guessProgress, setGuessProgress] = useState({ submitted: 0, total: 0 });
  const [playlistId, setPlaylistId] = useState("");
  const [catalogue, setCatalogue] = useState([]);
  const [mapping, setMapping] = useState({});

  useEffect(() => {
    socket.on("room:update", setRoom);
    socket.on("game:error", setMessage);
    socket.on("guess:progress", setGuessProgress);
    return () => {
      socket.off("room:update", setRoom);
      socket.off("game:error", setMessage);
      socket.off("guess:progress", setGuessProgress);
    };
  }, []);

  useEffect(() => {
    if (!query.trim()) { setVideos([]); return; }
    const timer = setTimeout(() => {
      api(`/api/videos/search?q=${encodeURIComponent(query)}`).then(setVideos).catch(e => setMessage(e.message));
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    setSubmitted(false);
    setAnswer("");
    setTimestamp("");
    setMessage("");
  
    setGuessProgress({
      submitted: 0,
      total: room?.players?.filter(
        p => p.connected && p.id !== room.currentSelectorId
      ).length || 0
    });
  }, [room?.phase, room?.roundNumber]);

  const me = room?.players?.find(p => p.id === playerId);
  const selector = room?.players?.find(p => p.id === room.currentSelectorId);
  const timestampPlayer = room?.players?.find(p => p.id === room.timestampPlayerId);
  const isHost = room?.hostId === playerId;
  const isSelector = room?.currentSelectorId === playerId;
  const isTimestampPlayer = room?.timestampPlayerId === playerId;
  const myGuess = room?.lastResult?.answers?.find(a => a.playerId === playerId);

  function emitWithAck(event, payload) {
    return new Promise(resolve => socket.emit(event, payload, resolve));
  }
  async function createRoom() {
    try {
      localStorage.setItem("playerName", name);
      const result = await emitWithAck("room:create", { name });
      if (!result.ok) throw new Error(result.error);
      setRoom(result.room); setPlayerId(result.playerId);
    } catch (e) { setMessage(e.message); }
  }
  async function joinRoom() {
    try {
      localStorage.setItem("playerName", name);
      const result = await emitWithAck("room:join", { code: roomCode, name });
      if (!result.ok) throw new Error(result.error);
      setRoom(result.room); setPlayerId(result.playerId);
    } catch (e) { setMessage(e.message); }
  }
  async function refreshCatalogue() { try { setCatalogue(await api('/api/videos')); } catch (e) { setMessage(e.message); } }
  async function saveMapping(videoId) { try { await api(`/api/videos/${videoId}`, { method: 'PATCH', body: JSON.stringify({ animeTitle: mapping[videoId] }) }); await refreshCatalogue(); setMessage('Anime title saved.'); } catch (e) { setMessage(e.message); } }
  async function importPlaylist() {
    setBusy(true); setMessage("Importing playlist metadata...");
    try {
      const result = await api("/api/playlist/import", { method: "POST", body: JSON.stringify({ playlistId }) });
      setMessage(`Imported ${result.imported} playlist videos.`); await refreshCatalogue();
    } catch (e) { setMessage(e.message); }
    finally { setBusy(false); }
  }
  async function startGame() {
    const result = await emitWithAck("game:start", {});
    if (!result.ok) setMessage(result.error);
  }
  async function selectVideo(video) {
    const result = await emitWithAck("turn:select-video", { videoId: video.videoId });
    if (!result.ok) setMessage(result.error);
    else setQuery("");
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
    const result = await emitWithAck("guess:submit", { answer });
    if (!result.ok) setMessage(result.error);
    else setSubmitted(true);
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
      <div className="brand"><div className="brandIcon">ア</div><div><h1>Anime Guessing</h1><p>Room {room.code} · Round {room.roundNumber}</p></div></div>
      <div className="youTag">Playing as <b>{me?.name || name}</b></div>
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
        {room.phase === "lobby" && <p className="muted">Share room code <b>{room.code}</b> with your friends.</p>}
      </aside>

      <section className="panel game">
        <div className="phaseLine"><span className="liveDot"/>{phaseLabel(room.phase)}</div>

        {room.phase === "lobby" && <div className="emptyState"><div className="bigIcon">🎮</div><h2>Waiting for players</h2><p>At least two players are needed to start.</p></div>}

        {room.phase === "selecting" && <div className="stage">
          <h2>{isSelector ? "Choose an anime opening or ending" : `${selector?.name || "A player"} is choosing an anime`}</h2>
          {isSelector ? <>
            <p className="muted">Search the imported playlist. Select the exact OP or ED video you want to use.</p>
            <input className="searchInput" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search anime or video title..." autoFocus/>
            <div className="videoResults">
              {videos.map(v => <button className="videoOption" key={v.videoId} onClick={() => selectVideo(v)}>
                <span><b>{v.title}</b><small>{formatTime(v.durationSeconds)} · YouTube playlist entry</small></span><span className="arrow">Select →</span>
              </button>)}
              {query && videos.length === 0 && <p className="muted">No matching playlist videos found.</p>}
            </div>
          </> : <Waiting text="Waiting for the anime selection..." />}
        </div>}

        {room.phase === "timestamp" && <div className="stage">
          <h2>{isTimestampPlayer ? "Choose the timestamp" : `${timestampPlayer?.name || "A player"} is choosing the timestamp`}</h2>
          {/* <p className="muted">Selected video: <b>{room.selectedVideo?.title}</b></p> */}
          {isTimestampPlayer ? <div className="timestampForm">
            <label>Timestamp (MM:SS or HH:MM:SS)</label>
            <input value={timestamp} onChange={e => setTimestamp(e.target.value)} placeholder="01:24.500"/>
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

        {room.phase === "processing" && <div className="emptyState"><div className="spinner"/><h2>Preparing your question</h2><p>Downloading video on the host computer, extracting the frame and cleaning temporary files...</p><div className="steps"><span>Video download</span><span>Frame extraction</span><span>Temporary cleanup</span></div></div>}

        {room.phase === "guessing" && <div className="stage">
          <h2>Which anime is this?</h2>

          <p className="muted">
            The selector automatically earns 1 point. Everyone else submits one answer.
            The highest similarity score earns 1 point; ties share the point.
          </p>

          {room.imageUrl
            ? <img className="questionImage" src={room.imageUrl} alt="Anime frame to identify"/>
            : <Waiting text="Loading question image..."/>
          }

          {room.currentSelectorId === socket.id ? (
            <div className="selectorMessage">
              <h3>You selected the anime for this round!</h3>
              <p>+1 POINT</p>
              <span>Enjoy the round! Wait for the other players to submit their guesses.</span>
            </div>
          ) : submitted ? (
            <div className="submitted">
              <b>Answer submitted!</b>
              <span>Waiting for the other players...</span>
            </div>
          ) : (
            <form className="guessForm" onSubmit={submitGuess}>
              <input
                value={answer}
                onChange={e => setAnswer(e.target.value)}
                placeholder="Enter anime title..."
                maxLength="100"
              />
              <button disabled={!answer.trim()}>Submit guess</button>
            </form>
          )}

          <p className="muted center">
            {guessProgress.submitted} / {guessProgress.total} answers submitted
            {/* {guessProgress.submitted || 0} / {guessProgress.total|| room.players.length} answers submitted */}
          </p>
        </div>}

        {room.phase === "reveal" && <div className="stage">
          <h2>Answer revealed</h2>
          {room.imageUrl && <img className="questionImage revealImage" src={room.imageUrl} alt="Anime frame"/>}
          <div className="correctAnswer"><small>Correct anime</small><h2>{room.lastResult?.correctTitle}</h2></div>
          <div className="answerList">
            {(room.lastResult?.answers || []).map(a => <div className="answerRow" key={a.playerId}><span>{a.playerName}</span><b>{a.guess}</b><span className={a.correct ? "good" : "bad"}>{a.correct ? `+1 · ${a.similarity}%` : `${a.similarity}%`}</span></div>)}
          </div>
          {isHost ? <button className="full" onClick={nextRound}>Start next round</button> : <Waiting text="Waiting for the host to start the next round..."/>}
        </div>}
      </section>
    </div>

    {/* <section className="panel hostTools">
      <div className="catalogueMap">
        <div><h3>Video-to-anime mapping</h3><p className="muted">Set the correct anime title for each imported OP/ED. This is used to validate guesses.</p></div>
        <button className="secondary" onClick={refreshCatalogue}>Refresh list</button>
        <div className="mappingList">
          {catalogue.map(v => <div className="mappingRow" key={v.videoId}>
            <span><b>{v.title}</b><small>{v.durationSeconds ? formatTime(v.durationSeconds) : 'Duration unavailable'}</small></span>
            <input value={mapping[v.videoId] ?? v.animeTitle ?? ''} onChange={e => setMapping(old => ({ ...old, [v.videoId]: e.target.value }))} placeholder="Canonical anime title"/>
            <button className="secondary" onClick={() => saveMapping(v.videoId)}>Save</button>
          </div>)}
        </div>
      </div>
    </section> */}
   {room.hostId === socket.id && (
  <section className="panel hostTools">
    <div>
      <h3>Host setup</h3>
      <p className="muted">
        Import the playlist catalogue on the host computer using yt-dlp.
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
  </section>
)}
    {message && <p className="notice">{message}</p>}
    <footer>Host computer processes the video. Other players receive only the extracted image.</footer>
  </main>;
}

function Waiting({ text }) { return <div className="waiting"><div className="spinner small"/><p>{text}</p></div>; }
function phaseLabel(phase) {
  return ({
    lobby: "LOBBY",
    selecting: "ANIME SELECTION",
    validating: "CHECKING VIDEO",
    timestamp: "TIMESTAMP SELECTION",
    processing: "PROCESSING",
    guessing: "GUESS THE ANIME",
    reveal: "ROUND RESULTS"
  })[phase] || phase.toUpperCase();
}
