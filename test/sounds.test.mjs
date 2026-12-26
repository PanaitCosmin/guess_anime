import {test} from "node:test";
import assert from "node:assert/strict";
import {cueFor} from "../src/sounds.mjs";

const guessing = (points = 0, wait = 0, period = "Great") => ({
  phase: "guessing", round: {period, activity: [{id:"p", points, wait}]}
});
test("private cues fire once per change", () => {
  const turn = {phase:"timestamp",timestampPlayerId:"p"};
  assert.equal(cueFor(null,turn,"p"),"turn");
  assert.equal(cueFor(turn,turn,"p"),undefined);
  assert.equal(cueFor(null,turn,"q"),undefined);
  assert.equal(cueFor(guessing(),guessing(0,5),"p"),"wrong");
  assert.equal(cueFor(guessing(0,5),guessing(0,4),"p"),undefined);
  assert.equal(cueFor(guessing(),guessing(1),"q"),undefined);
  assert.equal(cueFor(guessing(),guessing(1),"p"),"correct");
  const rush=guessing(0,0,"Rush");
  assert.equal(cueFor(guessing(),rush,"p"),"rush");
  assert.equal(cueFor(rush,rush,"p"),undefined);
});
test("immediate results play the last solve only once", () => {
  const end={phase:"finalReveal", lastResult:{answers:[{playerId:"p",correct:true}]}};
  assert.equal(cueFor(guessing(),end,"p"),"correct");
  assert.equal(cueFor(guessing(1),end,"p"),undefined);
  assert.equal(cueFor(end,end,"p"),undefined);
});
