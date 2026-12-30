<div align="center">

# 📺 YouTube Side Panel · DGG

**A SPA-aware dual-pane sidebar for YouTube · watch and read at the same time, with destiny.gg chat built in**

[![Chrome MV3](https://img.shields.io/badge/Chrome-MV3-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/)
[![Firefox 128+](https://img.shields.io/badge/Firefox-128%2B-FF7139?style=for-the-badge&logo=firefoxbrowser&logoColor=white)](#firefox)
[![YouTube](https://img.shields.io/badge/YouTube-watch%20pages-FF0000?style=for-the-badge&logo=youtube&logoColor=white)](https://www.youtube.com/)
[![Version](https://img.shields.io/badge/version-1.12.1-ff2d7a?style=for-the-badge)](manifest.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](LICENSE)

</div>

<div align="center">

<table>
  <tr>
    <td width="50%" align="center"><img src="https://github.com/user-attachments/assets/359cb370-1b32-47fc-9e07-c93732b4d817" alt="Side panel with comments" width="100%"><br><sub><b>Comments beside the player</b> · dual-pane watch layout</sub></td>
    <td width="50%" align="center"><img src="https://github.com/user-attachments/assets/dae5016a-8653-4e66-9e09-bde9c576e282" alt="Side panel tabs" width="100%"><br><sub><b>Tabbed sidebar</b> · description · comments · more</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/dgg-chat.png" alt="destiny.gg chat in the Dgg tab beside a YouTube video" width="100%"><br><sub><b>destiny.gg chat beside the video</b> · the Dgg tab</sub></td>
  </tr>
</table>

<video src="https://github.com/user-attachments/assets/6e1fba60-ed5c-4853-8101-27941ace5c6a" width="100%" controls></video>

</div>

---

YouTube Side Panel turns the watch page into a **draggable dual-pane layout**: video on one side, a tabbed panel on the other. Pull **description, comments, chapters, transcript, related, playlist, live chat, destiny.gg chat**, and more into a single sidebar — and keep watching while you scroll.

Built as a **vibe-coded fix / evolution** of [watch-and-read-comments-for-youtube](https://github.com/tberghuis/watch-and-read-comments-for-youtube), with SPA navigation support, per-channel layouts, and optional integration with [YouTube Comment Kit](https://chromewebstore.google.com/detail/youtube-comment-kit-%E2%80%94-com/pfgcilgpjedghceoheogpibogofhlbke).

> [!NOTE]
> This is the **DGG build**: [YouTube Side Panel](https://github.com/45thhokage/YouTube-Side-Panel) plus a **destiny.gg chat** tab. If you don't want the chat or its extra permissions, use the standard build. Install only one of the two.
>
> Compatible with **YouTube Comment Kit** — the **YCS** tab hosts Comment Kit’s sidebar root when that extension is installed.

---

## 📑 Contents

- [🌟 Core advantages](#-core-advantages)
- [✨ Features](#-features)
- [🧩 Tabs](#-tabs)
- [🔗 Compatibility](#-compatibility)
- [🚀 Quick start](#-quick-start)
- [⚙️ Settings](#️-settings)
- [💡 Tips](#-tips)
- [📦 Tech stack](#-tech-stack)
- [📄 License](#-license)
- [🙏 Acknowledgments](#-acknowledgments)

---

## 🌟 Core advantages

<table>
  <tr>
    <td width="50%" valign="top"><b>📺 Watch + read, one screen</b><br><sub>Player and content side by side — comments, description, and more stay visible while the video plays.</sub></td>
    <td width="50%" valign="top"><b>🔀 SPA-aware navigation</b><br><sub>Survives YouTube’s client-side route changes. Layout and tabs re-bind when you open another video without a full reload.</sub></td>
  </tr>
  <tr>
    <td valign="top"><b>🎛 Draggable split</b><br><sub>Resize the player / sidebar split freely. <b>Shift+drag</b> snaps (30%–100%); <b>double-click</b> resets to 75%.</sub></td>
    <td valign="top"><b>🧠 Channel layouts</b><br><sub>Save tabs, order, width and opening tab for one channel, or set what is on screen as the global default. Presets included.</sub></td>
  </tr>
  <tr>
    <td valign="top"><b>📑 Configurable tabs</b><br><sub>Show, hide, and <b>drag to reorder</b>: description, comments, YCS, chapters, transcript, ask, related, playlist, chat, dgg.</sub></td>
    <td valign="top"><b>🔌 Comment Kit friendly</b><br><sub>Dedicated <b>YCS</b> tab for YouTube Comment Kit’s sidebar when that extension is present.</sub></td>
  </tr>
  <tr>
    <td valign="top"><b>🧱 Row Fixer</b><br><sub>Choose how many videos, Shorts and posts fit in a row on Home, Subscriptions and channel pages.</sub></td>
    <td valign="top"><b>🛡 Audio Defender</b><br><sub>Leveler, limiter, boost, equalizer and mono, from a shield button in the player.</sub></td>
  </tr>
  <tr>
    <td colspan="2" valign="top"><b>💬 destiny.gg chat</b><br><sub>Its own <b>Dgg</b> tab beside the video, using your existing destiny.gg login, with a badge when someone mentions you.</sub></td>
  </tr>
  <tr>
    <td colspan="2" valign="top"><b>⚡ Toggle without uninstalling</b><br><sub>Master enable in the popup or options page — turn the dual-pane layout off and get stock YouTube back instantly.</sub></td>
  </tr>
</table>

---

## ✨ Features

### 📐 Dual-pane watch layout
- Injects a side panel on **YouTube watch pages** with a resizable split between player and content.
- Minimum sidebar width is configurable (default **280px**, range 200–480px).
- The player starts at **75%** of the window. Optional **smooth width animation** for snap, double-click reset, and layout restore (not free drag).

### 📑 Tabbed content zones
- **Below zone** — description & comments (native `#below` sections).
- **Secondary zone** — related, playlist, live chat, YCS (filtered `#secondary-inner` children).
- **Panel zone** — chapters, transcript & Ask (YouTube engagement panels).
- Native YouTube buttons (e.g. chapters / ask) can auto-switch to the matching tab.
- A tab with nothing to show (no chapters, no live chat…) says so instead of staying blank.
- **Video tags** are listed under the description, ready to copy.

### 💬 destiny.gg chat
- **Pull DGG chat** in the popup loads destiny.gg chat into the **Dgg** tab. The tab stays hidden until you use it.
- Uses the destiny.gg login already in your browser. Without one, the chat is still readable.
- The chat stays loaded while you use other tabs, and the tab shows a **badge** when someone mentions you.
- YouTube's own live chat is left untouched.

### 🧠 Layouts & preferences
- Preferences are kept **permanently** by default; a **this session** mode is one click away.
- **Save layout for this channel** keeps tabs, order, width and opening tab for the channel you are watching.
- **Set as global default** uses what is on screen for every channel without its own layout.
- Edits you do not save apply right away and are forgotten on reload. **Capture changes automatically** (off by default) saves them as you go.
- **Presets** — Default, Live chat, Music and Minimal, plus your own.
- **Backup** — export everything to a file, then import it by replacing or merging.

### 🧱 Around YouTube
- **Row Fixer** — items per row for videos, Shorts and posts; optional full titles, hidden avatars and hidden Shorts.
- **Playlists** — total running time on playlist pages and in the watch queue, time at faster speeds, and sorting by duration, views, upload date or channel.
- **Playback** — stop channel trailers from autoplaying and hide the "More videos" strip over paused embeds.
- **Audio Defender** — levels loud and quiet parts, with presets, boost, equalizer and mono.

### 🛠 Popup & options
- **Popup** — status and master switch, then Panel, Tabs, Rows, Playlists and Player.
- **Settings page** — every channel layout and preset, with the same drag-to-reorder tab list, plus backup and storage.

### 🔧 Resilience
- MAIN-world `inject.js` patches YouTube layout methods so the site doesn’t fight the sidebar.
- Content scripts re-apply on SPA navigations; observers keep panels and DOM in sync.

---

## 🧩 Tabs

| Tab | Zone | What it shows |
|-----|------|----------------|
| **Description** | below | Video description (expanded when selected) |
| **Comments** | below | Native comment thread |
| **YCS** | secondary | [YouTube Comment Kit](https://chromewebstore.google.com/detail/youtube-comment-kit-%E2%80%94-com/pfgcilgpjedghceoheogpibogofhlbke) sidebar root (`plasmo-yck-root-*`) |
| **Chapters** | panel | Chapters engagement panel |
| **Transcript** | panel | Searchable transcript, loaded for you when you open the tab |
| **Ask** | panel | Ask / AI engagement panel (when available) |
| **Related** | secondary | Related videos |
| **Playlist** | secondary | Playlist panel (when watching from a playlist) |
| **Chat** | secondary | Live chat frame |
| **Dgg** | secondary | destiny.gg chat (hidden until you pull it in or turn it on) |

Drag to reorder and toggle to show or hide any tab, from the **popup** or the **Settings** page. The arrows and the keyboard work too.

---

## 🔗 Compatibility

| | |
|---|---|
| **Upstream inspiration** | [tberghuis/watch-and-read-comments-for-youtube](https://github.com/tberghuis/watch-and-read-comments-for-youtube) |
| **Optional companion** | [YouTube Comment Kit](https://chromewebstore.google.com/detail/youtube-comment-kit-%E2%80%94-com/pfgcilgpjedghceoheogpibogofhlbke) — enables the **YCS** tab |
| **Browser** | Chromium-based browsers with **Manifest V3** support, and **Firefox 128+** |
| **Site** | `https://www.youtube.com/*` (watch-focused layout), plus `destiny.gg` for its chat |

---

## 🚀 Quick start

### Easiest — packed extension

1. Download the **packed extension** from [Releases](../../releases) (or the zip attached to the latest release).
2. Open Chrome → `chrome://extensions`.
3. Enable **Developer mode** (top right).
4. Extract the zip and use **Load unpacked** on the folder, **or** drag the zip onto the page.
5. Open any YouTube **watch** page — the side panel should appear.

No Git, no build step, no terminal required.

> [!TIP]
> **Load unpacked** is the better choice if you plan to update: replace the files in the same folder, press reload, and your settings stay. Dropping a new zip installs a separate copy with fresh settings — export a backup first.

### Firefox

Needs Firefox **128** or newer. Download `YouTube-Side-Panel-DGG-v1.12.1-firefox.zip` from [Releases](../../releases). The build is not signed by Mozilla yet, so how you install it depends on your Firefox:

**Regular Firefox** — works until you close the browser, then has to be loaded again (settings are reset too, so export a backup first):

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick the zip.

**Firefox Developer Edition, Nightly or ESR** — stays installed:

1. In `about:config`, set `xpinstall.signatures.required` to `false`.
2. Open `about:addons`, click the gear, choose **Install Add-on From File…** and pick the zip.

To build it yourself: `node scripts/build-firefox.js`, then load `dist/firefox/manifest.json` as a temporary add-on.

### From source (development)

1. Clone or download this repository.
2. Open Chrome → `chrome://extensions`.
3. Enable **Developer mode**.
4. **Load unpacked** → select this project folder.
5. Open any YouTube **watch** page — the side panel should appear.

```bash
git clone https://github.com/45thhokage/YouTube-Side-Panel-DGG
# then Load unpacked → YouTube-Side-Panel-DGG
```

### Permissions

This build asks for one more permission and one more site than the standard build, both for the chat:

| Permission | Why |
|------------|-----|
| `storage` | Preferences, channel layouts and presets (local browser storage only) |
| `cookies` | Let the embedded destiny.gg chat use your existing destiny.gg login |
| `destiny.gg` | Show the chat, pass it that login, and count mentions |
| `youtube.com` | Apply the layout, read video tags, and look up a channel you add in Settings |
| `youtube-nocookie.com/embed` | Hide the pause overlay in embedded players |

No tabs access, no history, no downloads, no other sites. No account, no remote API, no tracking — prefs stay in the browser.

**About the login:** browsers don't send destiny.gg's cookies to a chat embedded in YouTube. The extension re-saves your destiny.gg cookies as `SameSite=None; Secure` and copies them into the storage the embedded chat reads. This happens in the background whenever the extension is enabled in your browser, even if you never open the Dgg tab. It covers only destiny.gg cookies, and they are never sent anywhere else.

---

## ⚙️ Settings

### Popup
- **Panel** — save the channel layout, set the global default, apply a preset, pull DGG chat, capture on/off, storage mode
- **Tabs** — drag to reorder, toggle to show or hide, for this channel or globally
- **Rows** · **Playlists** · **Player** — the features above
- Reset layout, or open all settings

### Settings page
- Everything in the popup, plus:
  - **Channel layouts** — add, edit and remove any channel's layout
  - **Presets** — edit, rename, restore, or save your own
  - **Minimum sidebar width** and **smooth width animation**
  - **Backup & storage** — export, import, clear, and see how much is used

---

## 💡 Tips

- Hold **`Shift`** while dragging the split bar to **snap** (30%–100%, limited by min sidebar width).
- **Double-click** the split bar to jump back to **75%**.
- Master enable is in both the **popup** and **options** page.
- When adding a channel in Settings, a `youtube.com/channel/UC…` URL is the surest match.

---

## 📦 Tech stack

| | |
|---|---|
| **Type** | **MV3** extension for Chrome / Chromium and Firefox |
| **UI** | Popup + options page (dark YouTube-adjacent chrome) |
| **Content** | Modular scripts under `content/` + `content.css` |
| **MAIN world** | `inject.js` — layout method patches for `ytd-watch-flexy` |
| **Shared** | `shared/` — preferences, feature settings, tab sorting, video tags, destiny.gg session and mentions |
| **Background** | Service worker (`background.js`) |

**Content modules**

| File | Role |
|------|------|
| `core.js` | Namespace, constants, state |
| `prefs.js` | Preference load / storage / migrate |
| `channel-profiles.js` | Channel layouts and unsaved edits |
| `panels.js` | Engagement panel detection |
| `tabs.js` | Tab switching & zone visibility |
| `tab-bar.js` | Tab bar UI |
| `empty-state.js` | What a blank tab says |
| `tags.js` | Video tags under the description |
| `layout.js` | Dual-pane geometry |
| `navigation.js` | SPA navigation handling |
| `drag.js` | Split drag, snap, double-click reset |
| `notification-ontop.js` | Notification always on top |
| `row-fixer*.js` | Items per row on Home, Subscriptions and channels |
| `playlist-duration.js` | Playlist totals and sorting |
| `playback-tweaks.js` | Channel trailers and embed overlay |
| `audio*.js` | Audio Defender |
| `dgg.js` | Dgg tab and its chat frame |
| `dgg-frame.js` | Runs inside the chat: login and mentions |
| `index.js` | Entry: create UI, wire modules |

---

## 📄 License

YouTube Side Panel is open-sourced under the **[MIT License](LICENSE)** — © 2026 45thhokage. Free to use, modify, and distribute.

---

## 🙏 Acknowledgments

- Built as a fix / evolution of **[watch-and-read-comments-for-youtube](https://github.com/tberghuis/watch-and-read-comments-for-youtube)** by [tberghuis](https://github.com/tberghuis).
- **YCS** tab integrates with **[YouTube Comment Kit](https://chromewebstore.google.com/detail/youtube-comment-kit-%E2%80%94-com/pfgcilgpjedghceoheogpibogofhlbke)** when installed.

---

<div align="center">

<h3>⭐ Finding YouTube Side Panel useful?</h3>

**A Star helps others discover the project**

</div>
