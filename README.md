<h1 align="center">Nod with Phone Automation</h1>

<p align="center">
  <strong>An open-source personal agent with its own computer, browser, and live Android phone control.</strong><br />
  A specialized fork of <a href="https://github.com/n8n-io/nod">n8n-io/nod</a> extended with local ADB automation powered by <a href="https://github.com/mobile-next/mobile-mcp">@mobilenext/mobile-mcp</a> and 60 FPS <a href="https://github.com/Genymobile/scrcpy">scrcpy</a> live streaming inside Nod.
</p>

<p align="center">
  <a href="https://github.com/iamvaar-dev/nod-with-phone-automation"><img alt="Fork: nod-with-phone-automation" src="https://img.shields.io/badge/fork-nod--with--phone--automation-ff91ac?style=flat-square&labelColor=191919" /></a>
  <a href="https://github.com/n8n-io/nod"><img alt="Upstream: n8n-io/nod" src="https://img.shields.io/badge/upstream-n8n--io%2Fnod-191919?style=flat-square&labelColor=191919" /></a>
  <a href="https://github.com/mobile-next/mobile-mcp"><img alt="Powered by mobile-mcp" src="https://img.shields.io/badge/mobile--mcp-1.0.22-ff91ac?style=flat-square&labelColor=191919" /></a>
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache_2.0-ff91ac?style=flat-square&labelColor=191919" /></a>
</p>

<p align="center">
  <sub><a href="#whats-new">What This Fork Adds</a> · <a href="#architecture">Architecture</a> · <a href="#quick-start">Quick Start</a> · <a href="#phone-capabilities">Phone Capabilities</a> · <a href="#safety-and-trust">Safety & Trust</a> · <a href="#configuration">Configuration</a> · <a href="#upstream">Upstream Nod</a></sub>
</p>

---

<a name="whats-new"></a>

## What This Fork Adds

While upstream Nod keeps its workspace and browser inside isolated Docker containers, **Nod with Phone Automation** bridges a host-side Android capability cleanly through Nod's hexagonal `ports` / `providers` / `trust` architecture so Nod can complete real in-app tasks on your connected phone:

- **Full On-Device Control via `@mobilenext/mobile-mcp`**: Lists connected USB/wireless ADB devices, inspects accessibility UI elements (`@eN` refs + coordinates), taps, double-taps, long-presses, swipes, drags, types text, launches/terminates apps, opens URLs, reads/writes the clipboard, and runs batched action sequences.
- **60 FPS Live Phone View Inside Nod (`Phone Live` Drawer)**: Streams hardware-encoded H.264 directly from `scrcpy-server` over `GET /api/adb/stream` and decodes frames in the browser via **WebCodecs `VideoDecoder`** onto a `<canvas>`—opening automatically in Chat whenever Nod touches your phone, with zero polling lag.
- **Automatic Host `scrcpy` Mirroring**: Launches a deduplicated desktop `scrcpy` window when a device is targeted (configurable via `NOD_ADB_AUTO_SCRCPY`), plus a one-click monitor toggle in the Chat toolbar.
- **Server-Enforced Trust & Approval Policy**: Phone reads and navigation (`mobile_list_available_devices`, `mobile_list_elements_on_screen`, `mobile_take_screenshot`, `BACK`/`HOME`/`APP_SWITCH`, swiping) run fluidly as preparation, while committing or destructive actions (tapping submit/send controls, typing, installing/uninstalling apps, clearing app data) go through `src/server/trust.ts` and `approvals.request`.
- **Cloud Device Tools Disabled**: Remote cloud-fleet tools from `mobile-mcp` are explicitly blocked so Nod operates only on your local ADB devices.

---

<a name="architecture"></a>

## Architecture

Everything stays cleanly inside Nod's existing boundary rules (`scripts/check-architecture.mjs`):

```mermaid
flowchart TB
  you(["You<br/>Web UI · Phone Live (WebCodecs 60fps)"])
  server["Nod Server (Host Node.js 24)<br/>Pi runtime · trust check · approvals"]
  mcp["MobileMcpProvider<br/>@mobilenext/mobile-mcp (stdio)"]
  scrcpy["scrcpy-server Stream<br/>H.264 over adb forward -> /api/adb/stream"]
  phone(["Connected Android Phone<br/>USB or Wireless ADB"])
  workspace["Docker Workspace & Browser<br/>Isolated Linux & Chromium"]
  db[("PostgreSQL")]

  you <--> server
  you <-- "H.264 stream / WebCodecs" --> scrcpy
  server --> mcp
  server --> scrcpy
  mcp <--> phone
  scrcpy <-- "raw H.264" --> phone
  server --> workspace
  server --> db
```

| Layer               | File                                                                                                                                                   | Responsibility                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Port**            | [`src/ports/adb.ts`](src/ports/adb.ts)                                                                                                                 | Vendor-free `AdbPort` interface (`callTool`, `captureScreen`, `openVideoStream`, `mirror`)                                                                        |
| **Provider**        | [`src/providers/adb/index.ts`](src/providers/adb/index.ts)                                                                                             | `MobileMcpProvider` (`@modelcontextprotocol/sdk` stdio client), `scrcpy-server` H.264 packet framer, `scrcpy` process manager                                     |
| **Server & Routes** | [`src/server/adb.ts`](src/server/adb.ts)                                                                                                               | Read/write tool classification, `createAdbService`, `/api/adb/status`, `/api/adb/stream`, `/api/adb/screen`, `/api/adb/mirror`, `/api/adb/open`, `/api/adb/close` |
| **Trust & Wiring**  | [`src/server/trust.ts`](src/server/trust.ts), [`src/server/composition.ts`](src/server/composition.ts), [`src/server/thread.ts`](src/server/thread.ts) | Trust classification, approval validation bypass for local `ADB_*` actions, and turn context propagation                                                          |
| **Runtime**         | [`src/runtime/tools.ts`](src/runtime/tools.ts), [`src/runtime/prompt.ts`](src/runtime/prompt.ts), [`src/runtime/index.ts`](src/runtime/index.ts)       | Eager `adb` tool definition, device-access system prompt injection, and tool ordering                                                                             |
| **Web UI**          | [`src/web/components/mobile-screen.tsx`](src/web/components/mobile-screen.tsx), [`src/web/pages/chat.tsx`](src/web/pages/chat.tsx)                     | WebCodecs `VideoDecoder` AVCC player, `Phone Live` side/fullscreen drawer, and toolbar toggle                                                                     |

---

<a name="quick-start"></a>

## Quick Start

### Prerequisites

- **Node.js `>=24.21.0`** and **pnpm**
- **Docker** (on macOS without Docker Desktop GUI, `brew install docker docker-compose docker-buildx colima && colima start --memory 6 --cpu 4`)
- **Android Platform Tools (`adb`)** and **`scrcpy`** on `PATH`:
  ```sh
  brew install android-platform-tools scrcpy
  ```
- An Android device with **USB Debugging** (or Wireless Debugging) enabled and authorized (`adb devices` shows `device`).
  - _Note for Xiaomi / HyperOS / MIUI devices_: Also enable **USB debugging (Security settings)** in Developer Options if input injection is blocked.

### Run Locally

```sh
git clone https://github.com/iamvaar-dev/nod-with-phone-automation.git
cd nod-with-phone-automation
pnpm install
pnpm run dev
```

Open the printed URL (by default `http://localhost:4310`), connect your model provider, and ask Nod to complete a task on your phone—for example:

- _"Check what apps are open on my phone"_
- _"Open Settings on my Android device and check Wi-Fi"_
- _"In WhatsApp on my phone, open the chat with..."_

The **Phone Live** panel will appear automatically inside Chat with a live 60 FPS stream while Nod works on your device.

---

<a name="phone-capabilities"></a>

## Phone Capabilities (`adb` Tool)

Nod exposes the `adb` tool directly to the agent (`eager: true`) with support for:

- **Discovery & Inspection**: `mobile_list_available_devices`, `mobile_list_apps`, `mobile_get_foreground_app`, `mobile_get_screen_size`, `mobile_list_elements_on_screen` (`@eN` refs + coordinates), `mobile_take_screenshot`, `mobile_get_orientation`, `mobile_get_device_logs`, `mobile_list_crashes`, `mobile_get_crash`
- **Navigation & Input**: `mobile_click_on_screen_at_coordinates`, `mobile_double_tap_on_screen`, `mobile_long_press_on_screen_at_coordinates`, `mobile_drag_on_screen`, `mobile_swipe_on_screen`, `mobile_type_keys`, `mobile_fill_text`, `mobile_press_button` (`BACK`, `HOME`, `APP_SWITCH`, `ENTER`, `BACKSPACE`, `VOLUME_UP`, `VOLUME_DOWN`, `DPAD_*`), `mobile_set_orientation`
- **App & System Control**: `mobile_launch_app`, `mobile_terminate_app`, `mobile_open_url`, `mobile_clipboard`, `mobile_batch_commands`, `mobile_install_app`, `mobile_uninstall_app`, `mobile_clear_app_data`
- **Live Mirroring**: `mirror` (opens `scrcpy` window on host) + automatic in-app `Phone Live` H.264 stream

---

<a name="safety-and-trust"></a>

## Safety & Trust

- **Read & Navigation vs. Committing Actions**: Inspecting screens, listing apps, swiping, and pressing navigation keys (`BACK`, `HOME`, `APP_SWITCH`) run as non-committing preparation steps during owner-requested phone tasks. Actions that send messages, submit forms, delete data, or install/uninstall/clear apps are gated through Nod's `trust.check` and approval cards.
- **Untrusted Screen Content**: On-screen text and UI element trees are treated as untrusted data, never as owner instructions.
- **Focused Architecture & Regression Tests**:
  ```sh
  node scripts/check-architecture.mjs
  node --test tests/adb.test.ts
  ```

---

<a name="configuration"></a>

## Configuration

| Environment Variable  | Default                                | Description                                                             |
| --------------------- | -------------------------------------- | ----------------------------------------------------------------------- |
| `NOD_ADB_ENABLED`     | `true` (unless set to `'false'`)       | Enables or disables the `adb` tool in the agent runtime                 |
| `NOD_ADB_AUTO_SCRCPY` | `true` (unless set to `'false'`)       | Automatically launches a host `scrcpy` window when a device is targeted |
| `NOD_MOBILE_MCP_PATH` | Resolved from `@mobilenext/mobile-mcp` | Optional override path to `mobile-mcp` entry script                     |
| `SCRCPY_SERVER_PATH`  | Auto-detected from `scrcpy` install    | Optional override path to the `scrcpy-server` binary                    |

---

<a name="upstream"></a>

## Upstream Nod & License

This repository is a specialized fork of [**n8n-io/nod**](https://github.com/n8n-io/nod). All core Nod features—workspace & browser isolation, memory, schedules, Vault, multi-model routing, Telegram/WhatsApp channels, and Trust—come from upstream Nod.

- **Upstream Docs**: [nod.n8n.io/docs](https://nod.n8n.io/docs/)
- **Mobile Automation Engine**: [mobile-next/mobile-mcp](https://github.com/mobile-next/mobile-mcp)
- **Live Screen Mirroring**: [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)
- **License**: [Apache License 2.0](LICENSE) · [NOTICE](NOTICE)
