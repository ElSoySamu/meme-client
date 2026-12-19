/**
- @author Luuxis
- Luuxis License v1.0 (voir fichier LICENSE pour les détails en FR/EN)
 */
import { config, database, logger, changePanel, appdata, setStatus, pkg, popup } from '../utils.js'

const { Launch } = require('minecraft-java-core')
const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');

const INSTANCES_MEDIA_BASE = 'http://149.202.84.78:8017/meme-client/instances/instances';
const JOIN_INSTANCE_URL = 'http://149.202.84.78:8017/meme-client/join-instance.php';

class InstanceMusicPlayer {
    constructor() {
        this.audio = new Audio();
        this.audio.loop = true;
        this.currentInstance = null;
        this.runningInstances = new Set();
        this.availabilityCache = new Map();
        this.onAvailabilityChange = null;
    }

    normalizeKey(value) {
        return String(value || '').trim().toLowerCase();
    }

    getVolume(instanceName, fallback = 0.35) {
        const key = `music_vol_${this.normalizeKey(instanceName)}`;
        const saved = localStorage.getItem(key);
        if (saved !== null && !Number.isNaN(parseFloat(saved))) {
            return Math.max(0, Math.min(1, parseFloat(saved)));
        }
        const parsed = Number(fallback);
        return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0.35;
    }

    setVolume(instanceName, volume) {
        const clamped = Math.max(0, Math.min(1, parseFloat(volume || '0')));
        const key = this.normalizeKey(instanceName);
        localStorage.setItem(`music_vol_${key}`, String(clamped));
        if (this.currentInstance === key) {
            this.audio.volume = clamped;
        }
        return clamped;
    }

    resolveMusicUrl(instance) {
        const media = (typeof instance?.media === 'object' && instance.media) || {};
        if (instance?.music && instance.music.enabled === false) return '';
        const direct = instance?.music?.url || media.music || instance?.musicUrl || '';
        return direct ? String(direct).trim() : '';
    }

    getFallbackUrls(label) {
        if (!label) return [];
        const enc = encodeURIComponent(label);
        return [
            `${INSTANCES_MEDIA_BASE}/${enc}/music.mp3`,
            `${INSTANCES_MEDIA_BASE}/${enc}/music.ogg`,
            `${INSTANCES_MEDIA_BASE}/${enc}/music.wav`
        ];
    }

    async probeUrl(url) {
        if (!url) return false;
        if (this.availabilityCache.has(url)) {
            return this.availabilityCache.get(url);
        }
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 2500);
            const res = await fetch(url, { method: 'HEAD', signal: controller.signal });
            clearTimeout(timer);
            const ok = res.ok;
            this.availabilityCache.set(url, ok);
            return ok;
        } catch {
            this.availabilityCache.set(url, false);
            return false;
        }
    }

    async findAvailableMusicUrl(instance, label) {
        const direct = this.resolveMusicUrl(instance);
        if (direct && await this.probeUrl(direct)) {
            return direct;
        }
        for (const candidate of this.getFallbackUrls(label)) {
            if (await this.probeUrl(candidate)) return candidate;
        }
        return '';
    }

    async selectInstance(instance, label) {
        const key = this.normalizeKey(label);
        this.currentInstance = key;
        const url = await this.findAvailableMusicUrl(instance, label);
        const vol = this.getVolume(label, instance?.music?.volume ?? 0.35);

        if (!url) {
            this.stop();
            this.onAvailabilityChange?.(false, key, vol);
            return false;
        }

        if (this.audio.src !== url) {
            this.audio.src = url;
        }
        this.audio.volume = vol;
        this.onAvailabilityChange?.(true, key, vol);

        if (this.runningInstances.has(key)) {
            this.audio.pause();
            return true;
        }

        try {
            await this.audio.play();
        } catch {
            // Se reintenta en focus si Electron bloquea autoplay
        }
        return true;
    }

    onGameStart(label) {
        const key = this.normalizeKey(label);
        this.runningInstances.add(key);
        if (this.currentInstance === key) {
            this.audio.pause();
        }
    }

    onGameEnd(label) {
        const key = this.normalizeKey(label);
        this.runningInstances.delete(key);
        if (this.currentInstance === key && this.audio.src) {
            this.audio.volume = this.getVolume(label, this.audio.volume);
            this.audio.play().catch(() => {});
        }
    }

    stop() {
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.audio.load();
    }
}

class Home {
    static id = "home";
    rpcBound = false;
    addInstanceBound = false;
    musicBound = false;
    musicPlayer = new InstanceMusicPlayer();

    async init(config) {
        this.config = config;
        this.db = new database();
        this.bindRpcEvents();
        this.bindAddInstanceByCode();
        this.bindMusicVolumeControl();
        await this.instancesSelect();
        document.querySelector('.settings-btn').addEventListener('click', () => changePanel('settings'));
    }

    normalizeKey(value) {
        return String(value || '').trim().toLowerCase();
    }

    isInstanceLocked(instance, auth = null) {
        if (!instance || !instance.whitelistActive) return false;
        const userName = auth?.name;
        if (!userName) return true;
        return !(Array.isArray(instance.whitelist) && instance.whitelist.some(w => w == userName));
    }

    syncPlayButtonLock(instance, auth = null) {
        const playWrap = document.querySelector('.play-instance');
        const playBtn = document.querySelector('.play-btn');
        if (!playWrap || !playBtn) return;

        if (!playBtn.dataset.defaultText) {
            playBtn.dataset.defaultText = playBtn.textContent.trim() || 'Jugar';
        }

        const locked = this.isInstanceLocked(instance, auth);
        playWrap.classList.toggle('is-locked', locked);
        playWrap.setAttribute('aria-disabled', locked ? 'true' : 'false');
        playBtn.disabled = locked;
        playBtn.textContent = locked ? `🔒 ${playBtn.dataset.defaultText}` : playBtn.dataset.defaultText;
    }

    bindRpcEvents() {
        if (this.rpcBound) return;
        this.rpcBound = true;

        window.addEventListener("focus", () => {
            ipcRenderer.send("update-rpc", null);
            if (
                this.musicPlayer.currentInstance &&
                !this.musicPlayer.runningInstances.has(this.musicPlayer.currentInstance) &&
                this.musicPlayer.audio.src &&
                this.musicPlayer.audio.paused
            ) {
                this.musicPlayer.audio.play().catch(() => {});
            }
        });
    }

    bindMusicVolumeControl() {
        if (this.musicBound) return;
        this.musicBound = true;

        const container = document.querySelector('.home .container') || document.querySelector('.container') || document.body;
        let wrap = document.getElementById('instance-music-volume-wrap');

        if (!wrap) {
            wrap = document.createElement('div');
            wrap.id = 'instance-music-volume-wrap';
            wrap.className = 'instance-music-widget';
            wrap.style.display = 'none';
            wrap.innerHTML = `
                <span class="instance-music-icon" title="Volumen de música de la instancia">🎵</span>
                <input id="instance-music-volume" class="instance-music-slider" type="range" min="0" max="1" step="0.01" value="0.35">
                <span id="instance-music-volume-label" class="instance-music-label">35%</span>
            `;
            container.appendChild(wrap);
        } else if (wrap.parentElement !== container) {
            container.appendChild(wrap);
        }

        wrap.addEventListener('click', e => e.stopPropagation());

        const slider = wrap.querySelector('#instance-music-volume');
        const labelEl = wrap.querySelector('#instance-music-volume-label');

        slider.addEventListener('input', async () => {
            const cfg = (await this.db.readData('configClient')) || {};
            const instName = cfg?.instance_selct || this.musicPlayer.currentInstance || '';
            if (!instName) return;
            const vol = this.musicPlayer.setVolume(instName, slider.value);
            labelEl.textContent = `${Math.round(vol * 100)}%`;
        });

        this.musicPlayer.onAvailabilityChange = (hasMusic, _key, vol) => {
            wrap.style.display = hasMusic ? 'inline-flex' : 'none';
            if (hasMusic) {
                slider.value = String(vol);
                labelEl.textContent = `${Math.round(vol * 100)}%`;
            }
        };
    }

    syncMusicVolumeSlider(instance, label, hasMusic = false) {
        const wrap = document.getElementById('instance-music-volume-wrap');
        const slider = document.getElementById('instance-music-volume');
        const labelEl = document.getElementById('instance-music-volume-label');
        const vol = this.musicPlayer.getVolume(label, instance?.music?.volume ?? 0.35);
        if (slider) slider.value = String(vol);
        if (labelEl) labelEl.textContent = `${Math.round(vol * 100)}%`;
        if (wrap) wrap.style.display = hasMusic ? 'inline-flex' : 'none';
    }

    getInstanceLabel(instance, fallbackKey = '') {
        return (
            instance?.name ||
            instance?.status?.nameServer ||
            instance?.title ||
            fallbackKey ||
            ''
        ).trim();
    }

    hasInviteCode(instance) {
        return Boolean(String(instance?.invite_code || '').trim());
    }

    normalizeLoader(instance, fallbackKey = '') {
        if (!instance || typeof instance !== 'object') {
            return {
                name: fallbackKey || 'Instancia',
                invite_code: '',
                minecraft_version: '1.8.9',
                loader_type: 'none',
                loadder_type: 'none',
                loader_version: 'latest',
                loadder_version: 'latest'
            };
        }

        const resolvedName = this.getInstanceLabel(instance, fallbackKey) || 'Instancia';
        instance.name = resolvedName;
        instance.invite_code = String(instance.invite_code || '').trim();

        const src = instance.loader || instance.loadder || {};
        const type = src.loader_type || src.loadder_type || 'none';
        const version = src.loader_version || src.loadder_version || 'latest';

        const normalized = {
            minecraft_version: src.minecraft_version || instance.minecraft_version || '1.8.9',
            loader_type: type,
            loadder_type: type,
            loader_version: version,
            loadder_version: version
        };

        instance.loader = normalized;
        instance.loadder = normalized;
        return instance;
    }

    parseInstanceCollection(raw) {
        if (!raw) return [];
        if (Array.isArray(raw)) {
            return raw
                .filter(item => item && typeof item === 'object')
                .map((item, idx) => this.normalizeLoader(item, `instancia-${idx + 1}`));
        }
        if (typeof raw === 'object') {
            return Object.entries(raw)
                .filter(([, item]) => item && typeof item === 'object')
                .map(([key, item]) => this.normalizeLoader({ ...item }, key));
        }
        return [];
    }

    async getAllInstances(configClient = null) {
        const cfg = configClient || (await this.db.readData('configClient')) || {};
        const serverRaw = await config.getInstanceList().catch(() => []);
        const serverList = this.parseInstanceCollection(serverRaw);
        const customList = this.parseInstanceCollection(cfg.custom_instances);

        const map = new Map();

        for (const inst of serverList) {
            if (this.hasInviteCode(inst)) continue;
            const key = this.normalizeKey(this.getInstanceLabel(inst));
            if (key) {
                map.set(key, inst);
            }
        }

        for (const inst of customList) {
            const key = this.normalizeKey(this.getInstanceLabel(inst));
            if (key) {
                map.set(key, inst);
            }
        }

        return Array.from(map.values());
    }

    clearInstanceUI() {
        const statusNameEl = document.querySelector('.server-status-name');
        const statusTextEl = document.querySelector('.server-status-text');
        const countEl = document.querySelector('.player-count');
        if (statusNameEl) statusNameEl.textContent = 'Sin instancia';
        if (statusTextEl) statusTextEl.textContent = 'Apagado - 0 ms';
        if (countEl) countEl.textContent = '0';

        const imgEl = document.getElementById('instance-bg-img');
        const vidEl = document.getElementById('instance-bg-video');
        if (vidEl) {
            vidEl.pause();
            vidEl.removeAttribute('src');
            vidEl.classList.remove('is-active');
        }
        if (imgEl) {
            imgEl.removeAttribute('src');
            imgEl.classList.remove('is-active');
        }
        this.musicPlayer.stop();
        this.syncMusicVolumeSlider(null, '', false);
        this.syncPlayButtonLock(null, null);
    }

    async removeLocalInstanceFolder(instanceName) {
        try {
            const baseApp = await appdata();
            const dataDir = process.platform == 'darwin' ? this.config.dataDirectory : `.${this.config.dataDirectory}`;
            const safeName = path.basename(String(instanceName || ''));
            if (!safeName) return;

            const candidateDirs = [
                path.join(baseApp, dataDir, 'instances', safeName),
                path.join(baseApp, dataDir, safeName)
            ];

            for (const dir of candidateDirs) {
                if (fs.existsSync(dir)) {
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            }
        } catch (e) {
            console.warn('No se pudo borrar carpeta local de instancia:', e);
        }
    }

    async renderInstancesPopup(configClient = null) {
        const instancesListPopup = document.querySelector('.instances-List');
        if (!instancesListPopup) return;

        const cfg = configClient || (await this.db.readData('configClient')) || {};
        const currentSelKey = this.normalizeKey(cfg?.instance_selct);
        const currentAuth = await this.db.readData('accounts', cfg?.account_selected);
        const freshList = await this.getAllInstances(cfg);
        const customKeys = new Set(
            this.parseInstanceCollection(cfg.custom_instances).map(i => this.normalizeKey(this.getInstanceLabel(i)))
        );

        instancesListPopup.innerHTML = '';
        if (!freshList.length) {
            instancesListPopup.innerHTML = `<div class="empty-instances-msg">No hay instancias instaladas. Usa "+ Añadir instancia".</div>`;
            return;
        }

        for (const instance of freshList) {
            const label = this.getInstanceLabel(instance);
            const key = this.normalizeKey(label);
            const locked = this.isInstanceLocked(instance, currentAuth);

            const activeClass = key === currentSelKey ? ' active-instance' : '';
            const lockedClass = locked ? ' is-locked' : '';
            const lockBadge = locked ? '<span class="instance-lock-badge" title="Instancia bloqueada">🔒</span>' : '';
            const safeAttr = encodeURIComponent(label);
            const isCustom = customKeys.has(key);

            instancesListPopup.innerHTML += `
                <div data-instance-id="${safeAttr}" class="instance-elements${activeClass}${lockedClass}">
                    <span class="instance-element-label">${label}${lockBadge}</span>
                    <button type="button" class="remove-instance-btn" data-remove-id="${safeAttr}" data-is-custom="${isCustom ? '1' : '0'}" title="Desinstalar instancia">×</button>
                </div>`;
        }
    }

    async uninstallInstance(instanceName, isCustom = false) {
        const targetKey = this.normalizeKey(instanceName);
        const configClient = (await this.db.readData('configClient')) || {};
        const customList = this.parseInstanceCollection(configClient.custom_instances);
        configClient.custom_instances = customList.filter(i => this.normalizeKey(this.getInstanceLabel(i)) !== targetKey);

        await this.removeLocalInstanceFolder(instanceName);

        const remaining = await this.getAllInstances(configClient);
        if (!remaining.length) {
            configClient.instance_selct = '';
            await this.db.updateData('configClient', configClient);
            this.clearInstanceUI();
            await this.news({ news: [] });
            await this.renderInstancesPopup(configClient);
            return;
        }

        const currentSelKey = this.normalizeKey(configClient.instance_selct);
        if (currentSelKey === targetKey || !remaining.some(i => this.normalizeKey(this.getInstanceLabel(i)) === currentSelKey)) {
            const fallback = remaining[0];
            configClient.instance_selct = this.getInstanceLabel(fallback);
            await this.db.updateData('configClient', configClient);
            await this.activateInstance(fallback, configClient);
        } else {
            await this.db.updateData('configClient', configClient);
        }

        await this.renderInstancesPopup(configClient);
    }

    applyInstanceBackground(instance) {
        const imgEl = document.getElementById('instance-bg-img');
        const vidEl = document.getElementById('instance-bg-video');
        if (!imgEl || !vidEl || !instance) return;

        const instName = encodeURIComponent(this.getInstanceLabel(instance));
        const fallbackBg = instName ? `${INSTANCES_MEDIA_BASE}/${instName}/bg.png` : '';

        const media = (typeof instance.media === 'object' && instance.media) || {};
        const videoUrl = media.bg_anim || instance.backgroundVideo || '';
        const imageUrl = media.bg || instance.background || instance.banner || fallbackBg;

        if (videoUrl) {
            imgEl.classList.remove('is-active');
            imgEl.removeAttribute('src');
            if (vidEl.src !== videoUrl) {
                vidEl.src = videoUrl;
            }
            vidEl.onerror = () => {
                vidEl.pause();
                vidEl.removeAttribute('src');
                vidEl.classList.remove('is-active');
            };
            vidEl.classList.add('is-active');
            vidEl.play().catch(() => {});
            return;
        }

        vidEl.pause();
        vidEl.removeAttribute('src');
        vidEl.classList.remove('is-active');

        if (imageUrl) {
            imgEl.onerror = () => {
                imgEl.classList.remove('is-active');
                imgEl.removeAttribute('src');
            };
            imgEl.onload = () => {
                imgEl.classList.add('is-active');
            };
            if (imgEl.src !== imageUrl) {
                imgEl.src = imageUrl;
            } else if (imgEl.complete && imgEl.naturalWidth > 0) {
                imgEl.classList.add('is-active');
            }
        } else {
            imgEl.removeAttribute('src');
            imgEl.classList.remove('is-active');
        }
    }

    async activateInstance(instance, configClient = null) {
        if (!instance) return;
        this.normalizeLoader(instance);
        const label = this.getInstanceLabel(instance);
        const cfg = configClient || (await this.db.readData('configClient')) || {};
        const auth = await this.db.readData('accounts', cfg?.account_selected);

        if (configClient) {
            configClient.instance_selct = label;
            await this.db.updateData('configClient', configClient);
        }

        if (instance.status) {
            await setStatus(instance.status);
        }

        const statusNameEl = document.querySelector('.server-status-name');
        if (statusNameEl) {
            statusNameEl.textContent = instance.status?.nameServer || label || 'Minecraft';
        }

        this.syncPlayButtonLock(instance, auth);
        this.applyInstanceBackground(instance);
        this.syncMusicVolumeSlider(instance, label, false);
        await this.musicPlayer.selectInstance(instance, label);
        await this.news(instance);
    }

    async news(activeInstance = null) {
        const newsElement = document.querySelector('.news-list');
        if (!newsElement) return;

        let news = Array.isArray(activeInstance?.news) && activeInstance.news.length
            ? activeInstance.news
            : await config.getNews().then(res => res).catch(() => false);

        newsElement.innerHTML = '';

        if (news) {
            if (!news.length) {
                const blockNews = document.createElement('div');
                blockNews.classList.add('news-block');
                blockNews.innerHTML = `
                    <div class="news-header">
                        <img class="server-status-icon" src="assets/images/icon.png">
                        <div class="header-text">
                            <div class="title">No hay noticias disponibles actualmente.</div>
                        </div>
                        <div class="date">
                            <div class="day">1</div>
                            <div class="month">Enero</div>
                        </div>
                    </div>
                    <div class="news-content">
                        <div class="bbWrapper">
                            <p>Podrás seguir todas las novedades relacionadas con el servidor aquí</p>
                        </div>
                    </div>`;
                newsElement.appendChild(blockNews);
            } else {
                for (const News of news) {
                    const date = this.getdate(News.publish_date);
                    const blockNews = document.createElement('div');
                    blockNews.classList.add('news-block');
                    blockNews.innerHTML = `
                        <div class="news-header">
                            <img class="server-status-icon" src="assets/images/icon.png">
                            <div class="header-text">
                                <div class="title">${News.title || 'Anuncio'}</div>
                            </div>
                            <div class="date">
                                <div class="day">${date.day}</div>
                                <div class="month">${date.month}</div>
                            </div>
                        </div>
                        <div class="news-content">
                            <div class="bbWrapper">
                                <p>${String(News.content || '').replace(/\n/g, '</br>')}</p>
                                <p class="news-author">Autor - <span>${News.author || 'Admin'}</span></p>
                            </div>
                        </div>`;
                    newsElement.appendChild(blockNews);
                }
            }
        } else {
            const blockNews = document.createElement('div');
            blockNews.classList.add('news-block');
            blockNews.innerHTML = `
                <div class="news-header">
                    <img class="server-status-icon" src="assets/images/icon.png">
                    <div class="header-text">
                        <div class="title">Error.</div>
                    </div>
                    <div class="date">
                        <div class="day">1</div>
                        <div class="month">Enero</div>
                    </div>
                </div>
                <div class="news-content">
                    <div class="bbWrapper">
                        <p>No se puede contactar con el servidor de noticias.</br>Por favor verifique su configuración.</p>
                    </div>
                </div>`;
            newsElement.appendChild(blockNews);
        }
        this.socialLick();
    }

    socialLick() {
        const socials = document.querySelectorAll('.social-block');
        socials.forEach(social => {
            social.addEventListener('click', e => {
                if (typeof shell !== 'undefined' && e.target.dataset.url) {
                    shell.openExternal(e.target.dataset.url);
                }
            });
        });
    }

    bindAddInstanceByCode() {
        if (this.addInstanceBound) return;
        this.addInstanceBound = true;

        const openBtn = document.getElementById('open-add-instance');
        const quickCodeBtn = document.getElementById('quick-code-btn');
        const instancePopup = document.querySelector('.instance-popup');
        const form = document.getElementById('add-instance-form');
        const input = document.getElementById('instance-code-input');
        const confirmBtn = document.getElementById('confirm-add-instance');
        const cancelBtn = document.getElementById('cancel-add-instance');
        const msgEl = document.getElementById('add-instance-msg');
        if (!openBtn || !form || !input || !confirmBtn || !cancelBtn) return;

        const openForm = () => {
            if (instancePopup) {
                instancePopup.style.display = 'flex';
                instancePopup.style.pointerEvents = 'auto';
            }
            form.style.display = 'flex';
            form.style.pointerEvents = 'auto';
            input.disabled = false;
            input.readOnly = false;
            input.removeAttribute('disabled');
            input.removeAttribute('readonly');
            if (msgEl) msgEl.textContent = '';

            requestAnimationFrame(() => {
                window.focus();
                input.focus();
                input.click();
            });
        };

        openBtn.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            openForm();
        });
        if (quickCodeBtn) {
            quickCodeBtn.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                openForm();
            });
        }

        cancelBtn.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            form.style.display = 'none';
            input.value = '';
            if (msgEl) msgEl.textContent = '';
        });

        confirmBtn.addEventListener('click', async e => {
            e.preventDefault();
            e.stopPropagation();
            const code = input.value.trim().toUpperCase();
            if (!code) {
                if (msgEl) msgEl.textContent = 'Escribe un código.';
                input.focus();
                return;
            }
            if (msgEl) msgEl.textContent = 'Validando...';

            try {
                const res = await fetch(JOIN_INSTANCE_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code })
                });
                const data = await res.json();
                if (!res.ok || !data.ok || !data.instance) {
                    if (msgEl) msgEl.textContent = data.error || 'Código inválido.';
                    return;
                }

                const normalizedInst = this.normalizeLoader(data.instance, code);
                const label = this.getInstanceLabel(normalizedInst, code);
                const targetKey = this.normalizeKey(label);

                const configClient = (await this.db.readData('configClient')) || {};
                const list = this.parseInstanceCollection(configClient.custom_instances);
                const filtered = list.filter(i => this.normalizeKey(this.getInstanceLabel(i)) !== targetKey);
                filtered.push(normalizedInst);
                configClient.custom_instances = filtered;

                await this.db.updateData('configClient', configClient);
                await this.activateInstance(normalizedInst, configClient);
                await this.renderInstancesPopup(configClient);

                if (instancePopup) instancePopup.style.display = 'none';
                form.style.display = 'none';
                input.value = '';
                if (msgEl) msgEl.textContent = '';
            } catch {
                if (msgEl) msgEl.textContent = 'Error de conexión con el servidor.';
            }
        });
    }

    async instancesSelect() {
        let configClient = (await this.db.readData('configClient')) || {};
        let auth = await this.db.readData('accounts', configClient?.account_selected);
        let instancesList = await this.getAllInstances(configClient);

        let instanceSelect = instancesList.find(
            i => this.normalizeKey(this.getInstanceLabel(i)) === this.normalizeKey(configClient?.instance_selct)
        )
            ? configClient?.instance_selct
            : null;

        const instanceBTN = document.querySelector('.play-instance');
        const selectArrow = document.querySelector('.instance-select');
        const instancePopup = document.querySelector('.instance-popup');
        const instanceCloseBTN = document.querySelector('.close-popup');

        if (selectArrow) selectArrow.style.display = 'flex';

        if (!instancesList.length) {
            configClient.instance_selct = '';
            await this.db.updateData('configClient', configClient);
            this.clearInstanceUI();
            await this.news({ news: [] });
        } else {
            if (!instanceSelect) {
                const newInstanceSelect = instancesList[0];
                instanceSelect = this.getInstanceLabel(newInstanceSelect);
                await this.activateInstance(newInstanceSelect, configClient);
            }

            const selectedKey = this.normalizeKey(instanceSelect);
            const activeInst = instancesList.find(i => this.normalizeKey(this.getInstanceLabel(i)) === selectedKey) || instancesList[0];
            await this.activateInstance(activeInst);
        }

        instancePopup.addEventListener('click', async e => {
            const removeBtn = e.target.closest('.remove-instance-btn');
            if (removeBtn) {
                e.preventDefault();
                e.stopPropagation();
                const targetName = decodeURIComponent(removeBtn.dataset.removeId || '');
                const isCustom = removeBtn.dataset.isCustom === '1';
                if (!targetName) return;

                const confirmed = window.confirm(`¿Desinstalar la instancia "${targetName}"?`);
                if (!confirmed) return;

                await this.uninstallInstance(targetName, isCustom);
                return;
            }

            const item = e.target.closest('.instance-elements');
            if (!item) return;

            const configClientNow = (await this.db.readData('configClient')) || {};
            const newInstanceSelect = decodeURIComponent(item.dataset.instanceId || item.id || '');
            const activeInstanceSelect = document.querySelector('.active-instance');

            if (activeInstanceSelect) activeInstanceSelect.classList.remove('active-instance');
            item.classList.add('active-instance');

            instancePopup.style.display = 'none';
            const freshList = await this.getAllInstances(configClientNow);
            const targetKey = this.normalizeKey(newInstanceSelect);
            const chosen = freshList.find(i => this.normalizeKey(this.getInstanceLabel(i)) === targetKey);
            if (chosen) {
                await this.activateInstance(chosen, configClientNow);
            }
        });

        instanceBTN.addEventListener('click', async e => {
            if (e.target.classList.contains('instance-select')) {
                const configClientNow = (await this.db.readData('configClient')) || {};
                await this.renderInstancesPopup(configClientNow);
                instancePopup.style.display = 'flex';
                return;
            }

            const configClientNow = (await this.db.readData('configClient')) || {};
            const currentAuth = await this.db.readData('accounts', configClientNow?.account_selected);
            const instances = await this.getAllInstances(configClientNow);
            const selKey = this.normalizeKey(configClientNow.instance_selct);
            const options = instances.find(i => this.normalizeKey(this.getInstanceLabel(i)) === selKey);

            if (!options) {
                const popupError = new popup();
                popupError.openPopup({
                    title: 'Sin instancia',
                    content: 'No hay ninguna instancia activa para jugar. Añade una con un código.',
                    color: 'orange',
                    options: true
                });
                return;
            }

            if (this.isInstanceLocked(options, currentAuth)) {
                this.syncPlayButtonLock(options, currentAuth);
                return;
            }

            const instanceName = this.getInstanceLabel(options) || 'Instancia desconocida';
            ipcRenderer.send("update-rpc", instanceName);
            this.startGame();
        });

        instanceCloseBTN.addEventListener('click', () => instancePopup.style.display = 'none');
    }

    async startGame() {
        const launch = new Launch();
        const configClient = (await this.db.readData('configClient')) || {};
        const instances = await this.getAllInstances(configClient);
        const authenticator = await this.db.readData('accounts', configClient.account_selected);
        const selKey = this.normalizeKey(configClient.instance_selct);
        const options = instances.find(i => this.normalizeKey(this.getInstanceLabel(i)) === selKey);

        if (!options || this.isInstanceLocked(options, authenticator)) {
            this.syncPlayButtonLock(options, authenticator);
            return;
        }
        this.normalizeLoader(options);
        const loaderCfg = options.loader;
        const instanceLabel = this.getInstanceLabel(options);
        this.applyInstanceBackground(options);

        const playInstanceBTN = document.querySelector('.play-instance');
        const infoStartingBOX = document.querySelector('.info-starting-game');
        const infoStarting = document.querySelector(".info-starting-game-text");
        const progressBar = document.querySelector('.progress-bar');

        const opt = {
            url: options.url,
            authenticator: authenticator,
            timeout: 10000,
            path: `${await appdata()}/${process.platform == 'darwin' ? this.config.dataDirectory : `.${this.config.dataDirectory}`}`,
            instance: instanceLabel,
            version: loaderCfg.minecraft_version,
            detached: configClient.launcher_config.closeLauncher == "close-all" ? false : true,
            downloadFileMultiple: configClient.launcher_config.download_multi,
            intelEnabledMac: configClient.launcher_config.intelEnabledMac,

            loader: {
                type: loaderCfg.loader_type,
                build: loaderCfg.loader_version,
                enable: loaderCfg.loader_type == 'none' ? false : true
            },

            verify: options.verify,
            ignored: [...(options.ignored || [])],

            java: {
                path: configClient.java_config.java_path,
            },

            JVM_ARGS: options.jvm_args ? options.jvm_args : [],
            GAME_ARGS: options.game_args ? options.game_args : [],

            screen: {
                width: configClient.game_config.screen_size.width,
                height: configClient.game_config.screen_size.height
            },

            memory: {
                min: `${configClient.java_config.java_memory.min * 1024}M`,
                max: `${configClient.java_config.java_memory.max * 1024}M`
            }
        };

        this.musicPlayer.onGameStart(instanceLabel);
        launch.Launch(opt);

        playInstanceBTN.style.display = "none";
        infoStartingBOX.style.display = "block";
        progressBar.style.display = "";
        ipcRenderer.send('main-window-progress-load');

        launch.on('extract', extract => {
            ipcRenderer.send('main-window-progress-load');
            console.log(extract);
        });

        launch.on('progress', (progress, size) => {
            infoStarting.innerHTML = `Descargando ${((progress / size) * 100).toFixed(0)}%`;
            ipcRenderer.send('main-window-progress', { progress, size });
            progressBar.value = progress;
            progressBar.max = size;
        });

        launch.on('check', (progress, size) => {
            infoStarting.innerHTML = `Verificación ${((progress / size) * 100).toFixed(0)}%`;
            ipcRenderer.send('main-window-progress', { progress, size });
            progressBar.value = progress;
            progressBar.max = size;
        });

        launch.on('estimado', (time) => {
            const hours = Math.floor(time / 3600);
            const minutes = Math.floor((time - hours * 3600) / 60);
            const seconds = Math.floor(time - hours * 3600 - minutes * 60);
            console.log(`${hours}h ${minutes}m ${seconds}s`);
        });

        launch.on('velocidad', (speed) => {
            console.log(`${(speed / 1067008).toFixed(2)} Mb/s`);
        });

        launch.on('patch', patch => {
            console.log(patch);
            ipcRenderer.send('main-window-progress-load');
            infoStarting.innerHTML = `Parche en curso...`;
        });

        launch.on('data', (e) => {
            progressBar.style.display = "none";
            if (configClient.launcher_config.closeLauncher == 'close-launcher') {
                ipcRenderer.send("main-window-hide");
            }
            new logger('Minecraft', '#dcee3cff');
            ipcRenderer.send('main-window-progress-load');
            infoStarting.innerHTML = `Iniciando...`;
            console.log(e);
        });

        launch.on('close', () => {
            this.musicPlayer.onGameEnd(instanceLabel);
            if (configClient.launcher_config.closeLauncher == 'close-launcher') {
                ipcRenderer.send("main-window-show");
            }
            ipcRenderer.send('main-window-progress-reset');
            infoStartingBOX.style.display = "none";
            playInstanceBTN.style.display = "flex";
            infoStarting.innerHTML = `Verificación`;
            new logger(pkg.name, '#7289da');
            console.log('Close');
        });

        launch.on('error', err => {
            this.musicPlayer.onGameEnd(instanceLabel);
            const popupError = new popup();
            popupError.openPopup({
                title: 'Error',
                content: err.error,
                color: 'red',
                options: true
            });

            if (configClient.launcher_config.closeLauncher == 'close-launcher') {
                ipcRenderer.send("main-window-show");
            }
            ipcRenderer.send('main-window-progress-reset');
            infoStartingBOX.style.display = "none";
            playInstanceBTN.style.display = "flex";
            infoStarting.innerHTML = `Verificación`;
            new logger(pkg.name, '#7289da');
            console.log(err);
        });
    }

    getdate(e) {
        const allMonth = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
        const date = e ? new Date(e) : new Date();
        if (Number.isNaN(date.getTime())) {
            const now = new Date();
            return { year: now.getFullYear(), month: allMonth[now.getMonth()], day: now.getDate() };
        }
        return { year: date.getFullYear(), month: allMonth[date.getMonth()], day: date.getDate() };
    }
}

export default Home;