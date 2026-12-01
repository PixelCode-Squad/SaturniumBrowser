// Scripts de página com conteúdo FIXO. Extensões nunca enviam código:
// só valores (usuário/senha, posição do botão) que são serializados com JSON.stringify.

// Preenche login. Roda no mundo principal da página, disparado pelo host
// depois de conferir que o domínio da aba bate com o do cadastro.
function fillLoginScript(username, password) {
    const body = function (u, p) {
        function visible(el) {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
        }
        function setValue(el, v) {
            const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
            desc.set.call(el, v);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const inputs = Array.from(document.querySelectorAll("input")).filter(visible);
        const pass = inputs.find(i => i.type === "password");
        const isUserField = i => /^(text|email|tel|)$/i.test(i.type) && !i.readOnly && !i.disabled;
        let user = null;
        if (pass) {
            const before = inputs.filter(i => isUserField(i) &&
                (i.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING));
            user = before.length ? before[before.length - 1] : null;
        } else {
            user = inputs.find(i => isUserField(i) &&
                /user|login|email|mail|account|conta/i.test((i.name || "") + (i.id || "") + (i.autocomplete || ""))) ||
                inputs.find(isUserField) || null;
        }
        if (user && u) setValue(user, u);
        if (pass && p) setValue(pass, p);
        return { user: !!user, password: !!pass };
    };
    return `(${body.toString()})(${JSON.stringify(String(username || ""))}, ${JSON.stringify(String(password || ""))})`;
}

function autofillTriggerScript(nonce, enabled) {
    const body = function (token, active) {
        const key = "__saturniumPasswordAutofill";
        const previous = window[key];
        if (previous && typeof previous.destroy === "function") previous.destroy();
        if (!active || !token) {
            delete window[key];
            return;
        }

        const marker = "__saturnium_password_fill_request__:";
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "🔑";
        button.title = "Preencher com Saturnium Passwords";
        button.setAttribute("aria-label", button.title);
        button.style.cssText = "position:fixed;z-index:2147483647;width:34px;height:34px;padding:0;border:1px solid #5965a0;border-radius:8px;background:#171d36;color:#fff;font-size:17px;cursor:pointer;box-shadow:0 3px 12px #0008;display:none";
        document.documentElement.appendChild(button);

        let target = null;
        const visible = el => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };
        const eligible = el => {
            if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly || !visible(el)) return false;
            const type = (el.type || "text").toLowerCase();
            if (type === "password") return el.autocomplete !== "new-password";
            if (!["text", "email", "tel"].includes(type)) return false;
            return /user|login|email|identifier|account|conta/i.test(
                [el.name, el.id, el.autocomplete, el.placeholder].join(" ")
            );
        };
        const position = () => {
            if (!target || !target.isConnected || !visible(target)) {
                button.style.display = "none";
                return;
            }
            const rect = target.getBoundingClientRect();
            button.style.left = `${Math.max(4, Math.min(window.innerWidth - 38, rect.right - 36))}px`;
            button.style.top = `${Math.max(4, Math.min(window.innerHeight - 38, rect.top + (rect.height - 34) / 2))}px`;
            button.style.display = "block";
        };
        const onFocus = event => {
            target = eligible(event.target) ? event.target : null;
            position();
        };
        const onBlur = () => {
            setTimeout(() => {
                if (document.activeElement !== target && document.activeElement !== button) {
                    target = null;
                    button.style.display = "none";
                }
            }, 0);
        };
        const onClick = event => {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (event.isTrusted && target && target.isConnected) console.info(marker + token);
        };

        document.addEventListener("focusin", onFocus, true);
        document.addEventListener("focusout", onBlur, true);
        window.addEventListener("resize", position);
        window.addEventListener("scroll", position, true);
        button.addEventListener("mousedown", event => event.preventDefault());
        button.addEventListener("click", onClick);
        onFocus({ target: document.activeElement });

        window[key] = {
            destroy() {
                document.removeEventListener("focusin", onFocus, true);
                document.removeEventListener("focusout", onBlur, true);
                window.removeEventListener("resize", position);
                window.removeEventListener("scroll", position, true);
                button.remove();
            }
        };
    };
    return `(${body.toString()})(${JSON.stringify(String(nonce || ""))}, ${!!enabled})`;
}

const PIP_POSITIONS = new Set(["top-right", "top-left", "bottom-right", "bottom-left"]);

// Botão flutuante "Miniplayer" (Picture-in-Picture) nas páginas configuradas.
function pipInstallScript(position) {
    const pos = PIP_POSITIONS.has(position) ? position : "top-right";
    const body = function (position) {
        function bestVideo() {
            const vids = Array.from(document.querySelectorAll("video")).filter(v => v.readyState > 0 && v.videoWidth > 0);
            vids.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight));
            return vids[0] || null;
        }
        async function toggle() {
            if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return "exit"; }
            const v = bestVideo();
            if (!v) return "none";
            v.disablePictureInPicture = false;
            await v.requestPictureInPicture();
            return "enter";
        }
        function place(host, p) {
            const parts = p.split("-");
            host.style.top = host.style.bottom = host.style.left = host.style.right = "auto";
            host.style[parts[0]] = parts[0] === "top" ? "72px" : "96px";
            host.style[parts[1]] = "16px";
        }
        if (window.__sbPip) { place(window.__sbPip.host, position); return; }

        const host = document.createElement("div");
        host.id = "__sb-pip-host";
        host.style.cssText = "position:fixed;z-index:2147483647;display:none;";
        const root = host.attachShadow({ mode: "closed" });
        const style = document.createElement("style");
        style.textContent =
            "button{all:unset;display:flex;align-items:center;gap:8px;padding:8px 14px;border-radius:999px;" +
            "background:rgba(18,22,36,.88);color:#fff;font:600 13px system-ui,sans-serif;cursor:pointer;" +
            "border:1px solid rgba(124,92,255,.7);box-shadow:0 4px 14px rgba(0,0,0,.4)}" +
            "button:hover{background:rgba(48,40,110,.95)}svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2}";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.title = "Miniplayer (Alt+P)";
        const ns = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(ns, "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        const outer = document.createElementNS(ns, "rect");
        outer.setAttribute("x", "2"); outer.setAttribute("y", "4"); outer.setAttribute("width", "20");
        outer.setAttribute("height", "14"); outer.setAttribute("rx", "2");
        const inner = document.createElementNS(ns, "rect");
        inner.setAttribute("x", "12"); inner.setAttribute("y", "10"); inner.setAttribute("width", "8");
        inner.setAttribute("height", "6"); inner.setAttribute("rx", "1");
        svg.append(outer, inner);
        const label = document.createElement("span");
        label.textContent = "Miniplayer";
        btn.append(svg, label);
        btn.addEventListener("click", () => { toggle().catch(() => {}); });
        root.append(style, btn);
        place(host, position);
        document.documentElement.appendChild(host);

        const timer = setInterval(() => {
            host.style.display = (bestVideo() || document.pictureInPictureElement) ? "block" : "none";
        }, 1200);
        window.__sbPip = { host, timer, toggle };
    };
    return `(${body.toString()})(${JSON.stringify(pos)})`;
}

const PIP_REMOVE_SCRIPT = `(function(){var s=window.__sbPip;if(s){clearInterval(s.timer);s.host.remove();window.__sbPip=null;}})()`;

// Alt+P: entra/sai do Picture-in-Picture (chamado com gesto do usuário).
const PIP_TOGGLE_SCRIPT = `(async function(){
  if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return "exit"; }
  var vids = Array.from(document.querySelectorAll("video")).filter(function(v){return v.readyState>0 && v.videoWidth>0;});
  vids.sort(function(a,b){return (b.videoWidth*b.videoHeight)-(a.videoWidth*a.videoHeight);});
  if (!vids[0]) return "none";
  vids[0].disablePictureInPicture = false;
  await vids[0].requestPictureInPicture();
  return "enter";
})()`;

module.exports = { fillLoginScript, autofillTriggerScript, pipInstallScript, PIP_REMOVE_SCRIPT, PIP_TOGGLE_SCRIPT, PIP_POSITIONS };
