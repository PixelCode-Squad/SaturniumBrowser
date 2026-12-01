const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { fileURLToPath } = require("url");
const { dialog, net, clipboard, Menu } = require("electron");
const scripts = require("./pageScripts");

// Variáveis CSS que extensões podem alterar (todas começam com --sb-).
const COLOR_VARS = new Set([
    "chrome-bg", "toolbar-bg", "surface", "button", "button-hover",
    "content-bg", "tabs-bg", "tab-bg", "tab-hover", "tab-active",
    "accent", "text-muted"
]);

const COLOR_RE = /^(#[0-9a-f]{3,8}|rgba?\(\s*[\d.]+\s*(,\s*[\d.]+\s*){2,3}\))$/i;
const IMAGE_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

// Presets de estilo para páginas web. O CSS é fixo aqui no host: extensões só escolhem o nome.
const PAGE_PRESETS = {
    dark: "html{filter:invert(1) hue-rotate(180deg)!important;background:#fff!important}" +
          "img,picture,video,canvas,iframe,svg image,[style*=\"background-image\"]{filter:invert(1) hue-rotate(180deg)!important}",
    dim: "html{filter:brightness(.82) contrast(.95)!important}",
    sepia: "html{filter:sepia(.45) brightness(.95)!important}",
    grayscale: "html{filter:grayscale(1)!important}",
    contrast: "html{filter:contrast(1.25) saturate(1.1)!important}"
};
// CSS fixo do host para esconder espaços de anúncio vazios (extensões só ligam/desligam).
// Seletores conservadores, para não esconder conteúdo legítimo.
const AD_COSMETIC_CSS =
    "ins.adsbygoogle,.adsbygoogle,[id^=\"google_ads_\"],[id^=\"div-gpt-ad\"],[id*=\"google_ads_iframe\"]," +
    "[data-google-query-id],[data-ad-slot],iframe[src*=\"doubleclick.net\"],iframe[src*=\"googlesyndication.com\"]," +
    "iframe[src*=\"amazon-adsystem.com\"],iframe[src*=\"adnxs.com\"],iframe[src*=\"taboola.com\"]," +
    "iframe[src*=\"outbrain.com\"]{display:none!important}";
const MAX_BLOCK_DOMAINS = 50000;
const MAX_TRACKED_DOMAINS = 2000;
const HOST_RE = /^[a-z0-9.-]{1,253}$/i;
const MAX_FETCH_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;

function cleanHost(h) {
    if (typeof h !== "string") return null;
    const v = h.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    return HOST_RE.test(v) ? v : null;
}

function webHost(webContents) {
    try {
        const u = new URL(webContents.getURL());
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        return u.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    } catch { return null; }
}

function secureWebHost(webContents) {
    try {
        const url = new URL(webContents.getURL());
        if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) return null;
        return url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    } catch { return null; }
}

function hostMatches(list, host) {
    return list.some(h => host === h || host.endsWith("." + h));
}

// Procura o domínio e cada domínio-pai (a.b.c.com, b.c.com, c.com) no conjunto.
function matchedDomain(set, host) {
    let h = host;
    for (;;) {
        if (set.has(h)) return h;
        const i = h.indexOf(".");
        if (i < 0) return null;
        h = h.slice(i + 1);
    }
}

function isColor(v) {
    return typeof v === "string" && v.length <= 40 && COLOR_RE.test(v.trim());
}

/**
 * ExtensionHost: aplica o que as extensões contribuem (tema, wallpaper)
 * na interface do navegador e nas páginas internas. Extensões nunca
 * injetam CSS cru — só valores validados passam por aqui.
 */
// Precisa bater com a altura de .bookmark-decoration em style.css
const LIGHTS_STRIP_HEIGHT = 30;

class ExtensionHost {
    constructor({ getWindow, getInternalContents, getWebContents, getActiveWebContents, openExtensionPage, setChromeExtraHeight }) {
        this.setChromeExtraHeight = setChromeExtraHeight || (() => {});
        this.openExtensionPage = openExtensionPage || (() => {});
        this.wired = new WeakSet();      // abas com listeners (Alt+P, menu de contexto)
        this.pipInstalled = new WeakSet();
        this.getWindow = getWindow;
        this.getInternalContents = getInternalContents;
        this.getWebContents = getWebContents || (() => []);
        this.getActiveWebContents = getActiveWebContents || (() => null);
        this.pageKeys = new WeakMap();   // webContents -> key do insertCSS de página web
        this.zoomed = new WeakSet();     // abas cujo zoom foi alterado por extensões
        this.contributions = new Map(); // id -> { vars, wallpaper }
        this.cssKeys = new WeakMap();   // webContents -> key do insertCSS
        this.autofillProviders = new Map();
        this.autofillRequests = new WeakMap();
    }

    // ---------- API chamada pelo ExtensionAPI ----------

    setTheme(id, vars) {
        const clean = {};
        for (const [k, v] of Object.entries(vars || {})) {
            if (COLOR_VARS.has(k) && isColor(v)) clean[k] = v.trim();
        }
        const entry = this.entry(id);
        entry.vars = clean;
        this.refreshAll();
    }

    setWallpaper(id, wallpaper) {
        this.entry(id).wallpaper = this.buildWallpaper(wallpaper);
        this.refreshAll();
    }

    setSnow(id, config) {
        if (!config || typeof config !== "object" || Array.isArray(config) ||
            Object.keys(config).length !== 1 || typeof config.enabled !== "boolean") {
            throw new Error("Configuração de neve inválida.");
        }
        this.entry(id).snow = { enabled: config.enabled };
        this.refreshSeasonalEffects();
    }

    clearSnow(id) {
        this.entry(id).snow = { enabled: false };
        this.refreshSeasonalEffects();
    }

    setBookmarkDecoration(id, config) {
        if (!config || typeof config !== "object" || Array.isArray(config) ||
            Object.keys(config).length !== 2 || typeof config.enabled !== "boolean" ||
            !["static", "colorful"].includes(config.mode)) {
            throw new Error("Configuração das luzes inválida.");
        }
        this.entry(id).bookmarkDecoration = {
            enabled: config.enabled,
            mode: config.mode
        };
        this.refreshSeasonalEffects();
    }

    clearBookmarkDecoration(id) {
        this.entry(id).bookmarkDecoration = null;
        this.refreshSeasonalEffects();
    }

    setPageStyle(id, config) {
        const entry = this.entry(id);
        if (!config || typeof config !== "object" || !PAGE_PRESETS[config.preset]) {
            entry.pageStyle = null;
        } else {
            const exclude = Array.isArray(config.excludeHosts)
                ? config.excludeHosts.map(cleanHost).filter(Boolean).slice(0, 200) : [];
            entry.pageStyle = { preset: config.preset, exclude };
        }
        this.refreshWeb();
    }

    setZoom(id, hosts) {
        const entry = this.entry(id);
        const clean = {};
        if (hosts && typeof hosts === "object") {
            for (const [h, f] of Object.entries(hosts).slice(0, 500)) {
                const host = cleanHost(h);
                const factor = Number(f);
                if (host && Number.isFinite(factor) && factor >= 0.5 && factor <= 3) {
                    clean[host] = Math.round(factor * 100) / 100;
                }
            }
        }
        entry.zoom = Object.keys(clean).length ? clean : null;
        this.refreshWeb();
    }

    // Permissão network.block: a extensão entrega listas de domínios; quem decide e
    // cancela requisições é o host (shouldBlock), nunca código da extensão.
    setBlocker(id, config) {
        const entry = this.entry(id);
        if (!config || typeof config !== "object") {
            entry.blocker = null;
            this.refreshWeb();
            return;
        }
        const domains = new Set();
        if (Array.isArray(config.domains)) {
            for (const d of config.domains.slice(0, MAX_BLOCK_DOMAINS)) {
                const h = cleanHost(d);
                if (h && h.includes(".")) domains.add(h);
            }
        }
        const allow = Array.isArray(config.allowHosts)
            ? config.allowHosts.map(cleanHost).filter(Boolean).slice(0, 500) : [];
        const prev = entry.blocker;
        entry.blocker = {
            domains,
            allow,
            cosmetic: config.cosmetic !== false,
            blocked: prev ? prev.blocked : 0,
            byDomain: prev ? prev.byDomain : new Map()
        };
        this.refreshWeb();
    }

    blockerStats(id) {
        const b = this.contributions.has(id) ? this.contributions.get(id).blocker : null;
        if (!b) return { blocked: 0, top: [] };
        const top = [...b.byDomain.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10)
            .map(([domain, count]) => ({ domain, count }));
        return { blocked: b.blocked, top };
    }

    // Chamado pelo handler onBeforeRequest do main.js. Só bloqueia requisições de terceiros
    // (domínio diferente do site aberto), nunca a navegação principal, e respeita a lista
    // de sites liberados pelo usuário.
    shouldBlock(details) {
        try {
            if (!details || details.resourceType === "mainFrame") return false;

            const blockers = [];
            for (const c of this.contributions.values()) {
                if (c.blocker && c.blocker.domains.size) blockers.push(c.blocker);
            }
            if (!blockers.length) return false;

            const reqUrl = new URL(details.url);
            if (!/^(https?|wss?):$/.test(reqUrl.protocol)) return false;
            const reqHost = reqUrl.hostname.toLowerCase().replace(/\.$/, "");

            const wc = details.webContents;
            if (!wc || wc.isDestroyed()) return false;
            const pageHost = webHost(wc);
            if (!pageHost) return false; // páginas internas (saturnium://) nunca são filtradas

            // Mesmo site (ou subdomínio dele): é conteúdo próprio, não anúncio de terceiro.
            if (reqHost === pageHost || reqHost.endsWith("." + pageHost) || pageHost.endsWith("." + reqHost)) {
                return false;
            }

            for (const b of blockers) {
                if (hostMatches(b.allow, pageHost)) continue;
                const hit = matchedDomain(b.domains, reqHost);
                if (!hit) continue;
                b.blocked++;
                if (b.byDomain.has(hit) || b.byDomain.size < MAX_TRACKED_DOMAINS) {
                    b.byDomain.set(hit, (b.byDomain.get(hit) || 0) + 1);
                }
                return true;
            }
        } catch { /* na dúvida, não bloqueia */ }
        return false;
    }

    setPip(id, config) {
        const entry = this.entry(id);
        if (!config || typeof config !== "object") {
            entry.pip = null;
        } else {
            const hosts = Array.isArray(config.hosts) ? config.hosts.map(cleanHost).filter(Boolean).slice(0, 50) : [];
            entry.pip = hosts.length
                ? { hosts, position: scripts.PIP_POSITIONS.has(config.position) ? config.position : "top-right" }
                : null;
        }
        this.refreshWeb();
    }

    registerAutofillProvider(id, provider) {
        if (typeof provider !== "function") throw new Error("Provedor de preenchimento inválido.");
        this.autofillProviders.set(id, provider);
        this.refreshWeb();
        return true;
    }

    refreshAutofill(id) {
        if (!this.autofillProviders.has(id)) throw new Error("Provedor de preenchimento não registrado.");
        this.refreshWeb();
        return true;
    }

    autofillSummaries(id, host) {
        const provider = this.autofillProviders.get(id);
        if (!provider || !host) return [];
        const entries = provider(host);
        if (!Array.isArray(entries)) throw new Error("O provedor retornou uma lista inválida.");
        return entries.slice(0, 50).filter(entry => {
            const site = cleanHost(entry && entry.site);
            return entry && typeof entry.id === "string" && entry.id.length <= 64 &&
                site && hostMatches([site], host) &&
                typeof entry.title === "string" && typeof entry.username === "string";
        }).map(entry => ({
            id: entry.id,
            site: cleanHost(entry.site),
            title: entry.title.slice(0, 120),
            username: entry.username.slice(0, 300)
        }));
    }

    resolveAutofillCredential(id, host, credentialId) {
        const provider = this.autofillProviders.get(id);
        if (!provider) return null;
        const entry = provider(host, credentialId);
        const site = cleanHost(entry && entry.site);
        if (!entry || entry.id !== credentialId || !site || !hostMatches([site], host) ||
            typeof entry.username !== "string" || entry.username.length > 500 ||
            typeof entry.password !== "string" || entry.password.length > 1000) {
            return null;
        }
        return { host: site, username: entry.username, password: entry.password };
    }

    // O host confere que a aba ativa pertence ao domínio do cadastro antes de entregar a senha.
    async fillLogin(id, data) {
        const webContents = this.getActiveWebContents();
        return this.fillLoginInWebContents(webContents, data);
    }

    async fillLoginInWebContents(webContents, data) {
        const { host, username, password } = data || {};
        const wc = webContents;
        if (!wc || wc.isDestroyed()) throw new Error("Abra o site do login em uma aba.");
        const target = cleanHost(host);
        let url;
        try { url = new URL(wc.getURL()); } catch { url = null; }
        if (!target || !url) throw new Error("Abra o site do login em uma aba.");
        const current = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
        const secure = url.protocol === "https:" || (url.protocol === "http:" && current === "localhost");
        if (!secure) throw new Error("O preenchimento só funciona em páginas https.");
        if (current !== target && !current.endsWith("." + target)) {
            throw new Error(`A aba ativa (${current}) não é do site salvo (${target}).`);
        }
        if (typeof username !== "string" || typeof password !== "string" || username.length > 500 || password.length > 1000) {
            throw new Error("Dados de login inválidos.");
        }
        return wc.executeJavaScript(scripts.fillLoginScript(username, password), true);
    }

    copyText(text, options) {
        if (typeof text !== "string" || !text || text.length > 2000) throw new Error("Texto inválido.");
        clipboard.writeText(text);
        const ms = options && Number(options.clearAfterMs);
        if (Number.isFinite(ms) && ms >= 1000 && ms <= 120000) {
            setTimeout(() => {
                try { if (clipboard.readText() === text) clipboard.clear(); } catch { /* ignore */ }
            }, ms).unref?.();
        }
        return true;
    }

    // Só https e só domínios declarados no manifest da extensão; limite de tempo e de tamanho.
    async fetchJSON(rawUrl, allowedHosts) {
        let url;
        try { url = new URL(String(rawUrl)); } catch { throw new Error("URL inválida."); }
        if (url.protocol !== "https:" || !allowedHosts.includes(url.hostname.toLowerCase())) {
            throw new Error("Endereço não permitido para esta extensão.");
        }
        const res = await net.fetch(url.toString(), {
            headers: { Accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_FETCH_BYTES) throw new Error("Resposta grande demais.");
        let data = null;
        try { data = JSON.parse(buf.toString("utf8")); } catch { /* corpo não-JSON */ }
        return { ok: res.ok, status: res.status, data };
    }

    addContextItem(id, item) {
        const entry = this.entry(id);
        if (!item || typeof item.label !== "string" || typeof item.handler !== "function") {
            throw new Error("Item de menu inválido.");
        }
        if (entry.contextItems.length >= 5) throw new Error("Limite de itens de menu atingido.");
        const maxWords = Math.min(20, Math.max(1, Math.floor(Number(item.maxWords) || 3)));
        entry.contextItems.push({ label: item.label.slice(0, 40), maxWords, handler: item.handler });
    }

    openPage(id, query) {
        const q = typeof query === "string" ? query.trim().slice(0, 200) : "";
        this.openExtensionPage(id, q);
    }

    activeHost() {
        const wc = this.getActiveWebContents();
        return wc && !wc.isDestroyed() ? webHost(wc) : null;
    }

    clear(id) {
        const removedContribution = this.contributions.delete(id);
        const removedProvider = this.autofillProviders.delete(id);
        if (removedContribution) this.refreshAll();
        if (removedContribution || removedProvider) this.refreshWeb();
    }

    async pickImage() {
        const win = this.getWindow();
        const result = await dialog.showOpenDialog(win, {
            title: "Escolher imagem de fundo",
            properties: ["openFile"],
            filters: [{ name: "Imagens", extensions: ["png", "jpg", "jpeg", "webp", "gif"] }]
        });
        if (result.canceled || !result.filePaths[0]) return null;

        const file = result.filePaths[0];
        const ext = path.extname(file).slice(1).toLowerCase();
        const mime = { png: "png", jpg: "jpeg", jpeg: "jpeg", webp: "webp", gif: "gif" }[ext];
        if (!mime) throw new Error("Formato de imagem não suportado.");
        const size = fs.statSync(file).size;
        if (size > MAX_IMAGE_BYTES) throw new Error("Imagem muito grande (máximo 4 MB).");
        return `data:image/${mime};base64,${fs.readFileSync(file).toString("base64")}`;
    }

    async pickFolder() {
        const win = this.getWindow();
        const result = await dialog.showOpenDialog(win, {
            title: "Abrir pasta no Saturnium Code",
            properties: ["openDirectory"]
        });
        if (result.canceled || !result.filePaths[0]) return null;
        return result.filePaths[0];
    }

    async readDirectory(directory) {
        if (typeof directory !== "string" || !directory) throw new Error("Pasta inválida.");
        const entries = await fs.promises.readdir(directory, { withFileTypes: true });
        return entries
            .filter(entry => ![".git", "node_modules", "dist", "out", ".vscode"].includes(entry.name))
            .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
            .map(entry => ({
                name: entry.name,
                path: path.join(directory, entry.name),
                type: entry.isDirectory() ? "directory" : "file"
            }));
    }

    async readFile(file) {
        if (typeof file !== "string" || !file) throw new Error("Arquivo inválido.");
        const stat = await fs.promises.stat(file);
        if (!stat.isFile()) throw new Error("O caminho não é um arquivo.");
        if (stat.size > 5 * 1024 * 1024) throw new Error("Arquivo maior que 5 MB não pode ser aberto.");
        return fs.promises.readFile(file, "utf8");
    }

    async writeFile(file, content) {
        if (typeof file !== "string" || !file) throw new Error("Arquivo inválido.");
        if (typeof content !== "string" || content.length > 5 * 1024 * 1024) {
            throw new Error("Conteúdo inválido ou maior que 5 MB.");
        }
        await fs.promises.writeFile(file, content, "utf8");
        return true;
    }

    async createDirectory(directory) {
        if (typeof directory !== "string" || !directory) throw new Error("Pasta inválida.");
        await fs.promises.mkdir(directory, { recursive: false });
        return true;
    }

    async createFile(file) {
        if (typeof file !== "string" || !file) throw new Error("Arquivo inválido.");
        await fs.promises.writeFile(file, "", { encoding: "utf8", flag: "wx" });
        return true;
    }

    async renamePath(source, destination) {
        if (typeof source !== "string" || typeof destination !== "string") throw new Error("Caminho inválido.");
        await fs.promises.rename(source, destination);
        return true;
    }

    async movePath(source, destination) {
        if (typeof source !== "string" || typeof destination !== "string") throw new Error("Caminho inválido.");
        await fs.promises.rename(source, destination);
        return true;
    }

    async removePath(target) {
        if (typeof target !== "string" || !target) throw new Error("Caminho inválido.");
        await fs.promises.rm(target, { recursive: true, force: false });
        return true;
    }

    // ---------- internos ----------

    entry(id) {
        if (!this.contributions.has(id)) {
            this.contributions.set(id, {
                vars: {}, wallpaper: null, snow: null, bookmarkDecoration: null,
                pageStyle: null, zoom: null, pip: null, blocker: null, contextItems: []
            });
        }
        return this.contributions.get(id);
    }

    buildWallpaper(w) {
        if (!w || typeof w !== "object") return null;
        if (w.type === "gradient") {
            const colors = Array.isArray(w.colors) ? w.colors.filter(isColor).slice(0, 5) : [];
            if (colors.length < 2) return null;
            const angle = Number.isFinite(w.angle) ? Math.round(w.angle) % 360 : 135;
            return `linear-gradient(${angle}deg, ${colors.join(", ")})`;
        }
        if (w.type === "image" && typeof w.dataUrl === "string" && IMAGE_RE.test(w.dataUrl)) {
            return `url("${w.dataUrl}") center / cover no-repeat`;
        }
        return null;
    }

    merged() {
        const vars = {};
        let wallpaper = null;
        for (const c of this.contributions.values()) {
            Object.assign(vars, c.vars);
            if (c.wallpaper) wallpaper = c.wallpaper;
        }
        return { vars, wallpaper };
    }

    buildCSS({ includeWallpaper }) {
        const { vars, wallpaper } = this.merged();
        const lines = Object.entries(vars).map(([k, v]) => `--sb-${k}: ${v};`);
        if (includeWallpaper && wallpaper) lines.push(`--sb-wallpaper: ${wallpaper};`);
        return lines.length ? `:root { ${lines.join(" ")} }` : "";
    }

    async inject(webContents, css) {
        if (!webContents || webContents.isDestroyed()) return;
        const oldKey = this.cssKeys.get(webContents);
        if (oldKey) {
            try { await webContents.removeInsertedCSS(oldKey); } catch { /* documento já trocou */ }
            this.cssKeys.delete(webContents);
        }
        if (!css) return;
        try {
            this.cssKeys.set(webContents, await webContents.insertCSS(css));
        } catch { /* página ainda carregando */ }
    }

    // ---------- páginas web (abas normais) ----------

    // Estilo combinado de todas as extensões ativas para um domínio.
    pageCSSFor(host) {
        if (!host) return "";
        const parts = [];
        for (const c of this.contributions.values()) {
            const s = c.pageStyle;
            if (s && !hostMatches(s.exclude, host)) parts.push(PAGE_PRESETS[s.preset]);
            const b = c.blocker;
            if (b && b.cosmetic && b.domains.size && !hostMatches(b.allow, host)) parts.push(AD_COSMETIC_CSS);
        }
        return parts.join("\n");
    }

    zoomFor(host) {
        if (!host) return null;
        let factor = null;
        for (const c of this.contributions.values()) {
            if (!c.zoom) continue;
            for (const [h, f] of Object.entries(c.zoom)) {
                if (host === h || host.endsWith("." + h)) factor = f;
            }
        }
        return factor;
    }

    async applyToWeb(webContents) {
        if (!webContents || webContents.isDestroyed()) return;
        const host = webHost(webContents);

        const oldKey = this.pageKeys.get(webContents);
        if (oldKey) {
            try { await webContents.removeInsertedCSS(oldKey); } catch { /* documento já trocou */ }
            this.pageKeys.delete(webContents);
        }
        const css = this.pageCSSFor(host);
        if (css) {
            try { this.pageKeys.set(webContents, await webContents.insertCSS(css, { cssOrigin: "user" })); }
            catch { /* página ainda carregando */ }
        }

        this.wire(webContents);

        const pip = this.pipFor(host);
        try {
            if (pip) {
                await webContents.executeJavaScript(scripts.pipInstallScript(pip.position));
                this.pipInstalled.add(webContents);
            } else if (this.pipInstalled.has(webContents)) {
                await webContents.executeJavaScript(scripts.PIP_REMOVE_SCRIPT);
                this.pipInstalled.delete(webContents);
            }
        } catch { /* página trocou durante a injeção */ }

        await this.applyAutofill(webContents);

        const factor = this.zoomFor(host);
        if (factor) {
            webContents.setZoomFactor(factor);
            this.zoomed.add(webContents);
        } else if (this.zoomed.has(webContents)) {
            webContents.setZoomFactor(1);
            this.zoomed.delete(webContents);
        }
    }

    async applyAutofill(webContents) {
        const host = secureWebHost(webContents);

        let request = null;
        if (host) {
            for (const id of this.autofillProviders.keys()) {
                try {
                    if (this.autofillSummaries(id, host).length) {
                        request = { id, host, token: crypto.randomBytes(16).toString("hex") };
                        break;
                    }
                } catch (error) {
                    console.error(`[Extensions] Provedor de preenchimento "${id}" falhou:`, error);
                }
            }
        }

        if (request) this.autofillRequests.set(webContents, request);
        else this.autofillRequests.delete(webContents);

        try {
            await webContents.executeJavaScript(
                scripts.autofillTriggerScript(request ? request.token : "", !!request),
                true
            );
        } catch (error) {
            console.error("[Extensions] Não foi possível atualizar o atalho de preenchimento:", error.message);
        }
    }

    pipFor(host) {
        if (!host) return null;
        let found = null;
        for (const c of this.contributions.values()) {
            if (c.pip && hostMatches(c.pip.hosts, host)) found = c.pip;
        }
        return found;
    }

    // Listeners de Alt+P (miniplayer) e do menu de contexto com texto selecionado.
    wire(webContents) {
        if (this.wired.has(webContents)) return;
        this.wired.add(webContents);

        webContents.on("console-message", (event, ...args) => {
            const request = this.autofillRequests.get(webContents);
            if (!request) return;
            const details = args[0];
            const text = typeof args[1] === "string"
                ? args[1]
                : details && typeof details.message === "string" ? details.message : "";
            if (text === "__saturnium_password_fill_request__:" + request.token) {
                this.showAutofillMenu(webContents, request);
            }
        });

        webContents.on("before-input-event", (event, input) => {
            if (input.type !== "keyDown" || !input.alt || input.control || input.meta || input.shift) return;
            if (String(input.key).toLowerCase() !== "p") return;
            if (!this.pipFor(webHost(webContents))) return;
            event.preventDefault();
            webContents.executeJavaScript(scripts.PIP_TOGGLE_SCRIPT, true).catch(() => {});
        });

        webContents.on("context-menu", (event, params) => this.showContextMenu(webContents, params));
    }

    showAutofillMenu(webContents, request) {
        if (!webContents || webContents.isDestroyed() || secureWebHost(webContents) !== request.host) return;
        let summaries;
        try {
            summaries = this.autofillSummaries(request.id, request.host);
        } catch (error) {
            console.error("[Extensions] Não foi possível ler os logins salvos:", error);
            return;
        }
        if (!summaries.length) return;

        const items = summaries.map(entry => ({
            label: `${entry.title}${entry.username ? ` — ${entry.username}` : ""}`.slice(0, 180),
            click: async () => {
                try {
                    if (webContents.isDestroyed() || secureWebHost(webContents) !== request.host) return;
                    const credential = this.resolveAutofillCredential(request.id, request.host, entry.id);
                    if (!credential) throw new Error("O cofre foi bloqueado ou o login não está mais disponível.");
                    const result = await this.fillLoginInWebContents(webContents, credential);
                    if (!result.password && !result.user) {
                        const win = this.getWindow();
                        await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
                            type: "info",
                            message: "Não encontrei um campo de senha preenchível nesta página."
                        });
                    }
                } catch (error) {
                    console.error("[Extensions] Falha ao preencher o login:", error);
                    const win = this.getWindow();
                    await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
                        type: "error",
                        message: "Não foi possível preencher este login.",
                        detail: error.message
                    });
                }
            }
        }));
        const win = this.getWindow();
        Menu.buildFromTemplate(items).popup({ window: win && !win.isDestroyed() ? win : undefined });
    }

    showContextMenu(webContents, params) {
        const text = String(params.selectionText || "").trim();
        if (!text || text.length > 200) return;
        const words = text.split(/\s+/).length;
        const short = text.length > 24 ? text.slice(0, 24) + "…" : text;
        const items = [];
        for (const c of this.contributions.values()) {
            for (const item of c.contextItems) {
                if (words > item.maxWords) continue;
                items.push({
                    label: `${item.label} “${short}”`,
                    click: () => { try { item.handler(text); } catch (error) { console.error("[Extensions] Menu:", error.message); } }
                });
            }
        }
        if (!items.length) return; // sem itens de extensão, o comportamento do navegador não muda
        const win = this.getWindow();
        Menu.buildFromTemplate([
            { label: "Copiar", click: () => webContents.copy() },
            { type: "separator" },
            ...items
        ]).popup({ window: win && !win.isDestroyed() ? win : undefined });
    }

    refreshWeb() {
        for (const wc of this.getWebContents()) this.applyToWeb(wc);
    }

    // Chamado quando uma página interna termina de carregar.
    applyTo(webContents) {
        this.cssKeys.delete(webContents); // navegação descarta o CSS antigo
        this.applySnowTo(webContents);
        return this.inject(webContents, this.buildCSS({ includeWallpaper: true }));
    }

    refreshAll() {
        const win = this.getWindow();
        if (win && !win.isDestroyed()) {
            this.inject(win.webContents, this.buildCSS({ includeWallpaper: false }));
        }
        for (const wc of this.getInternalContents()) {
            this.inject(wc, this.buildCSS({ includeWallpaper: true }));
            this.applySnowTo(wc);
        }
        this.refreshBookmarkDecoration();
    }

    mergedSeasonalOptions() {
        let snowEnabled = false;
        let lights = { enabled: false, mode: "static" };
        for (const contribution of this.contributions.values()) {
            if (contribution.snow) snowEnabled = contribution.snow.enabled;
            if (contribution.bookmarkDecoration) lights = contribution.bookmarkDecoration;
        }
        return { snowEnabled, lights };
    }

    refreshSeasonalEffects() {
        for (const wc of this.getInternalContents()) this.applySnowTo(wc);
        this.refreshBookmarkDecoration();
    }

    applySnowTo(webContents) {
        if (!webContents || webContents.isDestroyed()) return;
        let url;
        try { url = new URL(webContents.getURL()); } catch { return; }
        const isNewTabProtocol = url.protocol === "saturnium:" && url.hostname === "newtab";
        const newTabFile = path.resolve(__dirname, "..", "..", "newtab.html");
        let isNewTabFile = false;
        if (url.protocol === "file:") {
            try { isNewTabFile = path.resolve(fileURLToPath(url)) === newTabFile; } catch { return; }
        }
        if (!isNewTabProtocol && !isNewTabFile) return;
        const { snowEnabled } = this.mergedSeasonalOptions();
        const script = `window.saturniumSeasonalEffects?.setSnow(${JSON.stringify(snowEnabled)});`;
        webContents.executeJavaScript(script).catch(error => {
            console.error("[Extensions] Não foi possível atualizar a neve:", error.message);
        });
    }

    refreshBookmarkDecoration() {
        const win = this.getWindow();
        if (!win || win.isDestroyed()) return;
        const lights = this.mergedSeasonalOptions().lights;
        // A faixa das luzes fica no cromo da janela, acima da página web (que é uma
        // view nativa posicionada por TabManager.updateBounds). Sem reservar essa
        // altura, a página cobria a faixa e os pisca-piscas nunca apareciam.
        this.setChromeExtraHeight(lights && lights.enabled === true ? LIGHTS_STRIP_HEIGHT : 0);
        win.webContents.send("extensions-bookmark-decoration", lights);
    }
}

module.exports = ExtensionHost;
