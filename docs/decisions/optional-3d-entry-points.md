---
title: 3D rendering lives behind separate entry points with optional dependencies
area: app
paths:
  - src/three.ts
  - src/node-3d.ts
  - package.json
enforced_by:
  reason: "Which dependencies stay optional and which entry owns them is a packaging judgement; no lint can tell whether a new import belongs in the core."
---

## 決定

The core entries (`xinema`, `xinema/browser`, `xinema/node`) must not import three.js, Dawn or glTF tooling. They only know the `model` node and a `Platform.loadModel` hook. The renderers live in `xinema/three` (browser) and `xinema/node-3d` (Node), and every 3D dependency is an optional peer dependency.

## 理由

Most scenes have no 3D. Importing three.js or loading a native WebGPU binding for them would add weight and a failure mode (missing Vulkan) to every export.

## 守り方

New 3D code goes under those two entries or the shared runtime they use. A missing optional package must fail with an error that names the package. Before adding an import of a 3D package anywhere else, check that the core entries still load without it.
