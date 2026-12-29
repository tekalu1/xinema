---
title: The browser preview draws early but waits for the sound at the playhead before playing
area: app
paths:
  - src/progressive.ts
  - src/player.ts
enforced_by:
  reason: "Whether playback should wait for a missing asset is a viewing-experience judgement; tests can pin the chosen behavior but cannot say which choice is right."
---

## 決定

The browser preview draws the first frame once the images and videos visible there are settled; missing ones draw a placeholder and never block the clock. Only audio does: it loads from the start, and `play()` waits until the sounds at the playhead are decoded or have failed. The Node export loads everything before drawing.

## 理由

A preview exists to show the first frame quickly (a 30-image scene: about 2.5 s when waiting for all of it, 0.3 s without). A missing picture is visibly a placeholder, but a picture running ahead in silence reads as broken audio, and a music video is one long song.

## 守り方

`tests/player-progressive.test.ts`, `tests/progressive.test.ts` and `tests/player-audio-wait.test.ts` pin the first-frame gate, re-prioritization, abort and the audio wait. Change them together with this decision.
