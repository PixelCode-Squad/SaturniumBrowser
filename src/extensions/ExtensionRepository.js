const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const path = require("path");

const REPOSITORY_OWNER = "PixelCode-Squad";
const REPOSITORY_NAME = "SaturniumBrowser-Extensions";
const REPOSITORY_BRANCH = "main";
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const REQUEST_TIMEOUT = 8000;

function requestBuffer(url, redirects = 0) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" || parsed.hostname !== "raw.githubusercontent.com") {
            reject(new Error("URL de extensão não confiável."));
            return;
        }

        const request = https.get(parsed, { headers: { "User-Agent": "SaturniumBrowser" } }, response => {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
                response.resume();
                if (redirects >= 3) {
                    reject(new Error("Limite de redirecionamentos excedido."));
                    return;
                }
                const next = new URL(response.headers.location, parsed).toString();
                resolve(requestBuffer(next, redirects + 1));
                return;
            }
            if (response.statusCode !== 200) {
                response.resume();
                reject(new Error(`GitHub respondeu com HTTP ${response.statusCode}.`));
                return;
            }

            const chunks = [];
            let size = 0;
            response.on("data", chunk => {
                size += chunk.length;
                if (size > MAX_FILE_SIZE) {
                    request.destroy(new Error("Arquivo de extensão excede o limite permitido."));
                    return;
                }
                chunks.push(chunk);
            });
            response.on("end", () => resolve(Buffer.concat(chunks)));
            response.on("error", reject);
        });

        request.setTimeout(REQUEST_TIMEOUT, () => {
            request.destroy(new Error("Tempo limite ao consultar o repositório de extensões."));
        });
        request.on("error", reject);
    });
}

class ExtensionRepository {
    constructor({ root, request = requestBuffer } = {}) {
        this.root = root;
        this.installedRoot = path.join(root, "installed");
        this.request = request;
        this.baseUrl = `https://raw.githubusercontent.com/${REPOSITORY_OWNER}/${REPOSITORY_NAME}/${REPOSITORY_BRANCH}`;
    }

    static validateCatalog(catalog) {
        if (!catalog || catalog.schemaVersion !== 1 || !Array.isArray(catalog.extensions)) {
            throw new Error("Catálogo de extensões inválido.");
        }

        const ids = new Set(); 
        for (const extension of catalog.extensions) {
            if (!extension || typeof extension.id !== "string" ||
                !/^[a-z0-9._-]+$/i.test(extension.id) ||
                extension.id === "." || extension.id === ".." ||
                typeof extension.directory !== "string" ||
                !/^[a-z0-9._-]+$/i.test(extension.directory) ||
                extension.directory === "." || extension.directory === ".." ||
                typeof extension.version !== "string" ||
                !extension.version.trim() ||
                !Array.isArray(extension.files) || ids.has(extension.id)) {
                throw new Error("Entrada inválida no catálogo de extensões.");
            }
            ids.add(extension.id);

            const files = new Set();
            for (const file of extension.files) {
                if (!file || typeof file.path !== "string" ||
                    file.path.startsWith("/") || file.path.includes("\\") ||
                    file.path.split("/").some(part => !part || part === "." || part === "..") ||
                    typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(file.sha256) ||
                    files.has(file.path)) {
                    throw new Error(`Arquivo inválido no catálogo da extensão ${extension.id}.`);
                }
                files.add(file.path);
            }
            if (!files.has("manifest.json")) {
                throw new Error(`A extensão ${extension.id} não inclui manifest.json.`);
            }
        }
        return catalog.extensions;
    }

    async sync() {
        fs.mkdirSync(this.installedRoot, { recursive: true });

        const catalogUrl = `${this.baseUrl}/catalog.json`;
        const catalog = JSON.parse((await this.request(catalogUrl)).toString("utf8"));
        const extensions = ExtensionRepository.validateCatalog(catalog);

        for (const extension of extensions) {
            try {
                await this.installIfChanged(extension);
            } catch (error) {
                console.error(`[Extensions] Falha ao atualizar ${extension.id}:`, error.message);
            }
        }
    }

    async installIfChanged(extension) {
        const destination = path.join(this.installedRoot, extension.id);
        const fingerprint = crypto.createHash("sha256")
            .update(JSON.stringify(extension.files))
            .digest("hex");
        const metadataPath = path.join(destination, ".repository.json");
        if (fs.existsSync(metadataPath)) {
            let installed;
            try {
                installed = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
            } catch (error) {
                console.warn(`[Extensions] Metadados locais inválidos para ${extension.id}:`, error.message);
            }
            if (installed && installed.version === extension.version && installed.fingerprint === fingerprint) return;
        }

        const staging = path.join(this.installedRoot, `.staging-${extension.id}-${crypto.randomBytes(6).toString("hex")}`);
        const backup = path.join(this.installedRoot, `.backup-${extension.id}-${crypto.randomBytes(6).toString("hex")}`);
        fs.mkdirSync(staging, { recursive: true });

        try {
            await Promise.all(extension.files.map(async file => {
                const contents = await this.request(
                    `${this.baseUrl}/extensions/official/${extension.directory}/${file.path.split("/").map(encodeURIComponent).join("/")}`
                );
                const digest = crypto.createHash("sha256").update(contents).digest("hex");
                if (digest.toLowerCase() !== file.sha256.toLowerCase()) {
                    throw new Error(`Integridade inválida para ${file.path}.`);
                }

                const target = path.join(staging, ...file.path.split("/"));
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, contents);
            }));

            const manifest = JSON.parse(fs.readFileSync(path.join(staging, "manifest.json"), "utf8"));
            if (manifest.id !== extension.id || manifest.version !== extension.version) {
                throw new Error("Manifest não corresponde à entrada do catálogo.");
            }
            fs.writeFileSync(
                path.join(staging, ".repository.json"),
                JSON.stringify({ version: extension.version, fingerprint }, null, 2),
                "utf8"
            );

            let backedUp = false;
            if (fs.existsSync(destination)) {
                fs.renameSync(destination, backup);
                backedUp = true;
            }
            try {
                fs.renameSync(staging, destination);
            } catch (error) {
                if (backedUp) fs.renameSync(backup, destination);
                throw error;
            }
            if (backedUp) fs.rmSync(backup, { recursive: true, force: true });
        } finally {
            if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
        }
    }
}

module.exports = ExtensionRepository;
