const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ExtensionRepository = require("../src/extensions/ExtensionRepository");

function sha256(contents) {
    return crypto.createHash("sha256").update(contents).digest("hex");
}

test("installs catalog files atomically and rejects files with invalid hashes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "saturnium-extensions-"));
    const files = {
        "manifest.json": Buffer.from(JSON.stringify({
            id: "saturnium.sample",
            name: "Sample",
            version: "1.0.0",
            main: "extension.js"
        })),
        "extension.js": Buffer.from("module.exports = { version: 1 };")
    };
    const extension = {
        id: "saturnium.sample",
        directory: "sample",
        version: "1.0.0",
        files: Object.entries(files).map(([filePath, contents]) => ({
            path: filePath,
            sha256: sha256(contents)
        }))
    };
    const responses = new Map();
    const request = async url => {
        const key = new URL(url).pathname;
        if (!responses.has(key)) throw new Error(`Unexpected request: ${key}`);
        return responses.get(key);
    };
    const repository = new ExtensionRepository({ root, request });

    try {
        for (const [filePath, contents] of Object.entries(files)) {
            responses.set(`/PixelCode-Squad/SaturniumBrowser-Extensions/main/extensions/official/sample/${filePath}`, contents);
        }
        responses.set(
            "/PixelCode-Squad/SaturniumBrowser-Extensions/main/catalog.json",
            Buffer.from(JSON.stringify({ schemaVersion: 1, extensions: [extension] }))
        );
        await repository.sync();

        const installed = path.join(repository.installedRoot, extension.id);
        assert.equal(fs.readFileSync(path.join(installed, "extension.js"), "utf8"), files["extension.js"].toString());

        const invalid = {
            ...extension,
            version: "1.0.1",
            files: extension.files.map(file => ({ ...file, sha256: "0".repeat(64) }))
        };
        await assert.rejects(repository.installIfChanged(invalid), /Integridade inválida/);
        assert.equal(fs.readFileSync(path.join(installed, "extension.js"), "utf8"), files["extension.js"].toString());
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("rejects unsafe catalog file paths", () => {
    assert.throws(() => ExtensionRepository.validateCatalog({
        schemaVersion: 1,
        extensions: [{
            id: "saturnium.sample",
            directory: "sample",
            version: "1.0.0",
            files: [
                { path: "manifest.json", sha256: "a".repeat(64) },
                { path: "../outside.js", sha256: "b".repeat(64) }
            ]
        }]
    }), /Arquivo inválido/);

    assert.throws(() => ExtensionRepository.validateCatalog({
        schemaVersion: 1,
        extensions: [{
            id: "..",
            directory: "sample",
            version: "1.0.0",
            files: [{ path: "manifest.json", sha256: "a".repeat(64) }]
        }]
    }), /Entrada inválida/);
});
