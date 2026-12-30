"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..");
const id = "abc12345678";
const context = vm.createContext({ AbortController, setTimeout, clearTimeout });
vm.runInContext(fs.readFileSync(path.join(root, "shared/video-tags.js"), "utf8"), context);
const api = context.YTSPVideoTags;
const page = (videoId, keywords) => "<script>var ytInitialPlayerResponse = " +
  JSON.stringify({ videoDetails: { videoId, keywords } }) + ";</script>";
const read = (html) => JSON.parse(JSON.stringify(api.parseWatchPage(html, id)));

async function main() {
  const special = ['a "quote"', "braces { } and ] brackets", "back\\slash", "日本語", "a,b", "<img src=x onerror=alert(1)>"];
  assert.deepEqual(read(page(id, special)), special);
  // YouTube also serves the object with unquoted keys; text inside strings must survive.
  assert.deepEqual(read('<script>var ytInitialPlayerResponse = {a: {b: true}, videoDetails: {videoId: "' + id +
    '", keywords: ["one", "x, y: z", "{k: 1}"]}};</script>'), ["one", "x, y: z", "{k: 1}"]);
  assert.deepEqual(read(page(id, ["one", "one", "", "  ", null, 42, "two"])), ["one", "two"]);
  assert.deepEqual(read(page(id, [])), []);
  assert.deepEqual(read(page(id, undefined)), []);
  assert.deepEqual(read(page("different11", ["wrong"]) + page(id, ["right"])), ["right"]);
  assert.throws(() => read(page("different11", ["wrong"])), /unavailable/);
  assert.throws(() => read('<script>var ytInitialPlayerResponse = {"videoDetails":INVALID};</script>'), /unavailable/);
  assert.throws(() => read('<html>Consent or sign-in page</html>'), /unavailable/);
  assert.throws(() => read(page(id, "malformed")), /unavailable/);

  let request;
  context.fetch = async (url, options) => {
    request = { url, options };
    return { ok: true, text: async () => page(id, ["fetched"]) };
  };
  assert.deepEqual(JSON.parse(JSON.stringify(await api.fetchTags(id))), ["fetched"]);
  assert.equal(request.url, "https://www.youtube.com/watch?v=" + id);
  assert.equal(request.options.credentials, "include");
  await assert.rejects(api.fetchTags("https://other.example"), /Open a YouTube/);
  context.fetch = async () => ({ ok: false });
  await assert.rejects(api.fetchTags(id), /Could not load/);
  context.fetch = async () => { throw Object.assign(new Error(), { name: "AbortError" }); };
  await assert.rejects(api.fetchTags(id), /timed out/);

  // Exercise the actual MV3 message handler and its asynchronous response.
  let onMessage;
  const worker = vm.createContext({
    AbortController, setTimeout, clearTimeout, console,
    fetch: async () => ({ ok: true, text: async () => page(id, ["worker tag"]) }),
    chrome: { runtime: {
      onMessage: { addListener: (listener) => { onMessage = listener; } },
      onStartup: { addListener() {} }, onInstalled: { addListener() {} },
    } },
  });
  worker.self = worker;
  worker.importScripts = (file) => {
    if (file === "shared/video-tags.js") {
      vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), worker);
    }
  };
  vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), worker);
  const send = (videoId) => new Promise((resolve) => {
    assert.equal(onMessage({ type: "ytsp-get-video-tags", videoId }, {}, resolve), true);
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await send(id))), { videoId: id, tags: ["worker tag"] });
  assert((await send("invalid")).error);

  const prefsContext = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, "shared/prefs-lib.js"), "utf8"), prefsContext);
  const prefs = prefsContext.YTSPPrefs.normalizePrefs({ tabOrder: ["description", "comments"], tabVisibility: {} });
  assert(!prefs.tabOrder.includes("tags"));
  assert.equal(prefs.tabVisibility.tags, undefined);
  const legacy = prefsContext.YTSPPrefs.normalizePrefs({ tabOrder: ["tags", "description"], tabVisibility: { tags: true } });
  assert(!legacy.tabOrder.includes("tags"));
  assert.equal(legacy.tabVisibility.tags, undefined);
  console.log("Video tags: parser, fetch failures, worker messaging, and preference compatibility passed.");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
