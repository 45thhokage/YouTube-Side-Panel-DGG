/**
 * Stage the Firefox build in dist/firefox.  Same code as the Chromium build;
 * only the manifest differs:
 *   - the background is an event page (Firefox has no extension service worker)
 *   - Firefox needs an add-on id, a minimum version and a data declaration
 *
 * Run: node scripts/build-firefox.js, then zip the CONTENTS of dist/firefox.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "dist", "firefox");
const FILES = [
  "background.js", "content.css", "inject.js",
  "options.html", "options.js", "popup.html", "popup.js",
  "content", "icons", "shared", "LICENSE",
];

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));

// The worker's own importScripts list, in order, so the two cannot drift.
const worker = fs.readFileSync(path.join(ROOT, manifest.background.service_worker), "utf8");
const imports = Array.from(worker.matchAll(/importScripts\("([^"]+)"\)/g), (m) => m[1]);
manifest.background = { scripts: imports.concat(manifest.background.service_worker) };

manifest.browser_specific_settings = {
  gecko: {
    id: "youtube-side-panel-dgg@45thhokage",
    // The code needs 128 (MAIN-world content scripts); the data declaration
    // below needs 140 on desktop and 142 on Android, or the store warns.
    strict_min_version: "142.0",
    data_collection_permissions: { required: ["none"] },
  },
};

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
FILES.forEach((f) => fs.cpSync(path.join(ROOT, f), path.join(OUT, f), { recursive: true }));
fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("Firefox build staged in " + OUT);
