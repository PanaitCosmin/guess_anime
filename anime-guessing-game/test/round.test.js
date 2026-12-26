const test = require("node:test");
const assert = require("node:assert/strict");
const game = require("../server/round");

function setup(duration = 120) {
  const players = new Map([1,2,3,4].map(id => [id, {id, score:0, connected:true}]));
  const room = {duration, players, currentSelectorId:1, answerTitle:"AA :2", deadline:duration*1000};
  room.round = game.createRound(room);
  return room;
}

test("all durations, exact boundaries, selector bonus and expiration", () => {
  for (const duration of game.durations) {
    const room = setup(duration);
    const r = room.round;
    assert.equal(r.cooldown, Math.min(15000,Math.max(5000,150*duration)));
    game.advance(room, r.duration/4-1);
    assert.equal(r.period,"Great");
    game.advance(room, r.duration/4);
    assert.equal(r.period,"Normal");
    game.submit(room,2,"aa2");
    game.advance(room, r.duration/2);
    assert.equal(r.period,"Rush");
    game.submit(room,3,"AA2");
    r.entries.get(4).draft = "a a-2!";
    game.advance(room, r.duration);
    assert.deepEqual([...room.players.values()].map(p => p.score), [1,1,0.75,0.5]);
  }
});

test("great guesses lock privately, block selector bonus and score once", () => {
  const room = setup();
  for (const id of [2,3,2]) game.submit(room,id,"AA2");
  assert.equal(game.view(room,2).tiles.join(""),room.answerTitle);
  assert.deepEqual(game.view(room,4).tiles,[null,null," ",null,null]);
  game.advance(room,30000);
  assert.deepEqual([...room.players.values()].map(p => p.score),[0,1.5,1.5,0]);
});

test("rush reveals a single remaining position per interval", () => {
  const room = setup();
  for (let i=0; i<=4; i++) {
    game.advance(room,60000+i*15000);
    assert.equal(new Set(room.round.hidden).size,4-i);
  }
  assert.equal(game.view(room,2).tiles.join(""),room.answerTitle);
});

test("wrong answer clears draft and blocks input for exactly 13.5 seconds", () => {
  const room = setup(90);
  const e = room.round.entries.get(2);
  e.draft = "wrong";
  game.submit(room,2,e.draft);
  assert.equal(e.draft,"");
  game.advance(room,13499);
  game.submit(room,2,"aa2");
  assert.equal(e.points,0);
  game.advance(room,13500);
  game.submit(room,2,"aa2");
  assert.equal(e.points,1.5);
});

test("Dice comparison ignores case, spacing and punctuation, retaining numbers", () => {
  assert.equal(game.similarity("Re:Zero - 2", "rezero2"),1);
  assert.equal(game.similarity("abcdefghijk","abcdefghijx"),0.9);
  assert.equal(game.similarity("One Punhc Men","One Punch Man"),0.5);
});
