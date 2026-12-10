---
title: xinema vendors its own SwiftShader Vulkan driver for linux-x64
area: app
paths:
  - vendor/swiftshader/
  - src/node-3d.ts
enforced_by:
  reason: "Vendoring a third-party binary and choosing its source and license is a supply-chain judgement made by a person, not something a check can decide."
---

## 決定

3D export in Node needs a Vulkan driver, and xinema carries its own software one instead of borrowing Chrome's or requiring a GPU: the SwiftShader ICD (Apache-2.0, license kept next to the binary) under `vendor/swiftshader/linux-x64/`. It is selected only on linux-x64 and only when `VK_DRIVER_FILES` is not already set. Windows and macOS use the system's native GPU API and stop with a clear error when no adapter exists.

## 理由

Servers that export video usually have no GPU. A bundled driver makes the same export work in a plain container (only the Vulkan loader is needed), and keeps the exact driver version under our control. Borrowing one from a browser install ties exports to a browser package and its updates.

## 守り方

Update the binary only from a source whose license permits redistribution, keep its license file in the same folder, and rerun the Docker figures in `docs/specs/app.md` when it changes. Do not add binaries for other platforms without a decision here.
