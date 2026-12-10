---
title: The browser preview draws the current frame before all assets are loaded
area: app
paths:
  - src/progressive.ts
  - src/player.ts
enforced_by:
  reason: "Whether playback should wait for a missing asset is a viewing-experience judgement; tests can pin the chosen behavior but cannot say which choice is right."
---

## 決定

The browser preview loads assets progressively and never blocks the clock on them: the first frame is drawn once the images and videos visible there are settled, missing ones draw the existing placeholder and are filled in on arrival, and seeks re-prioritize the remaining work. `destroy()` and `setProps()` abort what is no longer needed. The Node export keeps loading everything before drawing.

## 理由

A preview exists to show the first frame quickly. Waiting for the whole composition leaves a large scene blank for seconds (30 images and 30 audio clips: about 2.5 s before, 0.3 s after). Filling in placeholders keeps playback timing honest, and the export keeps its all-then-draw order so output is unchanged.

## 守り方

New preview code reads through `ProgressiveAssets`; `tests/player-progressive.test.ts` and `tests/progressive.test.ts` pin the first-frame gate, re-prioritization and abort behavior, and the player tests pin the audio call order. Changing the policy means changing this decision and those tests together.