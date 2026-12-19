/**
- @author Luuxis
- Luuxis License v1.0 (voir fichier LICENSE pour les détails en FR/EN)
 */

const { ipcRenderer, shell } = require('electron');
const pkg = require('../package.json');
const os = require('os');
import { config, database } from './utils.js';
const nodeFetch = require("node-fetch");

function formatInvokeError(err) {
    if (!err) return 'Error desconocido';
    if (typeof err === 'string') return err;
    if (err.message && !err.message.includes('[object Object]')) return err.message;
    try {
        const detail = err.cause ? JSON.stringify(err.cause) : JSON.stringify(err);
        return detail && detail !== '{}' ? `${err.message || 'Error'}: ${detail}` : (err.message || 'Error desconocido');
    } catch {
        return err.message || 'Error desconocido';
    }
}

class Splash {
    constructor() {
        this.splash = document.querySelector(".splash");
        this.splashMessage = document.querySelector(".splash-message");
        this.splashAuthor = document.querySelector(".splash-author");
        this.message = document.querySelector(".message");
        this.progress = document.querySelector(".progress");
        this.updateListenersBound = false;

        document.addEventListener('DOMContentLoaded', async () => {
            const splashBox = document.querySelector("#splash");
            if (splashBox) splashBox.style.display = "block";

            let databaseLauncher = new database();
            let configClient = await databaseLauncher.readData('configClient').catch(() => null);
            let theme = configClient?.launcher_config?.theme || "auto";
            let isDarkTheme = await ipcRenderer.invoke('is-dark-theme', theme).catch(() => true);
            document.body.className = isDarkTheme ? 'dark global' : 'light global';
            if (process.platform == 'win32') ipcRenderer.send('update-window-progress-load');
            this.startAnimation();
        });
    }

    async startAnimation() {
        let splashes = [
            { "message": "Meme Client", "author": "@SebasOwO.YML" },
            { "message": "Meme Client", "author": "@SebasOwO.YML" },
            { "message": "Meme Client", "author": "@SebasOwO.YML" }
        ];
        let splash = splashes[Math.floor(Math.random() * splashes.length)];
        if (this.splashMessage) this.splashMessage.textContent = splash.message;
        if (this.splashAuthor?.children?.[0]) {
            const author = String(splash.author || '').replace(/^@+/, '');
            this.splashAuthor.children[0].textContent = "@" + author;
        }
        await sleep(100);
        const splashBox = document.querySelector("#splash");
        if (splashBox) splashBox.style.display = "block";
        await sleep(500);
        this.splash?.classList.add("opacity");
        await sleep(500);
        this.splash?.classList.add("translate");
        this.splashMessage?.classList.add("opacity");
        this.splashAuthor?.classList.add("opacity");
        this.message?.classList.add("opacity");
        await sleep(1000);
        this.checkUpdate();
    }

    bindUpdateListeners() {
        if (this.updateListenersBound) return;
        this.updateListenersBound = true;

        ipcRenderer.on('updateAvailable', () => {
            this.setStatus(`¡Actualización disponible!`);
            if (os.platform() == 'win32') {
                this.toggleProgress();
                ipcRenderer.send('start-update');
            } else {
                return this.dowloadUpdate();
            }
        });

        ipcRenderer.on('error', (_event, err) => {
            console.error('Update IPC error:', err);
            const msg = formatInvokeError(err);
            // Si prefieres bloquear en vez de continuar, cambia estas 2 líneas por: return this.shutdown(msg);
            this.setStatus(`Aviso de actualización: ${msg}`);
            this.maintenanceCheck();
        });

        ipcRenderer.on('download-progress', (_event, progress) => {
            ipcRenderer.send('update-window-progress', { progress: progress.transferred, size: progress.total });
            this.setProgress(progress.transferred, progress.total);
        });

        ipcRenderer.on('update-not-available', () => {
            this.maintenanceCheck();
        });
    }

    async checkUpdate() {
        this.setStatus(`Buscando actualización...`);
        this.bindUpdateListeners();

        try {
            await ipcRenderer.invoke('update-app');
        } catch (err) {
            console.error('update-app invoke failed:', err);
            const msg = formatInvokeError(err);
            this.setStatus(`No se pudo comprobar actualización (${msg}). Continuando...`);
            await sleep(800);
            this.maintenanceCheck();
        }
    }

    getLatestReleaseForOS(targetOs, preferredFormat, asset) {
        return asset.filter(item => {
            const name = item.name.toLowerCase();
            const isOSMatch = name.includes(targetOs);
            const isFormatMatch = name.endsWith(preferredFormat);
            return isOSMatch && isFormatMatch;
        }).sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
    }

    async dowloadUpdate() {
        const repoURL = pkg.repository.url.replace("git+", "").replace(".git", "").replace("https://github.com/", "").split("/");
        const githubAPI = await nodeFetch('https://api.github.com').then(res => res.json()).catch(err => err);

        const githubAPIRepoURL = githubAPI.repository_url.replace("{owner}", repoURL[0]).replace("{repo}", repoURL[1]);
        const githubAPIRepo = await nodeFetch(githubAPIRepoURL).then(res => res.json()).catch(err => err);

        const releases_url = await nodeFetch(githubAPIRepo.releases_url.replace("{/id}", '')).then(res => res.json()).catch(err => err);
        const latestRelease = releases_url?.[0]?.assets || [];
        let latest;

        if (os.platform() == 'darwin') latest = this.getLatestReleaseForOS('mac', '.dmg', latestRelease);
        else if (os.platform() == 'linux') latest = this.getLatestReleaseForOS('linux', '.appimage', latestRelease);

        if (!latest) {
            this.maintenanceCheck();
            return;
        }

        this.setStatus(`¡Actualización disponible!<br><div class="download-update">Descargar</div>`);
        document.querySelector(".download-update").addEventListener("click", () => {
            shell.openExternal(latest.browser_download_url);
            return this.shutdown("Descarga en curso...");
        });
    }

    async maintenanceCheck() {
        config.GetConfig().then(res => {
            if (res?.maintenance) return this.shutdown(res.maintenance_message);
            this.startLauncher();
        }).catch(e => {
            console.error(e);
            return this.shutdown("No se detectó conexión a Internet,<br>inténtelo de nuevo más tarde.");
        });
    }

    startLauncher() {
        this.setStatus(`Iniciando el lanzador`);
        ipcRenderer.send('main-window-open');
        ipcRenderer.send('update-window-close');
    }

    shutdown(text) {
        this.setStatus(`${text}<br>Parada en 5s`);
        let i = 4;
        const timer = setInterval(() => {
            this.setStatus(`${text}<br>Parada en ${i--}s`);
            if (i < 0) {
                clearInterval(timer);
                ipcRenderer.send('update-window-close');
            }
        }, 1000);
    }

    setStatus(text) {
        if (this.message) this.message.innerHTML = text;
    }

    toggleProgress() {
        if (this.progress?.classList.toggle("show")) this.setProgress(0, 1);
    }

    setProgress(value, max) {
        if (!this.progress) return;
        this.progress.value = value;
        this.progress.max = max;
    }
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey && e.shiftKey && e.keyCode == 73) || e.keyCode == 123) {
        ipcRenderer.send("update-window-dev-tools");
    }
});

new Splash();