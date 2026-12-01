const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
const extensionsRoot = path.join(root, "extensions", "official");
const catalog = {
    schemaVersion: 1,
    extensions: []
};

function listFiles(directory, relative = "") {
    const files = [];
    for (const entry of fs.readdirSync(path.join(directory, relative), { withFileTypes: true })) {
        const filePath = path.join(relative, entry.name);
        if (entry.isDirectory()) files.push(...listFiles(directory, filePath));
        else if (entry.isFile()) files.push(filePath.split(path.sep).join("/"));
    }
    return files.sort();
}

for (const entry of fs.readdirSync(extensionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const extensionRoot = path.join(extensionsRoot, entry.name);
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionRoot, "manifest.json"), "utf8"));
    catalog.extensions.push({
        id: manifest.id,
        directory: entry.name,
        version: manifest.version,
        files: listFiles(extensionRoot).map(file => ({
            path: file,
            sha256: crypto.createHash("sha256")
                .update(fs.readFileSync(path.join(extensionRoot, ...file.split("/"))))
                .digest("hex")
        }))
    });
}

catalog.extensions.sort((a, b) => a.id.localeCompare(b.id));
fs.writeFileSync(path.join(root, "catalog.json"), `${JSON.stringify(catalog, null, 2)}\n`, "utf8");

const readmePath = path.join(root, "README.md");
if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(readmePath, [
        "# SaturniumBrowser Extensions",
        "",
        "Repositório das extensões oficiais do SaturniumBrowser. O navegador consulta `catalog.json` ao iniciar e instala atualizações sem exigir uma nova versão do navegador.",
        "",
        "## Atualizar uma extensão",
        "",
        "1. Edite os arquivos em `extensions/official/<pasta-da-extensão>/`.",
        "2. Atualize o campo `version` no `manifest.json`.",
        "3. Execute `node scripts/generate-extension-catalog.js`.",
        "4. Envie as alterações para a branch `main`.",
        "",
        "O navegador verifica os hashes publicados no catálogo e carrega os arquivos atualizados na próxima inicialização.",
        ""
    ].join("\n"), "utf8");
}
