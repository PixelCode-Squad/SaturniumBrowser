const path = require("path");

const MAX_TABS = 20;
const IGNORED_NAMES = new Set([".git", "node_modules", "dist", "out", ".vscode", ".idea"]);

module.exports = {
    activate(api) {
        const filesystem = api.filesystem;
        const store = api.storageAPI;
        let saved = store.get();
        let workspace = typeof saved.workspace === "string" ? saved.workspace : null;
        const openTabs = Array.isArray(saved.openTabs)
            ? saved.openTabs.filter(item => item && typeof item.path === "string").slice(-MAX_TABS)
            : [];

        const normalize = file => path.resolve(file);

        const inWorkspace = file => {
            if (!workspace) throw new Error("Abra uma pasta primeiro.");
            const root = path.resolve(workspace);
            const target = normalize(file);
            if (target !== root && !target.startsWith(root + path.sep)) {
                throw new Error("A operação precisa ficar dentro da pasta aberta.");
            }
        };

        const saveState = () => {
            store.set({
                workspace,
                openTabs
            });
        };

        const rememberTab = file => {
            const normalized = normalize(file);
            const index = openTabs.findIndex(item => item.path === normalized);
            if (index >= 0) openTabs.splice(index, 1);
            openTabs.push({ path: normalized });
            while (openTabs.length > MAX_TABS) openTabs.shift();
            saveState();
        };

        const forgetTab = file => {
            const normalized = normalize(file);
            const next = openTabs.filter(item => item.path !== normalized);
            openTabs.splice(0, openTabs.length, ...next);
            saveState();
        };

        const tree = async (directory, depth = 0) => {
            inWorkspace(directory);
            if (depth > 8) return [];
            const entries = await filesystem.readDirectory(directory);
            const result = [];
            for (const entry of entries) {
                if (IGNORED_NAMES.has(entry.name)) continue;
                const item = { name: entry.name, path: entry.path, type: entry.type };
                if (entry.type === "directory") {
                    try {
                        item.children = await tree(entry.path, depth + 1);
                    } catch {
                        item.children = [];
                    }
                }
                result.push(item);
            }
            return result;
        };

        return {
            methods: {
                openWorkspace: async () => {
                    const folder = await filesystem.pickFolder();
                    if (!folder) return null;
                    workspace = normalize(folder);
                    openTabs.splice(0, openTabs.length);
                    saveState();
                    return { workspace, tree: await tree(workspace) };
                },

                restore: async () => {
                    if (!workspace) return null;
                    try {
                        return { workspace, tree: await tree(workspace), openTabs };
                    } catch {
                        workspace = null;
                        saveState();
                        return null;
                    }
                },

                closeWorkspace: () => {
                    workspace = null;
                    openTabs.splice(0, openTabs.length);
                    saveState();
                    return true;
                },

                getTree: async () => {
                    if (!workspace) return [];
                    return tree(workspace);
                },

                readFile: async file => {
                    inWorkspace(file);
                    rememberTab(file);
                    return filesystem.readFile(normalize(file));
                },

                saveFile: async ({ file, content } = {}) => {
                    inWorkspace(file);
                    await filesystem.writeFile(normalize(file), content);
                    rememberTab(file);
                    return true;
                },

                closeTab: file => {
                    forgetTab(file);
                    return true;
                },

                createFile: async ({ directory, name } = {}) => {
                    inWorkspace(directory);
                    if (typeof name !== "string" || !name.trim()) throw new Error("Informe o nome do arquivo.");
                    if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
                        throw new Error("Nome de arquivo inválido.");
                    }
                    const file = path.join(normalize(directory), name.trim());
                    inWorkspace(file);
                    await filesystem.createFile(file);
                    rememberTab(file);
                    return { path: file, tree: await tree(workspace) };
                },

                createDirectory: async ({ directory, name } = {}) => {
                    inWorkspace(directory);
                    if (typeof name !== "string" || !name.trim()) throw new Error("Informe o nome da pasta.");
                    if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
                        throw new Error("Nome de pasta inválido.");
                    }
                    const folder = path.join(normalize(directory), name.trim());
                    inWorkspace(folder);
                    await filesystem.createDirectory(folder);
                    return { path: folder, tree: await tree(workspace) };
                },

                rename: async ({ source, name } = {}) => {
                    inWorkspace(source);
                    if (typeof name !== "string" || !name.trim()) throw new Error("Informe o novo nome.");
                    if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
                        throw new Error("Nome inválido.");
                    }
                    const destination = path.join(path.dirname(normalize(source)), name.trim());
                    inWorkspace(destination);
                    await filesystem.rename(normalize(source), destination);
                    const oldIndex = openTabs.findIndex(item => item.path === normalize(source));
                    if (oldIndex >= 0) openTabs[oldIndex] = { path: destination };
                    saveState();
                    return { path: destination, tree: await tree(workspace) };
                },

                move: async ({ source, destination } = {}) => {
                    inWorkspace(source);
                    inWorkspace(destination);
                    if (normalize(source) === normalize(destination)) throw new Error("O destino é o próprio arquivo.");
                    await filesystem.move(normalize(source), normalize(destination));
                    const oldIndex = openTabs.findIndex(item => item.path === normalize(source));
                    if (oldIndex >= 0) openTabs[oldIndex] = { path: normalize(destination) };
                    saveState();
                    return { path: normalize(destination), tree: await tree(workspace) };
                },

                remove: async target => {
                    inWorkspace(target);
                    await filesystem.remove(normalize(target));
                    forgetTab(target);
                    return tree(workspace);
                }
            }
        };
    }
};
