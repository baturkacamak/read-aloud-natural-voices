import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";

function event() {
  const handlers = [];
  return {
    addListener(handler) { handlers.push(handler); },
    emit(...args) { handlers.forEach(handler => handler(...args)); },
  };
}

let locale = "initial";
let localeChanged;
let finishLoading;
globalThis.SesliOkuI18n = {
  ready: new Promise(resolve => { finishLoading = resolve; }),
  subscribe(handler) { localeChanged = handler; },
  t(key) { return `${locale}:${key}`; },
};
globalThis.SesliOkuVault = { async list() { return []; } };

const menus = new Map();
const duplicates = [];
const runtime = { onInstalled: event(), onStartup: event(), onMessage: event() };
globalThis.chrome = {
  runtime,
  contextMenus: {
    onClicked: event(),
    removeAll(callback) {
      setImmediate(() => { menus.clear(); callback(); });
    },
    create(item, callback) {
      setImmediate(() => {
        if (menus.has(item.id)) {
          runtime.lastError = { message: `Cannot create item with duplicate id ${item.id}` };
          duplicates.push(runtime.lastError.message);
        } else menus.set(item.id, item);
        callback?.();
        delete runtime.lastError;
      });
      return item.id;
    },
  },
  storage: {
    local: { async get() { return {}; }, async set() {}, async remove() {} },
    onChanged: event(),
  },
  commands: { onCommand: event() },
  tabs: { onRemoved: event(), onUpdated: event() },
  alarms: { onAlarm: event() },
};

await import("../src/background.js");

// Edge can dispatch an install/reload while the stored locale is loading.
runtime.onInstalled.emit();
locale = "tr";
localeChanged?.();
finishLoading();
for (let index = 0; index < 20; index++) await nextTurn();

assert.deepEqual(duplicates, [], "install and locale startup must not create duplicate menu IDs");
assert.equal(menus.size, 4);
assert.ok([...menus.values()].every(item => item.title.startsWith("tr:")));

locale = "fr";
localeChanged?.();
locale = "en";
localeChanged?.();
for (let index = 0; index < 20; index++) await nextTurn();

assert.deepEqual(duplicates, [], "rapid locale changes must not create duplicate menu IDs");
assert.equal(menus.size, 4);
assert.ok([...menus.values()].every(item => item.title.startsWith("en:")));
console.log("Context menus: concurrent installation and localization checks passed.");
