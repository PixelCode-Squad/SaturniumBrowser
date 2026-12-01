const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const ExtensionAPI = require("../src/extensions/ExtensionAPI");
const ExtensionHost = require("../src/extensions/ExtensionHost");
const ExtensionManager = require("../src/extensions/ExtensionManager");
const ExtensionPermissions = require("../src/extensions/ExtensionPermissions");
const BrowserManager = require("../src/browser/BrowserManager");
const themes = require("../extensions/official/saturnium-themes/extension");

function makeHost() {
    const scripts = [];
    const decorations = [];
    const browserContents = {
        isDestroyed: () => false,
        send: (channel, config) => {
            if (channel === "extensions-bookmark-decoration") decorations.push(config);
        },
        insertCSS: async () => "browser-css",
        removeInsertedCSS: async () => {}
    };
    const internalContents = {
        isDestroyed: () => false,
        getURL: () => pathToFileURL(path.resolve(__dirname, "..", "newtab.html")).href,
        executeJavaScript: script => {
            scripts.push(script);
            return Promise.resolve();
        },
        insertCSS: async () => "newtab-css",
        removeInsertedCSS: async () => {}
    };
    const host = new ExtensionHost({
        getWindow: () => ({ isDestroyed: () => false, webContents: browserContents }),
        getInternalContents: () => [internalContents],
        getWebContents: () => [],
        getActiveWebContents: () => null
    });
    return { host, scripts, decorations };
}

test("seasonal APIs require their independent declared permissions", () => {
    assert.deepEqual(
        ExtensionPermissions.sanitize(["newtab.effects", "bookmarks.decorate", "unknown"]),
        ["newtab.effects", "bookmarks.decorate"]
    );
    const api = new ExtensionAPI({
        id: "saturnium.themes",
        permissions: ["newtab.effects"],
        storage: {},
        host: {}
    });
    assert.equal(typeof api.newtabEffects.setSnow, "function");
    assert.throws(() => api.bookmarkDecoration, /Permissão negada: bookmarks.decorate/);
});

test("host accepts only bounded snow and bookmark-light options and clears contributions", () => {
    const { host, scripts, decorations } = makeHost();

    host.setSnow("saturnium.themes", { enabled: true });
    assert.ok(scripts.some(script => script.includes("setSnow(true)")));
    assert.throws(() => host.setSnow("saturnium.themes", { enabled: "yes" }), /Configuração de neve inválida/);
    assert.throws(() => host.setSnow("saturnium.themes", { enabled: true, css: "body{}" }), /Configuração de neve inválida/);

    host.setBookmarkDecoration("saturnium.themes", { enabled: true, mode: "colorful" });
    assert.deepEqual(decorations.at(-1), { enabled: true, mode: "colorful" });
    assert.throws(() => host.setBookmarkDecoration("saturnium.themes", { enabled: true, mode: "custom" }), /Configuração das luzes inválida/);
    assert.throws(() => host.setBookmarkDecoration("saturnium.themes", { enabled: true, mode: "static", css: "body{}" }), /Configuração das luzes inválida/);

    host.clear("saturnium.themes");
    assert.deepEqual(decorations.at(-1), { enabled: false, mode: "static" });
    assert.ok(scripts.some(script => script.includes("setSnow(false)")));
});

test("snow is applied to the file URL used by new tabs, not other local files", () => {
    const { host, scripts } = makeHost();
    const page = {
        isDestroyed: () => false,
        getURL: () => pathToFileURL(path.resolve(__dirname, "..", "history.html")).href,
        executeJavaScript: script => {
            scripts.push(script);
            return Promise.resolve();
        }
    };

    host.setSnow("saturnium.themes", { enabled: true });
    const appliedCount = scripts.length;
    host.applySnowTo(page);

    assert.ok(appliedCount > 0);
    assert.equal(scripts.length, appliedCount);
});

test("theme settings migrate legacy storage and persist seasonal controls without losing existing settings", () => {
    let stored = {
        themeId: "midnight",
        accent: "#123456",
        wallpaperId: "cosmos",
        wallpaperImage: null
    };
    const snowCalls = [];
    const lightCalls = [];
    const api = {
        storageAPI: {
            get: () => stored,
            set: value => { stored = structuredClone(value); }
        },
        theme: { apply: () => {} },
        newtab: {
            setWallpaper: () => {},
            clearWallpaper: () => {},
            pickImage: async () => null
        },
        newtabEffects: { setSnow: config => snowCalls.push(config) },
        bookmarkDecoration: { setLights: config => lightCalls.push(config) }
    };

    let instance = themes.activate(api);
    let state = instance.methods.getState();
    assert.equal(state.themeId, "midnight");
    assert.equal(state.accent, "#123456");
    assert.equal(state.wallpaperId, "cosmos");
    assert.equal(state.snowEnabled, false);
    assert.equal(state.lightsEnabled, false);
    assert.equal(state.lightsMode, "static");

    instance.methods.setSnow(true);
    instance.methods.setLights(true);
    instance.methods.setLightsMode("colorful");
    assert.equal(stored.themeId, "midnight");
    assert.equal(stored.accent, "#123456");
    assert.equal(stored.wallpaperId, "cosmos");
    assert.equal(stored.snowEnabled, true);
    assert.equal(stored.lightsEnabled, true);
    assert.equal(stored.lightsMode, "colorful");

    instance = themes.activate(api);
    state = instance.methods.getState();
    assert.equal(state.snowEnabled, true);
    assert.equal(state.lightsEnabled, true);
    assert.equal(state.lightsMode, "colorful");
    assert.deepEqual(snowCalls.at(-1), { enabled: true });
    assert.deepEqual(lightCalls.at(-1), { enabled: true, mode: "colorful" });
});

test("extension deactivation clears host-owned visual contributions", () => {
    const cleared = [];
    const manager = Object.create(ExtensionManager.prototype);
    manager.host = { clear: id => cleared.push(id) };
    manager.saveState = () => {};
    const record = {
        manifest: { id: "saturnium.themes" },
        enabled: true,
        instance: { deactivate() {} }
    };

    manager.deactivate(record);

    assert.deepEqual(cleared, ["saturnium.themes"]);
    assert.equal(record.enabled, false);
    assert.equal(record.instance, null);
});

test("initialization resends bookmark decoration after the extensions load", async () => {
    const events = [];
    const manager = {
        extensions: {
            initialize: async () => events.push("extensions"),
            host: { refreshBookmarkDecoration: () => events.push("decoration") }
        },
        tabManager: { createTab: () => events.push("tab") },
        performance: { start: () => events.push("performance") }
    };

    await BrowserManager.prototype.initialize.call(manager);

    assert.deepEqual(events, ["extensions", "tab", "decoration", "performance"]);
});
