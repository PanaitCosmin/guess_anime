const test = require("node:test");
const assert = require("node:assert/strict");
const { io: connect } = require("socket.io-client");
const { once } = require("node:events");
const { setTimeout: sleep } = require("node:timers/promises");

// Keep real Socket.IO transport and room handlers. Only the media and database are fixtures.
function fixture(path, exports) {
  require.cache[require.resolve(path)] = { loaded: true, exports };
}
fixture("../server/db", { prepare: () => ({
  get: () => ({ video_id: "clip", anime_title: "Re:Zero", title: "Secret", duration_seconds: 90 }),
  run() {}
}) });
fixture("../server/services/video", {
  prepareVideo: async () => ({videoPath:"video"}),
  extractFrame: async (_, time) => ({imageUrl: "/frames/" + time}),
  deleteFrame() {}, deletePreparedVideo() {}
});
const { server, io } = require("../server/index");

async function until(check) {
  for (let i=0; i<400; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting for room update");
}

test("multiplayer round, pause, disconnect, auto-submit and rematch", {timeout:45000}, async t => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const clients = Array.from({length:5}, () => connect("http://127.0.0.1:" + server.address().port,
    { transports:["websocket"], forceNew:true }));
  t.after(() => { clients.forEach(c => c.disconnect()); io.close(); });
  for (const c of clients) c.on("room:update", room => c.room = room);
  const host = clients[0];
  const send = (c, event, data={}) => c.timeout(2000).emitWithAck(event, {roundNumber:1, ...data});
  async function ok(...args) {
    const result = await send(...args);
    assert.ok(result.ok, result.error);
    return result;
  }
  const {room} = await ok(host,"room:create",{name:"Host"});
  assert.equal(room.duration,120);
  for (const [i,c] of clients.slice(1).entries()) await ok(c,"room:join",{code:room.code,name:"Guest"+i});
  assert.equal((await send(clients[1],"game:set-duration",{duration:60})).ok,false);
  await ok(host,"game:set-duration",{duration:30});
  await ok(host,"game:set-rounds",{rounds:1});
  await ok(host,"game:start");
  await until(() => host.room.phase === "selecting");
  const selector = clients.find(c => c.id === host.room.currentSelectorId);
  await ok(selector,"turn:select-video",{videoId:"clip"});
  await ok(selector,"turn:confirm-video",{videoId:"clip",animeTitle:"Re:Zero"});
  await until(() => host.room.phase === "timestamp");
  const a = clients.find(c => c.id === host.room.timestampPlayerId);
  const [b,c,d] = clients.filter(x => x !== selector && x !== a);
  await ok(a,"timestamp:submit",{timestamp:"00:01"});
  await until(() => b.room.phase === "guessing");
  assert.equal(JSON.stringify(b.room).includes("Re:Zero"),false);
  assert.equal((await send(selector,"timestamp:vote")).ok,false);
  await ok(a,"guess:submit",{answer:"re zero"});
  await ok(b,"guess:submit",{answer:"wrong"});
  assert.equal((await send(b,"guess:submit",{answer:"rezero"})).ok,false);
  c.emit("guess:draft",{roundNumber:1,answer:"RE-ZERO!"});
  for (const x of [a,b,c]) await ok(x,"timestamp:vote");
  await until(() => c.room.round?.votes === 3);
  assert.equal(a.room.round.tiles.join(""),"Re:Zero");
  assert.ok(c.room.round.tiles.every(x => x === null));
  d.disconnect();
  await until(() => a.room.phase === "timestamp");
  const paused = a.room.round;
  await sleep(1100);
  assert.equal((await send(a,"timestamp:submit",{timestamp:"00:01"})).ok,false);
  await ok(a,"timestamp:submit",{timestamp:"00:02"});
  await until(() => a.room.phase === "guessing");
  assert.deepEqual(a.room.round,paused);
  assert.equal((await send(a,"timestamp:vote")).ok,false);
  await sleep(8100);
  await ok(b,"guess:submit",{answer:"Re:Zero"});
  await sleep(20000);
  assert.ok(c.room.round.tiles.some(Boolean));
  await until(() => a.room.phase === "finalReveal");
  assert.deepEqual(a.room.lastResult.answers.map(e => e.points).sort(),[0,0.5,1,1.5]);
  assert.equal(a.room.lastResult.selectorPoints,0);
  const active = clients.filter(x => x.connected);
  for (const x of active) await ok(x,"game:skip-final-results");
  await until(() => a.room.phase === "results");
  for (const x of active) await ok(x,"game:play-again");
  await until(() => a.room.phase === "lobby");
  assert.equal(a.room.duration,30);
  assert.ok(a.room.players.every(p => p.score === 0));
});
