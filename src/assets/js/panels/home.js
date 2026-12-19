/**
 * @author Luuxis
 * Luuxis License v1.0 (voir fichier LICENSE pour les détails en FR/EN)
 */
import { config, database, logger, changePanel, appdata, setStatus, pkg, popup } from '../utils.js';

const { Launch } = require('minecraft-java-core');
const { ipcRenderer, shell } = require('electron');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BACKEND_ORIGIN = 'http://149.202.84.78:8017';
const BACKEND_BASE = `${BACKEND_ORIGIN}/meme-client`;
const INSTANCES_MEDIA_BASE = `${BACKEND_BASE}/instances/instances`;
const JOIN_INSTANCE_URL = `${BACKEND_BASE}/join-instance.php`;
const KICK_STATUS_URL = `${BACKEND_BASE}/kick-status.php`;
const PRESENCE_URL = `${BACKEND_BASE}/presence.php`;
const INSTANCE_FILES_URL = `${BACKEND_BASE}/instance-files.php`;
const INSTANCES_LIVE_URL = `${BACKEND_BASE}/instances/php/instances.php`;

class InstanceMusicPlayer {
    constructor() {
        this.audio = new Audio();
        this.audio.loop = false;
        this.currentInstance = null;
        this.currentRevision = '';
        this.runningInstances = new Set();
        this.availabilityCache = new Map();
        this.onAvailabilityChange = null;
    }

    normalizeKey(value) {
        return String(value || '').trim().toLowerCase();
    }

    isMutedVolume(vol) {
        return !Number.isFinite(Number(vol)) || Number(vol) <= 0.001;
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
        const key = `music_vol_${this.normalizeKey(instanceName)}`;
        localStorage.setItem(key, String(clamped));
        const muted = this.isMutedVolume(clamped);
        if (this.currentInstance === key || !this.currentInstance) {
            this.audio.muted = muted;
            this.audio.volume = muted ? 0 : clamped;
            if (muted) this.audio.pause();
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

    async probeUrl(url, rev = '') {
        if (!url) return false;
        const cacheKey = `${url}::${rev}`;
        if (this.availabilityCache.has(cacheKey)) {
            return this.availabilityCache.get(cacheKey);
        }
        try {
            const sep = url.includes('?') ? '&' : '?';
            const probeTarget = rev ? `${url}${sep}v=${encodeURIComponent(rev)}` : url;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 2500);
            const res = await fetch(probeTarget, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
            clearTimeout(timer);
            const ok = res.ok;
            this.availabilityCache.set(cacheKey, ok);
            return ok;
        } catch {
            this.availabilityCache.set(cacheKey, false);
            return false;
        }
    }

    async findAvailableMusicUrl(instance, label, rev = '') {
        const direct = this.resolveMusicUrl(instance);
        if (direct && await this.probeUrl(direct, rev)) {
            return direct;
        }
        for (const candidate of this.getFallbackUrls(label)) {
            if (await this.probeUrl(candidate, rev)) return candidate;
        }
        return '';
    }

    async selectInstance(instance, label, forceReload = false) {
        const key = this.normalizeKey(label);
        const rev = String(instance?.updated_at || instance?.revision || '');
        const revisionChanged = this.currentInstance === key && rev && rev !== this.currentRevision;

        this.currentInstance = key;
        this.currentRevision = rev;

        if (forceReload || revisionChanged) {
            this.availabilityCache.clear();
        }

        const url = await this.findAvailableMusicUrl(instance, label, rev);
        const vol = this.getVolume(label, instance?.music?.volume ?? 0.35);

        if (!url) {
            this.stop();
            this.onAvailabilityChange?.(false, key, vol);
            return false;
        }

        const sep = url.includes('?') ? '&' : '?';
        const playableUrl = rev ? `${url}${sep}v=${encodeURIComponent(rev)}` : url;
        const currentBaseSrc = (this.audio.src || '').split('?')[0];
        const targetBaseSrc = url.split('?')[0];

        if (currentBaseSrc !== targetBaseSrc || forceReload || revisionChanged) {
            this.audio.pause();
            this.audio.src = playableUrl;
            this.audio.load();
        }

        const muted = this.isMutedVolume(vol);
        this.audio.muted = muted;
        this.audio.volume = muted ? 0 : vol;
        this.onAvailabilityChange?.(true, key, vol);

        if (muted || this.runningInstances.has(key)) {
            this.audio.pause();
            return true;
        }

        try {
            await this.audio.play();
        } catch {}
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
            const vol = this.getVolume(label, this.audio.volume);
            const muted = this.isMutedVolume(vol);
            this.audio.muted = muted;
            this.audio.volume = muted ? 0 : vol;
            if (!muted) {
                this.audio.play().catch(() => {});
            }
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
    logsUiBound = false;
    addInstanceBound = false;
    musicBound = false;
    popupEventsBound = false;
    playBtnBound = false;
    unloadBound = false;
    progressResizeBound = false;
    kickTimer = null;
    presenceTimer = null;
    syncTimer = null;
    guardTimer = null;
    logTailTimer = null;
    launchStallTimer = null;
    launchHideTimer = null;
    runningWatchTimer = null;
    launchFallbackTimer = null;
    presenceDisabled = false;
    kickDisabled = false;
    liveInstancesDisabled = false;
    lastHandledKickSig = '';
    kickLockedUntil = 0;
    lastKickReason = '';
    lastInstanceSnapshot = '';
    lastGuardLockReason = '';
    lastGuardLockedBool = false;
    lastServerInstanceKeys = null;
    syncInFlight = false;
    guardInFlight = false;
    logTailInFlight = false;
    javaPrepPromise = null;
    currentServerName = 'Servidor';
    currentInstanceObj = null;
    activeGameProcess = null;
    activeGameInstance = null;
    activeGamePlayer = null;
    activeGameDir = null;
    activeGameReported = false;
    isClosingLauncher = false;
    launchSessionId = 0;
    isLaunchingGame = false;
    isGameRunning = false;
    launchLogs = [];
    recentLogKeys = new Set();
    logFileOffsets = new Map();
    progressTracker = {
        startedAt: 0,
        lastPct: 0,
        lastTime: 0,
        speedPctPerSec: 0
    };
    musicPlayer = new InstanceMusicPlayer();

    async init(cfg) {
        this.config = cfg;
        this.db = new database();
        this.bindRpcEvents();
        this.bindLogsDrawer();
        this.bindCloseButton();
        this.setLogsButtonVisibility(false);
        this.bindAddInstanceByCode();
        this.bindMusicVolumeControl();
        this.bindProgressResize();
        await this.instancesSelect();
        this.startPresenceHeartbeat();
        this.startKickMonitor();
        this.startRealtimeSync();
        this.startStateGuardLoop();

        const settingsBtn = document.querySelector('.settings-btn');
        if (settingsBtn && !settingsBtn.dataset.bound) {
            settingsBtn.dataset.bound = '1';
            settingsBtn.addEventListener('click', () => changePanel('settings'));
        }
    }

    bindCloseButton() {
        const candidates = Array.from(document.querySelectorAll(
            '.close-btn, #close-btn, .window-close, .titlebar-close, #win-close, [data-action="close"], [aria-label*="cerrar" i], [title*="cerrar" i]'
        ));
        const closeBtn = candidates.find(el =>
            el.id !== 'instance-logs-close' &&
            !el.closest('#instance-logs-drawer') &&
            !el.classList.contains('logs-btn') &&
            !el.classList.contains('instance-logs-close')
        );
        if (!closeBtn || closeBtn.dataset.closeBound) return;
        closeBtn.dataset.closeBound = '1';

        closeBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (this.isClosingLauncher) return;
            this.isClosingLauncher = true;

            this.stopLiveLogTail();
            for (const t of [
                this.kickTimer,
                this.presenceTimer,
                this.syncTimer,
                this.guardTimer,
                this.runningWatchTimer
            ]) {
                if (t) clearInterval(t);
            }
            for (const t of [
                this.launchStallTimer,
                this.launchHideTimer,
                this.launchFallbackTimer
            ]) {
                if (t) clearTimeout(t);
            }

            try {
                const cfg = (await this.db?.readData('configClient')) || {};
                const auth = await this.db?.readData('accounts', cfg?.account_selected);
                const player = this.activeGamePlayer || this.getAccountName(auth);
                const inst = this.activeGameInstance || this.getInstanceLabel(this.currentInstanceObj) || cfg?.instance_selct || '';
                if (player && inst) {
                    await this.reportInstanceMembership(player, inst, false, true);
                }
            } catch {}

            await this.killMinecraftProcess(this.currentInstanceObj);

            for (const ch of ['window-close', 'app-close', 'close-window', 'launcher:close']) {
                try { ipcRenderer.send(ch); } catch {}
            }
            for (const ch of ['window:close', 'app:close']) {
                try { await ipcRenderer.invoke(ch); } catch {}
            }
            setTimeout(() => {
                try { window.close(); } catch {}
            }, 250);
        });
    }

    cleanName(value, fallback = 'Servidor') {
        const s = String(value ?? '').trim();
        if (!s || ['undefined', 'null', 'modrinth'].includes(s.toLowerCase())) return fallback;
        return s;
    }

    getAccountName(auth) {
        if (!auth) return '';
        if (typeof auth === 'string') return auth.trim();
        return String(auth.name || auth.username || auth.player || auth.nickname || '').trim();
    }

    getServerName(instance, fallback = 'Servidor') {
        const raw =
            instance?.status?.nameServer ||
            instance?.server_name ||
            instance?.serverName ||
            instance?.name ||
            instance?.title ||
            fallback;
        return this.cleanName(raw, this.cleanName(fallback, this.currentServerName || 'Servidor'));
    }

    applyServerNameUI(name) {
        const clean = this.cleanName(name, this.currentServerName || 'Servidor');
        this.currentServerName = clean;
        const statusNameEl = document.querySelector('.server-status-name');
        if (statusNameEl) statusNameEl.textContent = clean;
    }

    sendRpc(instanceOrName = null, phase = 'idle') {
        try {
            if (!instanceOrName) {
                ipcRenderer.send('update-rpc', null);
                return;
            }
            const label = typeof instanceOrName === 'string'
                ? this.cleanName(instanceOrName, '')
                : this.cleanName(this.getInstanceLabel(instanceOrName), '');

            if (!label) {
                ipcRenderer.send('update-rpc', null);
                return;
            }

            if (phase === 'playing' || phase === 'launching') {
                ipcRenderer.send('update-rpc', { instance: label, phase, startTimestamp: Date.now() });
            } else {
                ipcRenderer.send('update-rpc', { instance: label, phase: 'idle' });
            }
        } catch {}
    }

    appendLaunchLog(level, message, sourceTag = '') {
        const rawText = typeof message === 'string'
            ? message
            : (message?.message || message?.error || JSON.stringify(message));
        if (!rawText) return;

        const lines = String(rawText).replace(/\r\n/g, '\n').split('\n');
        let added = false;

        for (const line of lines) {
            const cleanLine = line.trimEnd();
            if (!cleanLine.trim()) continue;

            const dedupKey = `${level}::${sourceTag}::${cleanLine.slice(-180)}`;
            if (this.recentLogKeys.has(dedupKey)) continue;
            this.recentLogKeys.add(dedupKey);
            if (this.recentLogKeys.size > 1200) {
                const firstKey = this.recentLogKeys.values().next().value;
                this.recentLogKeys.delete(firstKey);
            }

            const now = new Date();
            const hh = String(now.getHours()).padStart(2, '0');
            const mm = String(now.getMinutes()).padStart(2, '0');
            const ss = String(now.getSeconds()).padStart(2, '0');
            const ms = String(now.getMilliseconds()).padStart(3, '0');
            const prefix = sourceTag ? `[${level}/${sourceTag}]` : `[${level}]`;

            const formatted = /^\[\d{2}:\d{2}:\d{2}\]/.test(cleanLine)
                ? `${prefix} ${cleanLine}`
                : `[${hh}:${mm}:${ss}.${ms}] ${prefix} ${cleanLine}`;

            this.launchLogs.push(formatted);
            if (this.launchLogs.length > 1000) {
                this.launchLogs.shift();
            }
            added = true;
        }

        if (!added) return;

        const body = document.getElementById('instance-logs-body');
        if (body) {
            const wasNearBottom = (body.scrollHeight - body.scrollTop - body.clientHeight) < 80;
            body.textContent = this.launchLogs.join('\n');
            if (wasNearBottom || this.isLaunchingGame) {
                body.scrollTop = body.scrollHeight;
            }
        }
    }

    startLiveLogTail(gameDir) {
        this.stopLiveLogTail();
        if (!gameDir) return;

        const logsDir = path.join(gameDir, 'logs');
        const candidates = [
            { file: path.join(logsDir, 'latest.log'), tag: 'MC' },
            { file: path.join(logsDir, 'debug.log'), tag: 'DBG' }
        ];

        for (const c of candidates) {
            try {
                if (fs.existsSync(c.file)) {
                    const size = fs.statSync(c.file).size;
                    this.logFileOffsets.set(c.file, Math.max(0, size - 4096));
                } else {
                    this.logFileOffsets.set(c.file, 0);
                }
            } catch {
                this.logFileOffsets.set(c.file, 0);
            }
        }

        const pollFiles = () => {
            if (this.logTailInFlight || this.isClosingLauncher) return;
            this.logTailInFlight = true;
            try {
                for (const c of candidates) {
                    if (!fs.existsSync(c.file)) continue;
                    const stat = fs.statSync(c.file);
                    let offset = this.logFileOffsets.get(c.file) ?? 0;
                    if (stat.size < offset) offset = 0;
                    if (stat.size === offset) continue;

                    const toRead = Math.min(stat.size - offset, 65536);
                    const fd = fs.openSync(c.file, 'r');
                    try {
                        const buf = Buffer.alloc(toRead);
                        const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
                        this.logFileOffsets.set(c.file, offset + bytesRead);
                        if (bytesRead > 0) {
                            const chunk = buf.slice(0, bytesRead).toString('utf8');
                            this.appendLaunchLog('LIVE', chunk, c.tag);
                        }
                    } finally {
                        fs.closeSync(fd);
                    }
                }
            } catch {} finally {
                this.logTailInFlight = false;
            }
        };

        pollFiles();
        this.logTailTimer = setInterval(pollFiles, 500);
    }

    stopLiveLogTail() {
        if (this.logTailTimer) {
            clearInterval(this.logTailTimer);
            this.logTailTimer = null;
        }
        this.logFileOffsets.clear();
    }

    setLogsButtonVisibility(hasInstance) {
        const btn = document.getElementById('instance-logs-btn');
        const drawer = document.getElementById('instance-logs-drawer');
        if (btn) btn.style.display = hasInstance ? 'inline-flex' : 'none';
        if (!hasInstance && drawer) drawer.classList.remove('is-open');
        this.positionLogsButtonNextToSettings();
    }

    injectBottomBarStyles() {
        if (document.getElementById('home-bottom-bar-fix-style')) return;
        const style = document.createElement('style');
        style.id = 'home-bottom-bar-fix-style';
        style.textContent = `
            .play-controls {
                position: relative !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
                width: 100% !important;
            }
            .play-controls .play-instance {
                position: relative !important;
                left: auto !important;
                transform: none !important;
                margin: 0 auto !important;
                z-index: 2;
            }
            #instance-logs-drawer.instance-logs-drawer {
                padding-top: 44px !important;
                box-sizing: border-box !important;
            }
            #instance-logs-drawer .instance-logs-header {
                display: flex !important;
                align-items: center !important;
                justify-content: space-between !important;
                gap: 8px !important;
                margin-top: 6px !important;
                position: relative !important;
                z-index: 5 !important;
            }
            #instance-logs-drawer .instance-logs-actions {
                display: inline-flex !important;
                align-items: center !important;
                gap: 6px !important;
            }
            #instance-logs-drawer .instance-logs-close,
            #instance-logs-drawer .instance-logs-clear {
                position: static !important;
                top: auto !important;
                margin: 0 !important;
                transform: none !important;
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
            }
            #instance-logs-btn.logs-btn {
                width: 40px;
                height: 40px;
                border-radius: 12px;
                border: 1px solid rgba(255, 255, 255, 0.16);
                background: rgba(17, 24, 39, 0.88);
                color: #e5e7eb;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                backdrop-filter: blur(8px);
                z-index: 960;
                flex: 0 0 auto;
                transition: transform 0.15s ease, background 0.15s ease, border-color 0.15s ease;
            }
            #instance-logs-btn.logs-btn:hover {
                background: rgba(31, 41, 55, 0.98);
                border-color: rgba(56, 189, 248, 0.65);
                color: #38bdf8;
            }
        `;
        document.head.appendChild(style);
    }

    positionLogsButtonNextToSettings() {
        const logsBtn = document.getElementById('instance-logs-btn');
        const settingsBtn = document.querySelector('.settings-btn');
        if (!logsBtn || !settingsBtn) return;
        if (logsBtn.style.display === 'none') return;

        const rect = settingsBtn.getBoundingClientRect();
        if (!rect.width && !rect.height) return;

        logsBtn.style.position = 'fixed';
        logsBtn.style.top = `${Math.round(rect.top + rect.height / 2)}px`;
        logsBtn.style.left = `${Math.round(rect.left - 48)}px`;
        logsBtn.style.right = 'auto';
        logsBtn.style.transform = 'translateY(-50%)';
        logsBtn.style.margin = '0';
    }

    bindLogsDrawer() {
        this.injectBottomBarStyles();
        const settingsBtn = document.querySelector('.settings-btn');
        if (!settingsBtn) return;

        let logsBtn = document.getElementById('instance-logs-btn');
        if (!logsBtn) {
            logsBtn = document.createElement('button');
            logsBtn.id = 'instance-logs-btn';
            logsBtn.type = 'button';
            logsBtn.className = 'logs-btn';
            logsBtn.title = 'Ver logs de la instancia';
            logsBtn.setAttribute('aria-label', 'Ver logs de la instancia');
            logsBtn.innerHTML = `
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="16" rx="2"></rect>
                    <path d="M7 9l3 3-3 3"></path>
                    <path d="M12 15h5"></path>
                </svg>
            `;
            document.body.appendChild(logsBtn);
        }

        let drawer = document.getElementById('instance-logs-drawer');
        if (!drawer) {
            drawer = document.createElement('aside');
            drawer.id = 'instance-logs-drawer';
            drawer.className = 'instance-logs-drawer';
            drawer.innerHTML = `
                <div class="instance-logs-header">
                    <span id="instance-logs-title">Logs de instancia</span>
                    <div class="instance-logs-actions">
                        <button type="button" id="instance-logs-clear" class="instance-logs-clear" title="Limpiar logs">Limpiar</button>
                        <button type="button" id="instance-logs-close" class="instance-logs-close" title="Cerrar logs">→</button>
                    </div>
                </div>
                <pre id="instance-logs-body" class="instance-logs-body"></pre>
            `;
            document.body.appendChild(drawer);
        }

        this.positionLogsButtonNextToSettings();

        if (this.logsUiBound) return;
        this.logsUiBound = true;

        const syncPos = () => this.positionLogsButtonNextToSettings();
        window.addEventListener('resize', syncPos);
        if (typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(syncPos);
            ro.observe(document.body);
            ro.observe(settingsBtn);
        }
        const logsCloseBtn = drawer.querySelector('#instance-logs-close');
        if (logsCloseBtn && !logsCloseBtn.dataset.bound) {
            logsCloseBtn.dataset.bound = '1';
            logsCloseBtn.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation?.();
                drawer.classList.remove('is-open');
            });
        }
        

        logsBtn.addEventListener('click', e => {
            e.stopPropagation();
            drawer.classList.toggle('is-open');
            const body = document.getElementById('instance-logs-body');
            if (body) body.scrollTop = body.scrollHeight;
        });

        drawer.querySelector('#instance-logs-close')?.addEventListener('click', () => {
            drawer.classList.remove('is-open');
        });

        drawer.querySelector('#instance-logs-clear')?.addEventListener('click', () => {
            this.launchLogs = [];
            this.recentLogKeys.clear();
            const body = document.getElementById('instance-logs-body');
            if (body) body.textContent = '';
            
        });
    }

    formatEta(seconds) {
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) return '';
        const s = Math.round(seconds);
        if (s < 60) return `~${s}s`;
        const m = Math.floor(s / 60);
        const rem = s % 60;
        return `~${m}m ${rem}s`;
    }

    bindProgressResize() {
        if (this.progressResizeBound) return;
        this.progressResizeBound = true;
        window.addEventListener('resize', () => {
            const wrap = document.getElementById('launch-progress-wrap');
            if (wrap && wrap.style.display !== 'none') {
                this.positionLaunchProgress(wrap);
            }
            this.positionLogsButtonNextToSettings();
        });
    }

    positionLaunchProgress(wrap) {
        if (!wrap) return;
        const anchor = document.querySelector('.play-controls') || document.querySelector('.play-instance');
        wrap.style.position = 'fixed';
        wrap.style.bottom = 'auto';
        wrap.style.transform = 'translateX(-50%)';
        wrap.style.zIndex = '999';
        wrap.style.width = '460px';
        wrap.style.maxWidth = 'calc(100vw - 32px)';

        if (anchor) {
            const rect = anchor.getBoundingClientRect();
            const wrapHeight = wrap.offsetHeight || 72;
            const centerX = rect.left + rect.width / 2;
            const topY = Math.max(12, rect.top - wrapHeight - 12);
            wrap.style.left = `${centerX}px`;
            wrap.style.top = `${topY}px`;
        } else {
            wrap.style.left = '50%';
            wrap.style.top = '24px';
        }
    }

    showLeftToast(message, type = 'warn') {
        const text = String(message || '').trim();
        if (!text) return;

        let container = document.getElementById('launcher-toast-container-left');
        if (!container) {
            container = document.createElement('div');
            container.id = 'launcher-toast-container-left';
            container.style.cssText = [
                'position:fixed',
                'left:18px',
                'bottom:24px',
                'z-index:2147483647',
                'display:flex',
                'flex-direction:column',
                'gap:10px',
                'max-width:360px',
                'pointer-events:none'
            ].join(';');
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        const borderColor = type === 'error' ? '#ef4444' : '#f59e0b';
        toast.style.cssText = [
            'background:rgba(17,24,39,0.96)',
            'color:#f9fafb',
            `border-left:4px solid ${borderColor}`,
            'border-radius:10px',
            'padding:12px 14px',
            'box-shadow:0 12px 30px rgba(0,0,0,0.45)',
            'font-size:13px',
            'line-height:1.35',
            'opacity:0',
            'transform:translateX(-16px)',
            'transition:opacity 0.2s ease,transform 0.2s ease'
        ].join(';');
        toast.innerHTML = `<strong style="display:block;margin-bottom:2px;">Administración</strong><span>${text}</span>`;
        container.appendChild(toast);

        requestAnimationFrame(() => {
            toast.style.opacity = '1';
            toast.style.transform = 'translateX(0)';
        });

        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transform = 'translateX(-16px)';
            setTimeout(() => toast.remove(), 240);
        }, 5500);
    }

    showPopup(message, type = 'warn') {
        if (!message) return;
        this.showLeftToast(message, type);
        try {
            if (typeof popup === 'function') {
                try {
                    new popup(message);
                    return;
                } catch {
                    popup(message);
                    return;
                }
            }
        } catch {}
        console.warn('[Popup]', message);
    }

    setLaunchProgress(visible, percent = 0, text = 'Preparando...', detailLine = '') {
        const wrap = document.getElementById('launch-progress-wrap');
        const bar = document.getElementById('launch-progress-bar');
        const pctEl = document.getElementById('launch-progress-percent');
        const labelEl = document.getElementById('launch-progress-label');
        if (!wrap) return;

        if (this.launchHideTimer) {
            clearTimeout(this.launchHideTimer);
            this.launchHideTimer = null;
        }

        wrap.style.display = visible ? 'block' : 'none';
        if (!visible) return;

        const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
        const now = performance.now();

        if (!this.progressTracker.startedAt) {
            this.progressTracker.startedAt = now;
            this.progressTracker.lastPct = clamped;
            this.progressTracker.lastTime = now;
        } else if (clamped > this.progressTracker.lastPct && now - this.progressTracker.lastTime > 250) {
            const dt = (now - this.progressTracker.lastTime) / 1000;
            const instSpeed = (clamped - this.progressTracker.lastPct) / dt;
            this.progressTracker.speedPctPerSec = this.progressTracker.speedPctPerSec
                ? (this.progressTracker.speedPctPerSec * 0.7 + instSpeed * 0.3)
                : instSpeed;
            this.progressTracker.lastPct = clamped;
            this.progressTracker.lastTime = now;
        }

        const eta = (clamped > 1 && clamped < 100 && this.progressTracker.speedPctPerSec > 0.05)
            ? this.formatEta((100 - clamped) / this.progressTracker.speedPctPerSec)
            : '';

        const remainingPct = Math.max(0, 100 - Math.round(clamped));
        const autoDetail = detailLine || (
            this.isLaunchingGame && clamped < 100
                ? `Falta ${remainingPct}%${eta ? ` · Restante ${eta}` : ''}`
                : ''
        );

        if (bar) bar.style.width = `${clamped}%`;
        if (pctEl) pctEl.textContent = `${Math.round(clamped)}%`;
        if (labelEl) {
            labelEl.style.whiteSpace = 'normal';
            labelEl.style.overflow = 'hidden';
            labelEl.style.display = '-webkit-box';
            labelEl.style.webkitLineClamp = '2';
            labelEl.style.webkitBoxOrient = 'vertical';
            labelEl.style.overflowWrap = 'anywhere';
            labelEl.style.lineHeight = '1.28';
            labelEl.innerHTML = autoDetail
                ? `<span>${text}</span><br><span style="opacity:0.78;font-size:11px;">${autoDetail}</span>`
                : `<span>${text}</span>`;
        }

        this.positionLaunchProgress(wrap);
        requestAnimationFrame(() => this.positionLaunchProgress(wrap));
    }

    resetLaunchState(instance, acc, hideBarDelayMs = 1200) {
        this.isLaunchingGame = false;
        this.isGameRunning = false;
        this.activeGameProcess = null;
        this.activeGameInstance = null;
        this.activeGamePlayer = null;
        this.activeGameDir = null;
        this.activeGameReported = false;
        this.stopLiveLogTail();
        this.progressTracker = { startedAt: 0, lastPct: 0, lastTime: 0, speedPctPerSec: 0 };
        this.syncPlayButtonLock(instance, acc);

        if (this.runningWatchTimer) {
            clearInterval(this.runningWatchTimer);
            this.runningWatchTimer = null;
        }
        if (this.launchFallbackTimer) {
            clearTimeout(this.launchFallbackTimer);
            this.launchFallbackTimer = null;
        }
        if (this.launchStallTimer) {
            clearTimeout(this.launchStallTimer);
            this.launchStallTimer = null;
        }
        if (this.launchHideTimer) {
            clearTimeout(this.launchHideTimer);
            this.launchHideTimer = null;
        }

        this.launchHideTimer = setTimeout(() => {
            if (!this.isLaunchingGame && !this.isGameRunning) this.setLaunchProgress(false);
        }, hideBarDelayMs);
    }

    normalizeKey(value) {
        return String(value || '').trim().toLowerCase();
    }

    parseBool(val) {
        if (typeof val === 'boolean') return val;
        if (typeof val === 'number') return val === 1;
        if (typeof val === 'string') {
            const s = val.trim().toLowerCase();
            return s === 'true' || s === '1' || s === 'yes' || s === 'on' || s === 'locked';
        }
        return false;
    }

    extractIgnoredList(instance) {
        const result = new Set();
        const sources = [
            instance?.ignored,
            instance?.status?.ignored,
            instance?.banned,
            instance?.status?.banned,
            instance?.bans,
            instance?.status?.bans,
            instance?.banned_players,
            instance?.bannedPlayers
        ];

        for (const src of sources) {
            if (Array.isArray(src)) {
                for (const item of src) {
                    if (typeof item === 'string') {
                        const k = this.normalizeKey(item);
                        if (k) result.add(k);
                    } else if (item && typeof item === 'object') {
                        const k = this.normalizeKey(item.name || item.username || item.player || item.nick || '');
                        if (k) result.add(k);
                    }
                }
            } else if (src && typeof src === 'object') {
                for (const [key, val] of Object.entries(src)) {
                    if (this.parseBool(val)) {
                        const k = this.normalizeKey(key);
                        if (k) result.add(k);
                    }
                }
            }
        }

        const usersMap = instance?.users || instance?.players;
        if (usersMap && typeof usersMap === 'object' && !Array.isArray(usersMap)) {
            for (const [key, val] of Object.entries(usersMap)) {
                if (val && typeof val === 'object' && (this.parseBool(val.banned) || this.parseBool(val.ignored))) {
                    const k = this.normalizeKey(val.name || val.username || key);
                    if (k) result.add(k);
                }
            }
        }

        return Array.from(result).sort();
    }

    isPlayerIgnored(instance, userName) {
        const target = this.normalizeKey(userName);
        if (!target) return false;
        return this.extractIgnoredList(instance).includes(target);
    }

    isInstanceBlockedFlag(instance) {
        return Boolean(
            this.parseBool(instance?.locked) ||
            this.parseBool(instance?.blocked) ||
            this.parseBool(instance?.disabled) ||
            this.parseBool(instance?.isLocked) ||
            this.parseBool(instance?.isBlocked) ||
            this.parseBool(instance?.status?.locked) ||
            this.parseBool(instance?.status?.blocked)
        );
    }

    isWhitelistEnabled(instance) {
        return Boolean(
            this.parseBool(instance?.whitelistActive) ||
            this.parseBool(instance?.whitelist_active) ||
            this.parseBool(instance?.whitelistEnabled) ||
            this.parseBool(instance?.status?.whitelistActive)
        );
    }

    extractWhitelist(instance) {
        const raw = instance?.whitelist || instance?.status?.whitelist || [];
        if (!Array.isArray(raw)) return [];
        return Array.from(new Set(
            raw
                .map(item => {
                    if (typeof item === 'string') return item;
                    if (item && typeof item === 'object') return item.name || item.username || item.player || '';
                    return '';
                })
                .map(v => this.normalizeKey(v))
                .filter(Boolean)
        )).sort();
    }

    clearKickState(playBtn = null) {
        this.kickLockedUntil = 0;
        this.lastHandledKickSig = '';
        this.lastKickReason = '';
        const btn = playBtn || document.querySelector('.play-btn');
        if (btn) delete btn.dataset.kickedLock;
    }

    resolvePlayButtonState(instance, auth = null) {
        const userName = this.getAccountName(auth);
        const banned = this.isPlayerIgnored(instance, userName);
        const adminBlocked = this.isInstanceBlockedFlag(instance);
        const whitelistBlocked = this.isWhitelistEnabled(instance) &&
            (!userName || !this.extractWhitelist(instance).includes(this.normalizeKey(userName)));

        if (banned) {
            this.clearKickState();
            return { locked: true, kind: 'banned', label: '🔒 Baneado', reason: 'Estás baneado de esta instancia.' };
        }
        if (adminBlocked || whitelistBlocked) {
            this.clearKickState();
            return {
                locked: true,
                kind: 'blocked',
                label: adminBlocked ? '🔒 Bloqueada' : '🔒 Restringida',
                reason: adminBlocked
                    ? 'Esta instancia está bloqueada por administración.'
                    : 'Esta instancia está bloqueada para tu cuenta.'
            };
        }

        const playBtn = document.querySelector('.play-btn');
        if (Date.now() < this.kickLockedUntil) {
            return {
                locked: true,
                kind: 'kicked',
                label: '🔒 Expulsado',
                reason: this.lastKickReason || 'Fuiste expulsado por la administración.'
            };
        }
        this.clearKickState(playBtn);

        if (this.isGameRunning) return { locked: false, kind: 'running', label: 'Parar', reason: '' };
        if (this.isLaunchingGame) return { locked: true, kind: 'launching', label: 'Iniciando...', reason: '' };

        const defaultText = playBtn?.dataset.defaultText || 'Jugar';
        return { locked: false, kind: 'ready', label: defaultText, reason: '' };
    }

    isInstanceLocked(instance, auth = null) {
        if (!instance) return false;
        const st = this.resolvePlayButtonState(instance, auth);
        return st.kind === 'banned' || st.kind === 'blocked';
    }

    getLockReason(instance, auth = null) {
        if (!instance) return '';
        const st = this.resolvePlayButtonState(instance, auth);
        return (st.kind === 'banned' || st.kind === 'blocked') ? st.reason : '';
    }

    setPlayButtonLabel(playBtn, text) {
        const span = playBtn.querySelector('span');
        if (span) {
            span.textContent = text;
        } else {
            playBtn.textContent = text;
        }
    }

    syncPlayButtonLock(instance, auth = null) {
        const playWrap = document.querySelector('.play-instance');
        const playBtn = document.querySelector('.play-btn');
        if (!playWrap || !playBtn) return;

        if (!playBtn.dataset.defaultText) {
            const initial = (playBtn.querySelector('span')?.textContent || playBtn.textContent || 'Jugar').trim();
            playBtn.dataset.defaultText = ['Jugar', 'Parar', 'Iniciando...', '🔒 Baneado', '🔒 Bloqueada', '🔒 Expulsado'].includes(initial)
                ? 'Jugar'
                : initial.replace(/^🔒\s*/, '');
        }

        const state = this.resolvePlayButtonState(instance, auth);
        playWrap.classList.toggle('is-locked', state.locked);
        playWrap.setAttribute('aria-disabled', state.locked ? 'true' : 'false');
        playBtn.classList.toggle('is-locked', state.locked);
        playBtn.classList.toggle('is-running', state.kind === 'running');
        playBtn.dataset.lockKind = state.kind;

        if (state.locked) {
            playBtn.disabled = true;
            playBtn.setAttribute('disabled', 'disabled');
        } else {
            playBtn.disabled = false;
            playBtn.removeAttribute('disabled');
        }
        this.setPlayButtonLabel(playBtn, state.label);
        this.positionLogsButtonNextToSettings();
    }

    async fetchLiveServerInstances() {
        let fetchedOk = false;
        let items = [];

        if (!this.liveInstancesDisabled) {
            try {
                const url = `${INSTANCES_LIVE_URL}?_t=${Date.now()}`;
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 3500);
                const res = await fetch(url, {
                    cache: 'no-store',
                    headers: { Accept: 'application/json' },
                    signal: controller.signal
                });
                clearTimeout(timer);
                if (res.status === 404) {
                    this.liveInstancesDisabled = true;
                } else if (res.ok) {
                    const rawText = await res.text();
                    const jsonMatch = rawText.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
                    const data = jsonMatch ? JSON.parse(jsonMatch[0]) : null;
                    if (Array.isArray(data)) {
                        items = data;
                        fetchedOk = true;
                    } else if (Array.isArray(data?.instances)) {
                        items = data.instances;
                        fetchedOk = true;
                    } else if (data?.instances && typeof data.instances === 'object') {
                        items = data.instances;
                        fetchedOk = true;
                    }
                }
            } catch {}
        }

        if (fetchedOk) return { items, fetchedOk: true };
        const fallback = await config.getInstanceList().catch(() => []);
        return { items: fallback, fetchedOk: false };
    }

    enforceLiveLockState(inst, auth, notifyOnChange = true) {
        this.applyServerNameUI(this.getServerName(inst));

        const state = this.resolvePlayButtonState(inst, auth);
        const isLockedNow = state.kind === 'banned' || state.kind === 'blocked';
        const lockReason = isLockedNow ? state.reason : '';
        const instKey = this.normalizeKey(this.getInstanceLabel(inst));
        const activeKey = this.normalizeKey(this.activeGameInstance);

        if (isLockedNow) {
            if ((this.isGameRunning || this.isLaunchingGame) && activeKey && activeKey === instKey) {
                this.disconnectActiveGame(lockReason, false);
            } else if (notifyOnChange && (lockReason !== this.lastGuardLockReason || !this.lastGuardLockedBool)) {
                this.showPopup(lockReason, 'warn');
            }
        }

        this.syncPlayButtonLock(inst, auth);

        if (isLockedNow !== this.lastGuardLockedBool) {
            const popupEl = document.querySelector('.instance-popup');
            if (popupEl && popupEl.style.display === 'flex') {
                this.renderInstancesPopup().catch(() => {});
            }
        }

        this.lastGuardLockedBool = isLockedNow;
        this.lastGuardLockReason = lockReason;
    }

    startStateGuardLoop() {
        if (this.guardTimer) clearInterval(this.guardTimer);

        const checkGuard = async () => {
            if (this.guardInFlight || this.isClosingLauncher) return;
            this.guardInFlight = true;
            try {
                const addForm = document.getElementById('add-instance-form');
                const codeInput = document.getElementById('instance-code-input');
                if (addForm && getComputedStyle(addForm).display !== 'none' && document.activeElement === codeInput) {
                    return;
                }
                const cfg = (await this.db.readData('configClient')) || {};
                const auth = await this.db.readData('accounts', cfg?.account_selected);
                const inst = this.currentInstanceObj;
                if (!inst) {
                    this.syncPlayButtonLock(null, auth);
                    return;
                }
                this.enforceLiveLockState(inst, auth, true);
            } catch {} finally {
                this.guardInFlight = false;
            }
        };

        checkGuard();
        this.guardTimer = setInterval(checkGuard, 1000);
    }

    bindRpcEvents() {
        if (this.rpcBound) return;
        this.rpcBound = true;

        window.addEventListener("focus", () => {
            if (this.isGameRunning && this.activeGameInstance) {
                this.sendRpc(this.activeGameInstance, 'playing');
            } else if (this.isLaunchingGame && this.activeGameInstance) {
                this.sendRpc(this.activeGameInstance, 'launching');
            } else if (this.currentInstanceObj) {
                this.sendRpc(this.currentInstanceObj, 'idle');
            } else {
                this.sendRpc(null);
            }

            if (
                this.musicPlayer.currentInstance &&
                !this.musicPlayer.runningInstances.has(this.musicPlayer.currentInstance) &&
                this.musicPlayer.audio.src &&
                this.musicPlayer.audio.paused &&
                !this.musicPlayer.audio.muted &&
                this.musicPlayer.audio.volume > 0.001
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

        const applySliderVolume = () => {
            const rawVal = Math.max(0, Math.min(1, parseFloat(slider.value || '0')));
            const activeLabel = this.getInstanceLabel(this.currentInstanceObj) || this.musicPlayer.currentInstance || 'default';
            const vol = this.musicPlayer.setVolume(activeLabel, rawVal);
            const muted = this.musicPlayer.isMutedVolume(rawVal);
            this.musicPlayer.audio.muted = muted;
            this.musicPlayer.audio.volume = muted ? 0 : rawVal;
            if (muted) this.musicPlayer.audio.pause();
            labelEl.textContent = `${Math.round(vol * 100)}%`;
        };

        slider.addEventListener('input', applySliderVolume);
        slider.addEventListener('change', applySliderVolume);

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
        const raw = (instance?.name || instance?.status?.nameServer || instance?.title || fallbackKey || '');
        const clean = String(raw).trim();
        return clean && !['undefined', 'null'].includes(clean.toLowerCase()) ? clean : '';
    }

    getInstanceFolderName(instance, label = '') {
        const raw = String(instance?.id || instance?.folder || instance?.slug || instance?.code || label || 'default').trim();
        return raw.replace(/[<>:"/\\|?*]+/g, '_').replace(/\s+/g, '_') || 'default';
    }

    normalizeLoader(instance, fallbackKey = '') {
        if (!instance || typeof instance !== 'object') {
            return {
                name: fallbackKey || 'Instancia',
                invite_code: '',
                minecraft_version: '1.8.9',
                loader_type: 'none',
                loader_version: '',
                ignored: [],
                whitelist: [],
                whitelistActive: false
            };
        }

        const resolvedName = this.getInstanceLabel(instance, fallbackKey) || 'Instancia';
        instance.name = resolvedName;
        instance.invite_code = String(instance.invite_code || '').trim();
        instance.ignored = this.extractIgnoredList(instance);
        instance.whitelist = this.extractWhitelist(instance);
        instance.whitelistActive = this.isWhitelistEnabled(instance);

        const src = instance.loader || instance.loadder || {};
        const type = String(src.loader_type || src.loadder_type || src.type || instance.loader_type || 'none').trim().toLowerCase();
        const version = String(src.loader_version || src.loadder_version || src.build || instance.loader_version || '').trim();

        const normalized = {
            minecraft_version: String(src.minecraft_version || instance.minecraft_version || '1.20.1').trim(),
            loader_type: type || 'none',
            loader_version: version
        };

        instance.loader = normalized;
        instance.loadder = normalized;
        return instance;
    }

    parseInstanceCollection(raw) {
        if (!raw) return [];
        if (Array.isArray(raw)) {
            return raw.filter(item => item && typeof item === 'object').map((item, idx) => this.normalizeLoader({ ...item }, `instancia-${idx + 1}`));
        }
        if (typeof raw === 'object') {
            return Object.entries(raw).filter(([, item]) => item && typeof item === 'object').map(([key, item]) => this.normalizeLoader({ ...item }, key));
        }
        return [];
    }

    async reconcileDeletedServerInstances(cfg, serverList, fetchSucceeded = true) {
        if (!fetchSucceeded) return false;

        const currentServerKeys = new Set(serverList.map(i => this.normalizeKey(this.getInstanceLabel(i))).filter(Boolean));
        let changed = false;
        const customList = this.parseInstanceCollection(cfg.custom_instances);

        if (this.lastServerInstanceKeys !== null) {
            const removedKeys = [];
            for (const prevKey of this.lastServerInstanceKeys) {
                if (!currentServerKeys.has(prevKey)) removedKeys.push(prevKey);
            }
            if (removedKeys.length) {
                const keptCustom = customList.filter(inst => {
                    const k = this.normalizeKey(this.getInstanceLabel(inst));
                    const wasFromServer = !inst.invite_code && removedKeys.includes(k);
                    if (wasFromServer) changed = true;
                    return !wasFromServer;
                });
                if (changed) cfg.custom_instances = keptCustom;

                for (const key of removedKeys) {
                    const stillCustom = (cfg.custom_instances || []).some(inst => this.normalizeKey(this.getInstanceLabel(inst)) === key);
                    if (!stillCustom) {
                        await this.removeLocalInstanceFolder(key);
                        this.appendLaunchLog('WARN', `Instancia eliminada en servidor: ${key}`);
                    }
                    if (this.activeGameInstance && this.normalizeKey(this.activeGameInstance) === key) {
                        this.disconnectActiveGame('La instancia fue eliminada del servidor.', false);
                    }
                }
            }
        }
        this.lastServerInstanceKeys = currentServerKeys;
        return changed;
    }

    async getAllInstances(configClient = null) {
        const cfg = configClient || (await this.db.readData('configClient')) || {};
        const hiddenKeys = new Set((cfg.hidden_instances || []).map(k => this.normalizeKey(k)));
        const { items: serverRaw, fetchedOk } = await this.fetchLiveServerInstances();
        const serverList = this.parseInstanceCollection(serverRaw);

        const removedChanged = await this.reconcileDeletedServerInstances(cfg, serverList, fetchedOk);
        const customList = this.parseInstanceCollection(cfg.custom_instances);

        const map = new Map();
        for (const inst of customList) {
            const key = this.normalizeKey(this.getInstanceLabel(inst));
            if (key && !hiddenKeys.has(key)) map.set(key, inst);
        }
        for (const inst of serverList) {
            const key = this.normalizeKey(this.getInstanceLabel(inst));
            if (!key || hiddenKeys.has(key)) continue;
            const prev = map.get(key) || {};
            map.set(key, this.normalizeLoader({
                ...prev,
                ...inst,
                invite_code: inst.invite_code || prev.invite_code || ''
            }, inst.name));
        }

        if (removedChanged) await this.db.updateData('configClient', cfg);
        return Array.from(map.values());
    }

    clearInstanceUI() {
        this.currentInstanceObj = null;
        this.applyServerNameUI('Sin instancia');
        const statusTextEl = document.querySelector('.server-status-text');
        const countEl = document.querySelector('.player-count');
        if (statusTextEl) statusTextEl.textContent = 'Apagado - 0 ms';
        if (countEl) countEl.textContent = '0';

        const iconEl = document.querySelector('.server-status-icon');
        if (iconEl) iconEl.src = 'assets/images/icon.png';

        const imgEl = document.getElementById('instance-bg-img');
        const vidEl = document.getElementById('instance-bg-video');
        if (vidEl) { vidEl.pause(); vidEl.removeAttribute('src'); vidEl.classList.remove('is-active'); }
        if (imgEl) { imgEl.removeAttribute('src'); imgEl.classList.remove('is-active'); }

        this.setLogsButtonVisibility(false);
        this.musicPlayer.stop();
        this.setLaunchProgress(false);
        this.syncMusicVolumeSlider(null, '', false);
        this.syncPlayButtonLock(null, null);
        this.sendRpc(null);
    }

    async removeLocalInstanceFolder(instanceName) {
        try {
            const baseApp = await appdata();
            const dataDir = process.platform == 'darwin' ? this.config.dataDirectory : `.${this.config.dataDirectory}`;
            const safeName = path.basename(String(instanceName || ''));
            if (!safeName) return;
            for (const dir of [path.join(baseApp, dataDir, 'instances', safeName), path.join(baseApp, dataDir, safeName)]) {
                if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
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
        const customKeys = new Set(this.parseInstanceCollection(cfg.custom_instances).map(i => this.normalizeKey(this.getInstanceLabel(i))));

        instancesListPopup.innerHTML = '';
        if (!freshList.length) {
            instancesListPopup.innerHTML = `<div class="empty-instances-msg">No hay instancias instaladas. Usa "+ Añadir instancia".</div>`;
            return;
        }

        for (const instance of freshList) {
            const label = this.getInstanceLabel(instance) || 'Instancia';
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

    async uninstallInstance(instanceName) {
        const targetKey = this.normalizeKey(instanceName);
        const configClient = (await this.db.readData('configClient')) || {};
        const customList = this.parseInstanceCollection(configClient.custom_instances);
        const targetObj = customList.find(i => this.normalizeKey(this.getInstanceLabel(i)) === targetKey) || this.currentInstanceObj;

        if ((this.isGameRunning || this.isLaunchingGame) && this.normalizeKey(this.activeGameInstance) === targetKey) {
            await this.disconnectActiveGame('Instancia desinstalada.', false);
        }

        configClient.custom_instances = customList.filter(i => this.normalizeKey(this.getInstanceLabel(i)) !== targetKey);
        const hidden = new Set((configClient.hidden_instances || []).map(k => this.normalizeKey(k)));
        hidden.add(targetKey);
        configClient.hidden_instances = Array.from(hidden);

        await this.removeLocalInstanceFolder(instanceName);
        const folderName = this.getInstanceFolderName(targetObj, instanceName);
        if (folderName && this.normalizeKey(folderName) !== targetKey) {
            await this.removeLocalInstanceFolder(folderName);
        }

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
            await this.activateInstance(fallback, configClient, true);
        } else {
            await this.db.updateData('configClient', configClient);
        }
        await this.renderInstancesPopup(configClient);
    }

    resolveMediaUrl(raw, instance, fallbackFolderFile = '') {
        const label = this.getInstanceLabel(instance);
        const enc = label ? encodeURIComponent(label) : '';
        const val = String(raw || '').trim();
        if (val) {
            if (/^https?:\/\//i.test(val) || val.startsWith('data:') || val.startsWith('file:')) return val;
            const clean = val.replace(/^\/+/, '');
            if (clean.startsWith('meme-client/')) return `${BACKEND_ORIGIN}/${clean}`;
            if (clean.startsWith('instances/')) return `${BACKEND_BASE}/${clean}`;
            if (enc) return `${INSTANCES_MEDIA_BASE}/${enc}/${clean}`;
        }
        if (enc && fallbackFolderFile) return `${INSTANCES_MEDIA_BASE}/${enc}/${fallbackFolderFile}`;
        return '';
    }

    withCacheBust(url, rev = '') {
        if (!url || !rev || /^data:|^blob:/i.test(url)) return url;
        const sep = url.includes('?') ? '&' : '?';
        return `${url}${sep}v=${encodeURIComponent(String(rev))}`;
    }

    applyInstanceLogo(instance, rev = '', forceReload = false) {
        const iconEl = document.querySelector('.server-status-icon');
        if (!iconEl || !instance) return;
        const fallbackIcon = 'assets/images/icon.png';
        const media = (typeof instance.media === 'object' && instance.media) || {};
        const rawLogo = media.logo || instance.logo || instance.icon || '';
        const resolved = this.resolveMediaUrl(rawLogo, instance, '');
        const cacheKey = rev || String(Date.now());
        const targetSrc = resolved ? this.withCacheBust(resolved, cacheKey) : fallbackIcon;

        iconEl.onerror = () => { iconEl.onerror = null; iconEl.src = fallbackIcon; };
        if (forceReload || iconEl.dataset.mediaBase !== resolved || iconEl.dataset.mediaRev !== cacheKey) {
            iconEl.dataset.mediaBase = resolved;
            iconEl.dataset.mediaRev = cacheKey;
            iconEl.src = targetSrc;
        }
    }

    applyInstanceBackground(instance, rev = '', forceReload = false) {
        const imgEl = document.getElementById('instance-bg-img');
        const vidEl = document.getElementById('instance-bg-video');
        if (!imgEl || !vidEl || !instance) return;

        const media = (typeof instance.media === 'object' && instance.media) || {};
        const mode = String(instance.bg_type || instance.backgroundType || media.type || '').toLowerCase();
        const rawVideo = media.bg_anim || instance.backgroundVideo || '';
        const videoUrl = mode === 'static' ? '' : this.resolveMediaUrl(rawVideo, instance, '');
        const cacheKey = rev || String(Date.now());

        vidEl.pause(); vidEl.onerror = null; vidEl.removeAttribute('src'); vidEl.load(); vidEl.classList.remove('is-active');

        if (videoUrl) {
            imgEl.classList.remove('is-active');
            imgEl.removeAttribute('src');
            const targetVid = this.withCacheBust(videoUrl, cacheKey);
            vidEl.onerror = () => {
                vidEl.pause(); vidEl.removeAttribute('src'); vidEl.classList.remove('is-active');
                this.applyStaticBackgroundOnly(imgEl, instance, media, cacheKey, true);
            };
            vidEl.src = targetVid;
            vidEl.classList.add('is-active');
            vidEl.play().catch(() => {});
            return;
        }
        this.applyStaticBackgroundOnly(imgEl, instance, media, cacheKey, forceReload);
    }

    applyStaticBackgroundOnly(imgEl, instance, media, rev = '', forceReload = false) {
        const rawBg = media.bg || instance.background || instance.banner || media.image || '';
        const primary = this.resolveMediaUrl(rawBg, instance, '');
        const candidates = [
            primary,
            this.resolveMediaUrl('', instance, 'bg.png'),
            this.resolveMediaUrl('', instance, 'bg.jpg'),
            this.resolveMediaUrl('', instance, 'bg.webp')
        ].filter((u, idx, arr) => u && arr.indexOf(u) === idx);

        if (!candidates.length) {
            imgEl.removeAttribute('src'); imgEl.classList.remove('is-active'); return;
        }
        const signature = `${candidates.join('|')}::${rev}`;
        if (!forceReload && imgEl.dataset.bgSig === signature && imgEl.classList.contains('is-active')) return;
        imgEl.dataset.bgSig = signature;

        let i = 0;
        const tryNext = () => {
            if (i >= candidates.length) {
                imgEl.removeAttribute('src'); imgEl.classList.remove('is-active'); return;
            }
            const nextUrl = this.withCacheBust(candidates[i++], rev);
            imgEl.onerror = tryNext;
            imgEl.onload = () => { imgEl.onerror = null; imgEl.classList.add('is-active'); };
            imgEl.src = nextUrl;
        };
        tryNext();
    }

    async activateInstance(instance, configClient = null, forceMediaReload = false) {
        if (!instance || typeof instance !== 'object') return;
        this.normalizeLoader(instance);
        this.currentInstanceObj = instance;
        const label = this.getInstanceLabel(instance) || 'Instancia';
        const cfg = configClient || (await this.db.readData('configClient')) || {};
        const auth = await this.db.readData('accounts', cfg?.account_selected);
        const rev = String(instance?.updated_at || instance?.revision || '');

        cfg.instance_selct = label;
        await this.db.updateData('configClient', cfg);

        const safeServerName = this.getServerName(instance, label);
        await setStatus({ nameServer: safeServerName, ip: instance.status?.ip || instance.ip || '', port: instance.status?.port || instance.port || 25565 });
        this.applyServerNameUI(safeServerName);

        this.bindLogsDrawer();
        this.setLogsButtonVisibility(true);
        const logsTitle = document.getElementById('instance-logs-title');
        if (logsTitle) logsTitle.textContent = `Logs · ${label}`;

        this.syncPlayButtonLock(instance, auth);
        this.applyInstanceBackground(instance, rev, forceMediaReload);
        this.applyInstanceLogo(instance, rev, forceMediaReload);
        this.syncMusicVolumeSlider(instance, label, false);
        await this.musicPlayer.selectInstance(instance, label, forceMediaReload);
        await this.news(instance);

        this.sendRpc(instance, this.isGameRunning ? 'playing' : 'idle');
        this.enforceLiveLockState(instance, auth, false);
    }

    startRealtimeSync() {
        if (this.syncTimer) clearInterval(this.syncTimer);

        const syncNow = async () => {
            if (this.syncInFlight || this.isClosingLauncher) return;
            this.syncInFlight = true;
            try {
                const addForm = document.getElementById('add-instance-form');
                const codeInput = document.getElementById('instance-code-input');
                if (addForm && getComputedStyle(addForm).display !== 'none' && document.activeElement === codeInput) return;

                const cfg = (await this.db.readData('configClient')) || {};
                const auth = await this.db.readData('accounts', cfg?.account_selected);
                const accountName = this.normalizeKey(this.getAccountName(auth));
                const list = await this.getAllInstances(cfg);

                if (!list.length) {
                    if (this.lastInstanceSnapshot !== 'EMPTY') {
                        this.lastInstanceSnapshot = 'EMPTY';
                        cfg.instance_selct = '';
                        await this.db.updateData('configClient', cfg);
                        this.clearInstanceUI();
                        await this.news({ news: [] });
                        const popupEl = document.querySelector('.instance-popup');
                        if (popupEl && popupEl.style.display === 'flex') await this.renderInstancesPopup(cfg);
                    }
                    return;
                }

                const currentKey = this.normalizeKey(cfg?.instance_selct);
                const activeInst = list.find(i => this.normalizeKey(this.getInstanceLabel(i)) === currentKey) || list[0];
                const snapshot = JSON.stringify({
                    account: accountName,
                    items: list.map(i => ({
                        name: this.getInstanceLabel(i),
                        serverName: this.getServerName(i),
                        locked: this.isInstanceBlockedFlag(i),
                        whitelistActive: this.isWhitelistEnabled(i),
                        whitelist: this.extractWhitelist(i),
                        ignored: this.extractIgnoredList(i),
                        music: i.music || {},
                        media: i.media || {},
                        loader: i.loader || {},
                        status: i.status || {},
                        news: i.news || [],
                        updated_at: i.updated_at || i.revision || ''
                    }))
                });

                if (snapshot !== this.lastInstanceSnapshot) {
                    const prevSnap = this.lastInstanceSnapshot;
                    this.lastInstanceSnapshot = snapshot;
                    const forceMedia = Boolean(prevSnap && prevSnap !== 'EMPTY');
                    await this.activateInstance(activeInst, cfg, forceMedia);
                    const popupEl = document.querySelector('.instance-popup');
                    if (popupEl && popupEl.style.display === 'flex') await this.renderInstancesPopup(cfg);
                } else {
                    this.currentInstanceObj = activeInst;
                    this.enforceLiveLockState(activeInst, auth, true);
                }
            } catch {} finally {
                this.syncInFlight = false;
            }
        };

        syncNow();
        this.syncTimer = setInterval(syncNow, 1500);
    }

    getdate(dateString) {
        const months = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
        const d = dateString ? new Date(dateString) : new Date();
        if (Number.isNaN(d.getTime())) return { day: '1', month: 'Enero' };
        return { day: String(d.getDate()), month: months[d.getMonth()] || 'Enero' };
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
                newsElement.innerHTML = `<div class="news-block"><div class="news-header"><img class="server-status-icon" src="assets/images/icon.png"><div class="header-text"><div class="title">No hay noticias disponibles actualmente.</div></div><div class="date"><div class="day">1</div><div class="month">Enero</div></div></div><div class="news-content"><div class="bbWrapper"><p>Podrás seguir todas las novedades relacionadas con el servidor aquí</p></div></div></div>`;
            } else {
                for (const News of news) {
                    const date = this.getdate(News.publish_date);
                    newsElement.innerHTML += `<div class="news-block"><div class="news-header"><img class="server-status-icon" src="assets/images/icon.png"><div class="header-text"><div class="title">${News.title || 'Anuncio'}</div></div><div class="date"><div class="day">${date.day}</div><div class="month">${date.month}</div></div></div><div class="news-content"><div class="bbWrapper"><p>${String(News.content || '').replace(/\n/g, '</br>')}</p><p class="news-author">Autor - <span>${News.author || 'Admin'}</span></p></div></div></div>`;
                }
            }
        } else {
            newsElement.innerHTML = `<div class="news-block"><div class="news-header"><img class="server-status-icon" src="assets/images/icon.png"><div class="header-text"><div class="title">Error.</div></div><div class="date"><div class="day">1</div><div class="month">Enero</div></div></div><div class="news-content"><div class="bbWrapper"><p>No se puede contactar con el servidor de noticias.</br>Por favor verifique su configuración.</p></div></div></div>`;
        }
        this.socialLick();
    }

    socialLick() {
        document.querySelectorAll('.social-block').forEach(social => {
            social.addEventListener('click', e => {
                const url = e.currentTarget?.dataset?.url || e.target?.dataset?.url;
                if (shell && url) shell.openExternal(url);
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
            if (instancePopup) { instancePopup.style.display = 'flex'; instancePopup.style.pointerEvents = 'auto'; instancePopup.style.zIndex = '2147483640'; instancePopup.style.webkitAppRegion = 'no-drag'; }
            form.style.display = 'flex'; form.style.pointerEvents = 'auto'; form.style.position = 'relative'; form.style.zIndex = '2147483641'; form.style.webkitAppRegion = 'no-drag';
            input.disabled = false; input.readOnly = false; input.tabIndex = 0; input.removeAttribute('disabled'); input.removeAttribute('readonly');
            if (msgEl) msgEl.textContent = '';
            setTimeout(() => { window.focus(); input.focus(); }, 30);
        };

        input.addEventListener('mousedown', e => { e.stopPropagation(); input.disabled = false; input.readOnly = false; });
        input.addEventListener('keydown', e => e.stopPropagation());
        openBtn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); openForm(); });
        quickCodeBtn?.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); openForm(); });
        cancelBtn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); form.style.display = 'none'; input.value = ''; if (msgEl) msgEl.textContent = ''; });

        confirmBtn.addEventListener('click', async e => {
            e.preventDefault(); e.stopPropagation();
            const code = input.value.trim().toUpperCase();
            if (!code) { if (msgEl) msgEl.textContent = 'Escribe un código.'; input.focus(); return; }
            if (msgEl) msgEl.textContent = 'Validando...';
            try {
                const res = await fetch(JOIN_INSTANCE_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
                const data = await res.json();
                if (!res.ok || !data.ok || !data.instance) { if (msgEl) msgEl.textContent = data.error || 'Código inválido.'; return; }

                const normalizedInst = this.normalizeLoader(data.instance, code);
                const label = this.getInstanceLabel(normalizedInst, code);
                const targetKey = this.normalizeKey(label);
                const configClient = (await this.db.readData('configClient')) || {};
                const hidden = new Set((configClient.hidden_instances || []).map(k => this.normalizeKey(k)));
                hidden.delete(targetKey);
                configClient.hidden_instances = Array.from(hidden);

                const list = this.parseInstanceCollection(configClient.custom_instances).filter(i => this.normalizeKey(this.getInstanceLabel(i)) !== targetKey);
                list.push(normalizedInst);
                configClient.custom_instances = list;

                await this.db.updateData('configClient', configClient);
                await this.activateInstance(normalizedInst, configClient, true);
                await this.renderInstancesPopup(configClient);
                if (instancePopup) instancePopup.style.display = 'none';
                form.style.display = 'none'; input.value = ''; if (msgEl) msgEl.textContent = '';
            } catch {
                if (msgEl) msgEl.textContent = 'Error de conexión con el servidor.';
            }
        });
    }

    async instancesSelect() {
        let configClient = (await this.db.readData('configClient')) || {};
        let auth = await this.db.readData('accounts', configClient?.account_selected);
        let instancesList = await this.getAllInstances(configClient);
        let activeInst = instancesList.find(i => this.normalizeKey(this.getInstanceLabel(i)) === this.normalizeKey(configClient?.instance_selct)) || null;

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
            if (!activeInst) activeInst = instancesList[0];
            await this.activateInstance(activeInst, configClient, false);
        }

        if (instancePopup && !this.popupEventsBound) {
            this.popupEventsBound = true;
            instancePopup.addEventListener('click', async e => {
                const removeBtn = e.target.closest('.remove-instance-btn');
                if (removeBtn) {
                    e.preventDefault(); e.stopPropagation();
                    const targetName = decodeURIComponent(removeBtn.dataset.removeId || '');
                    if (!targetName || !window.confirm(`¿Desinstalar la instancia "${targetName}"?`)) return;
                    await this.uninstallInstance(targetName);
                    return;
                }
                const item = e.target.closest('.instance-elements');
                if (!item) return;
                const configClientNow = (await this.db.readData('configClient')) || {};
                const newInstanceSelect = decodeURIComponent(item.dataset.instanceId || item.id || '');
                document.querySelector('.active-instance')?.classList.remove('active-instance');
                item.classList.add('active-instance');
                instancePopup.style.display = 'none';
                const freshList = await this.getAllInstances(configClientNow);
                const chosen = freshList.find(i => this.normalizeKey(this.getInstanceLabel(i)) === this.normalizeKey(newInstanceSelect));
                if (chosen) await this.activateInstance(chosen, configClientNow, true);
            });
        }

        if (selectArrow && instancePopup && !selectArrow.dataset.bound) {
            selectArrow.dataset.bound = '1';
            selectArrow.addEventListener('click', async e => {
                e.stopPropagation();
                if (instancePopup.style.display === 'flex') { instancePopup.style.display = 'none'; return; }
                await this.renderInstancesPopup();
                instancePopup.style.display = 'flex';
            });
        }

        if (instanceCloseBTN && instancePopup && !instanceCloseBTN.dataset.bound) {
            instanceCloseBTN.dataset.bound = '1';
            instanceCloseBTN.addEventListener('click', () => { instancePopup.style.display = 'none'; });
        }

        if (instanceBTN && !this.playBtnBound) {
            this.playBtnBound = true;
            instanceBTN.addEventListener('click', async () => {
                if (this.isLaunchingGame) return;
                if (this.isGameRunning) { await this.disconnectActiveGame('Juego detenido por el usuario.', false); return; }

                const cfgNow = (await this.db.readData('configClient')) || {};
                const authNow = await this.db.readData('accounts', cfgNow?.account_selected);
                const listNow = await this.getAllInstances(cfgNow);
                const instNow = listNow.find(i => this.normalizeKey(this.getInstanceLabel(i)) === this.normalizeKey(cfgNow?.instance_selct)) || listNow[0];
                if (!instNow) { this.showPopup('No hay instancias disponibles.', 'warn'); return; }

                const state = this.resolvePlayButtonState(instNow, authNow);
                if (state.locked) {
                    this.syncPlayButtonLock(instNow, authNow);
                    this.showPopup(state.reason || 'Instancia no disponible.', 'warn');
                    return;
                }
                await this.startGame(instNow, cfgNow, authNow);
            });
        }
        this.syncPlayButtonLock(activeInst, auth);
    }

    async postPresence(payload, useBeacon = false) {
        if (this.presenceDisabled) return;
        const body = JSON.stringify({
            ...payload,
            updated_at: Math.floor(Date.now() / 1000)
        });
        if (useBeacon && typeof navigator?.sendBeacon === 'function') {
            try {
                if (navigator.sendBeacon(PRESENCE_URL, new Blob([body], { type: 'application/json' }))) return;
            } catch {}
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1800);
        try {
            const res = await fetch(PRESENCE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
                keepalive: true,
                signal: controller.signal
            });
            if (res.status === 404) { this.presenceDisabled = true; if (this.presenceTimer) clearInterval(this.presenceTimer); }
        } catch {} finally {
            clearTimeout(timer);
        }
    }

    async reportInstanceMembership(player, instanceName, joined, useBeacon = false) {
        const cleanPlayer = String(player || '').trim();
        const cleanInstance = String(instanceName || '').trim();
        if (!cleanPlayer || !cleanInstance) return;
        await this.postPresence({
            player: cleanPlayer,
            instance: cleanInstance,
            status: joined ? 'playing' : 'offline',
            action: joined ? 'join' : 'leave',
            active: joined,
            in_game: joined
        }, useBeacon);
    }

    startPresenceHeartbeat() {
        if (this.presenceTimer) clearInterval(this.presenceTimer);
        const tick = async () => {
            if (this.presenceDisabled || this.isClosingLauncher) return;
            const playing = Boolean(this.isGameRunning || this.isLaunchingGame);
            const cfg = (await this.db?.readData('configClient').catch(() => null)) || {};
            const auth = await this.db?.readData('accounts', cfg?.account_selected).catch(() => null);
            const player = String(this.activeGamePlayer || this.getAccountName(auth) || '').trim();
            const inst = String(this.activeGameInstance || this.getInstanceLabel(this.currentInstanceObj) || cfg?.instance_selct || '').trim();
            if (!player || !inst) return;

            await this.postPresence({
                player,
                instance: inst,
                status: playing ? 'playing' : 'offline',
                action: playing ? 'heartbeat' : 'idle',
                active: playing,
                in_game: playing
            });
        };
        tick();
        this.presenceTimer = setInterval(tick, 5000);

        if (!this.unloadBound) {
            this.unloadBound = true;
            const flushOffline = () => {
                this.stopLiveLogTail();
                if (this.presenceTimer) clearInterval(this.presenceTimer);
                if (this.kickTimer) clearInterval(this.kickTimer);
                if (this.syncTimer) clearInterval(this.syncTimer);
                if (this.guardTimer) clearInterval(this.guardTimer);
                if (this.activeGamePlayer && this.activeGameInstance) {
                    this.reportInstanceMembership(this.activeGamePlayer, this.activeGameInstance, false, true);
                }
            };
            window.addEventListener('beforeunload', flushOffline);
            window.addEventListener('pagehide', flushOffline);
        }
    }

    async killMinecraftProcess(instance = null) {
        const proc = this.activeGameProcess;
        const pids = new Set();

        for (const candidate of [
            proc?.pid,
            proc?.process?.pid,
            proc?.child?.pid,
            proc?.spawned?.pid,
            proc?._process?.pid
        ]) {
            const n = Number(candidate);
            if (Number.isInteger(n) && n > 0) pids.add(n);
        }

        for (const p of [proc, proc?.process, proc?.child, proc?.spawned, proc?._process]) {
            try {
                if (p && typeof p.kill === 'function') p.kill('SIGKILL');
            } catch {}
        }

        for (const pid of pids) {
            try {
                if (process.platform === 'win32') {
                    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
                } else {
                    process.kill(-pid, 'SIGKILL');
                }
            } catch {}
        }

        if (process.platform === 'win32') {
            const targetInst = instance || this.currentInstanceObj;
            const label = this.getInstanceLabel(targetInst) || this.activeGameInstance || '';
            const folder = this.getInstanceFolderName(targetInst, label);
            const safePattern = String(folder || label || '')
                .replace(/'/g, "''")
                .replace(/[^a-zA-Z0-9._-]/g, '');

            if (safePattern) {
                try {
                    const psCmd = [
                        `$procs = Get-CimInstance Win32_Process -Filter "Name='java.exe' OR Name='javaw.exe'" | Where-Object { $_.CommandLine -like '*${safePattern}*' };`,
                        `foreach ($pr in $procs) { Stop-Process -Id $pr.ProcessId -Force -ErrorAction SilentlyContinue }`
                    ].join(' ');
                    execFileSync('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd], { stdio: 'ignore' });
                } catch {}
            }
        }
    }

    async disconnectActiveGame(reason = 'Desconectado por administración.', isAdminKick = true) {
        this.launchSessionId++;
        this.appendLaunchLog('WARN', `Deteniendo juego: ${reason}`);
        if (isAdminKick) {
            this.kickLockedUntil = Math.max(this.kickLockedUntil, Date.now() + 20000);
            const playBtn = document.querySelector('.play-btn');
            if (playBtn) playBtn.dataset.kickedLock = '1';
        }
        await this.killMinecraftProcess(this.currentInstanceObj);

        const prevInstance = this.activeGameInstance || this.getInstanceLabel(this.currentInstanceObj);
        const prevPlayer = this.activeGamePlayer;
        this.resetLaunchState(this.currentInstanceObj, null, 400);
        if (prevInstance) {
            this.musicPlayer.onGameEnd(prevInstance);
            if (prevPlayer) await this.reportInstanceMembership(prevPlayer, prevInstance, false);
        }
        setStatus?.({ nameServer: this.currentServerName || 'Servidor', status: 'disconnected' });
        this.applyServerNameUI(this.currentServerName);
        this.sendRpc(this.currentInstanceObj, 'idle');
        this.showPopup(reason, isAdminKick ? 'warn' : 'info');
    }

    startKickMonitor() {
        if (this.kickTimer) clearInterval(this.kickTimer);
        const check = async () => {
            if (this.kickDisabled || this.isClosingLauncher) return;
            try {
                const cfg = (await this.db.readData('configClient')) || {};
                const auth = await this.db.readData('accounts', cfg?.account_selected);
                const playerName = this.getAccountName(auth);
                const instanceName = this.activeGameInstance || this.getInstanceLabel(this.currentInstanceObj) || cfg?.instance_selct || '';
                const url = `${KICK_STATUS_URL}?player=${encodeURIComponent(playerName)}&instance=${encodeURIComponent(instanceName)}&_t=${Date.now()}`;
                const res = await fetch(url, { cache: 'no-store' });
                if (res.status === 404) { this.kickDisabled = true; if (this.kickTimer) clearInterval(this.kickTimer); return; }
                const data = await res.json();
                if (!data || data.ok === false) return;

                const isKicked = Boolean(data.kicked || data.active);
                if (!isKicked) {
                    this.clearKickState();
                    this.syncPlayButtonLock(this.currentInstanceObj, auth);
                    return;
                }
                if (this.isPlayerIgnored(this.currentInstanceObj, playerName) || this.isInstanceBlockedFlag(this.currentInstanceObj)) {
                    this.clearKickState();
                    this.syncPlayButtonLock(this.currentInstanceObj, auth);
                    return;
                }

                const targetPlayer = this.normalizeKey(data.player || '');
                if (targetPlayer && targetPlayer !== '*' && targetPlayer !== this.normalizeKey(playerName)) {
                    return;
                }

                const reason = String(data.reason || 'Has sido expulsado por la administración.').trim();
                const kickSig = `${String(data.kick_id ?? data.id ?? '')}::${targetPlayer}::${this.normalizeKey(data.instance || '')}::${reason}`;
                this.kickLockedUntil = Math.max(this.kickLockedUntil, Date.now() + 20000);
                const playBtn = document.querySelector('.play-btn');
                if (playBtn) playBtn.dataset.kickedLock = '1';
                this.syncPlayButtonLock(this.currentInstanceObj, auth);

                if (this.lastHandledKickSig !== kickSig || reason !== this.lastKickReason) {
                    this.lastHandledKickSig = kickSig;
                    this.lastKickReason = reason;
                    await this.disconnectActiveGame(reason, true);
                }
            } catch {}
        };
        check();
        this.kickTimer = setInterval(check, 2000);
    }

    normalizeRelPath(rawPath) {
        return String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\/+/, '').split('/').filter(p => p && p !== '.' && p !== '..').join('/');
    }

    async fetchRemoteInstanceFiles(instance, label) {
        const encLabel = encodeURIComponent(label);
        const code = encodeURIComponent(String(instance?.invite_code || '').trim());
        const embedded = [];
        if (Array.isArray(instance?.files)) embedded.push(...instance.files);
        if (instance?.files && typeof instance.files === 'object' && !Array.isArray(instance.files)) {
            for (const [folder, list] of Object.entries(instance.files)) {
                if (!Array.isArray(list)) continue;
                for (const item of list) embedded.push(typeof item === 'string' ? `${folder}/${item}` : { ...item, path: item.path || `${folder}/${item.name || item.file || ''}` });
            }
        }
        if (Array.isArray(instance?.mods)) {
            for (const item of instance.mods) embedded.push(typeof item === 'string' ? `mods/${item}` : { ...item, path: item.path || `mods/${item.name || item.file || ''}` });
        }
        if (embedded.length) return embedded;

        for (const url of [
            `${INSTANCE_FILES_URL}?instance=${encLabel}${code ? `&code=${code}` : ''}`,
            `${INSTANCES_MEDIA_BASE}/${encLabel}/files/manifest.json`,
            `${INSTANCES_MEDIA_BASE}/${encLabel}/manifest.json`
        ]) {
            try {
                const res = await fetch(url, { cache: 'no-store' });
                if (!res.ok) continue;
                const data = await res.json();
                if (Array.isArray(data)) return data;
                if (Array.isArray(data?.files)) return data.files;
                if (Array.isArray(data?.items)) return data.items;
            } catch {}
        }
        return [];
    }

    collectLocalFilesRecursive(rootDir, baseDir = rootDir, acc = []) {
        if (!fs.existsSync(rootDir)) return acc;
        for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
            const fullPath = path.join(rootDir, entry.name);
            if (entry.isDirectory()) this.collectLocalFilesRecursive(fullPath, baseDir, acc);
            else if (entry.isFile()) acc.push(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
        }
        return acc;
    }

    async syncInstanceFiles(instance, gameDir, serverName) {
        const label = this.getInstanceLabel(instance) || serverName;
        const encLabel = encodeURIComponent(label);
        const fileList = await this.fetchRemoteInstanceFiles(instance, label);
        if (!fileList.length) return;

        const syncedDirs = new Set(['config', 'mods', 'resourcepacks']);
        const expectedRelPaths = new Set();
        const queue = [];

        for (const entry of fileList) {
            if (typeof entry === 'object' && entry?.enabled === false) continue;
            const relPath = this.normalizeRelPath(typeof entry === 'string' ? entry : (entry?.path || entry?.relPath || entry?.file || entry?.name || ''));
            if (!relPath) continue;
            syncedDirs.add(relPath.split('/')[0]);
            expectedRelPaths.add(relPath);
            const fileUrl = typeof entry === 'object' && entry?.url ? String(entry.url) : `${INSTANCES_MEDIA_BASE}/${encLabel}/${relPath.split('/').map(encodeURIComponent).join('/')}`;
            queue.push({ relPath, fileUrl, expectedSize: Number(entry?.size) });
        }

        let completed = 0;
        let idx = 0;
        const worker = async () => {
            while (idx < queue.length) {
                const item = queue[idx++];
                const destPath = path.join(gameDir, ...item.relPath.split('/'));
                fs.mkdirSync(path.dirname(destPath), { recursive: true });
                try {
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), 10000);
                    const res = await fetch(item.fileUrl, { cache: 'default', signal: controller.signal });
                    clearTimeout(timer);
                    if (res.ok) {
                        const buf = Buffer.from(await res.arrayBuffer());
                        const needsWrite = !fs.existsSync(destPath) || fs.statSync(destPath).size !== buf.length || (Number.isFinite(item.expectedSize) && item.expectedSize > 0 && buf.length !== item.expectedSize);
                        if (needsWrite) fs.writeFileSync(destPath, buf);
                    }
                } catch {} finally {
                    completed++;
                    this.setLaunchProgress(true, 5 + (completed / queue.length) * 20, `Sincronizando ${label} (${completed}/${queue.length})`, item.relPath);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker));

        for (const folder of syncedDirs) {
            for (const rel of this.collectLocalFilesRecursive(path.join(gameDir, folder), gameDir)) {
                if (!expectedRelPaths.has(rel)) fs.rmSync(path.join(gameDir, ...rel.split('/')), { force: true });
            }
        }
        this.setLaunchProgress(true, 25, `Preparando ${serverName}...`, 'Archivos de instancia sincronizados');
    }

    async ensureEmbeddedJava17() {
        const baseApp = await appdata();
        const dataDir = process.platform === 'darwin' ? this.config.dataDirectory : `.${this.config.dataDirectory}`;
        const runtimesRoot = path.join(baseApp, dataDir, 'runtimes');
        const targetDir = path.join(runtimesRoot, 'java-17');
        const exeName = process.platform === 'win32' ? 'java.exe' : 'java';

        const findJavaExe = dir => {
            if (!fs.existsSync(dir)) return '';
            const direct = path.join(dir, 'bin', exeName);
            if (fs.existsSync(direct)) return direct;
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.isDirectory()) {
                    const nested = path.join(dir, entry.name, 'bin', exeName);
                    if (fs.existsSync(nested)) return nested;
                }
            }
            return '';
        };
        const existing = findJavaExe(targetDir);
        if (existing) return existing;
        if (this.javaPrepPromise) return this.javaPrepPromise;

        this.javaPrepPromise = (async () => {
            const osMap = { win32: 'windows', darwin: 'mac', linux: 'linux' };
            const archMap = { x64: 'x64', arm64: 'aarch64' };
            const osName = osMap[process.platform] || 'windows';
            const archName = archMap[process.arch] || 'x64';
            const metaRes = await fetch(`https://api.adoptium.net/v3/assets/latest/17/hotspot?architecture=${archName}&image_type=jdk&os=${osName}&vendor=eclipse`, { cache: 'no-store' });
            if (!metaRes.ok) throw new Error(`Adoptium API ${metaRes.status}`);
            const assets = await metaRes.json();
            const pkgUrl = assets?.[0]?.binary?.package?.link;
            if (!pkgUrl) throw new Error('Sin paquete Java 17');

            fs.mkdirSync(runtimesRoot, { recursive: true });
            const ext = pkgUrl.endsWith('.tar.gz') ? '.tar.gz' : '.zip';
            const archivePath = path.join(runtimesRoot, `java17${ext}`);
            const tempExtractDir = path.join(runtimesRoot, `_tmp_java17_${Date.now()}`);
            const dlRes = await fetch(pkgUrl);
            if (!dlRes.ok) throw new Error(`Descarga Java 17 ${dlRes.status}`);
            fs.writeFileSync(archivePath, Buffer.from(await dlRes.arrayBuffer()));
            fs.mkdirSync(tempExtractDir, { recursive: true });

            if (process.platform === 'win32') {
                execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -Path "${archivePath}" -DestinationPath "${tempExtractDir}" -Force`], { stdio: 'ignore' });
            } else {
                execFileSync('tar', ['-xf', archivePath, '-C', tempExtractDir], { stdio: 'ignore' });
            }
            if (!findJavaExe(tempExtractDir)) throw new Error('bin/java no encontrado');
            if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
            fs.renameSync(tempExtractDir, targetDir);
            try { fs.rmSync(archivePath, { force: true }); } catch {}
            return findJavaExe(targetDir);
        })();

        try { return await this.javaPrepPromise; } finally { this.javaPrepPromise = null; }
    }

    async startGame(instance, configClient = null, auth = null) {
        const cfg = configClient || (await this.db.readData('configClient')) || {};
        const acc = auth || (await this.db.readData('accounts', cfg?.account_selected));
        const playerName = this.getAccountName(acc);
        if (!acc || !playerName) { this.showPopup('Selecciona una cuenta antes de jugar.', 'warn'); return; }

        const label = this.cleanName(this.getInstanceLabel(instance), 'Instancia');
        this.normalizeLoader(instance, label);
        this.currentInstanceObj = instance;

        const state = this.resolvePlayButtonState(instance, acc);
        if (state.locked) {
            this.syncPlayButtonLock(instance, acc);
            this.showPopup(state.reason || 'Instancia no disponible.', 'warn');
            return;
        }

        const serverName = this.getServerName(instance, label);
        this.applyServerNameUI(serverName);
        const loader = instance.loader || {};
        const baseApp = await appdata();
        const dataDir = process.platform == 'darwin' ? this.config.dataDirectory : `.${this.config.dataDirectory}`;
        const gameDir = path.join(baseApp, dataDir, 'instances', this.getInstanceFolderName(instance, label));
        for (const sub of ['config', 'mods', 'resourcepacks', 'shaderpacks', 'saves', 'logs']) fs.mkdirSync(path.join(gameDir, sub), { recursive: true });

        const sessionId = ++this.launchSessionId;
        let sessionEnded = false;
        const isCurrentSession = () => sessionId === this.launchSessionId && !sessionEnded;

        this.isLaunchingGame = true;
        this.isGameRunning = false;
        this.activeGameReported = false;
        this.activeGameInstance = label;
        this.activeGamePlayer = playerName;
        this.activeGameDir = gameDir;
        this.syncPlayButtonLock(instance, acc);
        this.setLaunchProgress(true, 5, `Preparando ${serverName}...`, 'Sincronizando carpetas y archivos...');
        this.appendLaunchLog('INFO', `Iniciando instancia "${label}" (${loader.minecraft_version} / ${loader.loader_type}) como ${playerName}`);
        this.startLiveLogTail(gameDir);
        this.musicPlayer.onGameStart(label);
        this.sendRpc(label, 'launching');

        await this.syncInstanceFiles(instance, gameDir, serverName);
        if (!isCurrentSession()) return;

        let embeddedJava = '';
        try { embeddedJava = await this.ensureEmbeddedJava17(); } catch {}
        if (!isCurrentSession()) return;

        let gameSpawned = false;
        let lastPct = 27;

        const markRunning = () => {
            if (!isCurrentSession()) return;
            gameSpawned = true;
            this.isLaunchingGame = false;
            this.isGameRunning = true;
            this.syncPlayButtonLock(instance, acc);
            this.setLaunchProgress(false);
            this.sendRpc(label, 'playing');
            if (!this.activeGameReported) { this.activeGameReported = true; this.reportInstanceMembership(playerName, label, true); }
        };

        const markClosed = () => {
            if (!isCurrentSession()) return;
            sessionEnded = true;
            this.musicPlayer.onGameEnd(label);
            this.resetLaunchState(instance, acc, 400);
            this.reportInstanceMembership(playerName, label, false);
            this.sendRpc(instance, 'idle');
        };

        const handleFailure = (err, source = 'error') => {
            if (!isCurrentSession()) return;
            sessionEnded = true;
            const detail = typeof err === 'string' ? err : (err?.message || err?.error || 'error desconocido');
            this.appendLaunchLog(source.toUpperCase(), detail);
            document.getElementById('instance-logs-drawer')?.classList.add('is-open');
            this.setLaunchProgress(true, lastPct, `Error al iniciar (${source})`, detail);
            this.musicPlayer.onGameEnd(label);
            this.resetLaunchState(instance, acc, 4500);
            this.reportInstanceMembership(playerName, label, false);
            this.sendRpc(instance, 'idle');
            this.showPopup(`Error al iniciar ${serverName}: ${detail}`, 'error');
        };

        try {
            const launcher = new Launch();
            const rawLoaderType = String(loader.loader_type || 'none').trim().toLowerCase();
            const mcVersion = String(loader.minecraft_version || '1.20.1').trim() || '1.20.1';
            const rawBuild = String(loader.loader_version || '').trim();
            const isForgeLike = rawLoaderType === 'forge' || rawLoaderType === 'neoforge';
            const isFabricLike = rawLoaderType === 'fabric' || rawLoaderType === 'quilt';
            const hasValidBuild = rawBuild && !['none', 'null', 'undefined', 'latest', 'recommended'].includes(rawBuild.toLowerCase());
            const normalizedBuild = hasValidBuild ? (isForgeLike && !rawBuild.startsWith(`${mcVersion}-`) ? `${mcVersion}-${rawBuild}` : rawBuild) : '';

            if (isForgeLike && !normalizedBuild) {
                handleFailure(`Falta loader_version para ${mcVersion}.`, 'loader');
                return;
            }

            const memMin = cfg?.java_config?.java_memory?.min || cfg?.launcher_config?.memory?.min || 1;
            const memMax = cfg?.java_config?.java_memory?.max || cfg?.launcher_config?.memory?.max || 2;
            const opts = {
                authenticator: { ...acc, name: playerName, uuid: String(acc?.uuid || acc?.id || '00000000000000000000000000000000'), access_token: String(acc?.access_token || acc?.token || '0'), meta: { type: String(acc?.meta?.type || 'mojang'), demo: Boolean(acc?.meta?.demo) } },
                timeout: 15000,
                path: gameDir,
                version: mcVersion,
                detached: false,
                ...(embeddedJava ? { javaPath: embeddedJava, java_path: embeddedJava } : {}),
                memory: { min: `${memMin}G`, max: `${memMax}G` },
                ...((isForgeLike || isFabricLike) ? { loader: { type: rawLoaderType, ...(normalizedBuild ? { build: normalizedBuild } : {}), enable: true } } : {})
            };

            launcher.on('debug', e => { if (isCurrentSession()) { this.appendLaunchLog('DEBUG', e); if (/launching|minecraft|forge|fabric|modlauncher/i.test(String(e || '')) && this.isLaunchingGame) markRunning(); } });
            launcher.on('progress', (progress, size, element) => {
                if (!isCurrentSession()) return;
                const pct = Number(size) > 0 ? (Number(progress) / Number(size)) * 100 : Number(progress);
                lastPct = Math.max(25, Math.min(100, pct));
                this.setLaunchProgress(true, lastPct, `Cargando ${String(element || 'archivos')}`, lastPct >= 100 ? 'Abriendo ventana...' : 'Preparando archivos');
            });
            launcher.on('data', d => { this.appendLaunchLog('GAME', d); markRunning(); });
            launcher.on('error', err => handleFailure(err, 'error'));
            launcher.on('close', (code, signal) => {
                this.appendLaunchLog('CLOSE', `code=${code ?? 'null'}, signal=${signal ?? 'none'}`);
                if (!gameSpawned && lastPct <= 25) { handleFailure(`Proceso cerrado antes de iniciar (code=${code ?? 'null'})`, 'close'); return; }
                markClosed();
            });

            if (embeddedJava) process.env.JAVA_HOME = path.dirname(path.dirname(embeddedJava));
            const child = await Promise.resolve(launcher.Launch(opts));
            if (!isCurrentSession()) return;
            this.activeGameProcess = child || launcher;
            if (child && typeof child.on === 'function') { child.on('spawn', markRunning); child.on('exit', markClosed); }
            this.launchFallbackTimer = setTimeout(() => { if (isCurrentSession() && this.isLaunchingGame && !this.isGameRunning) markRunning(); }, 3500);
        } catch (err) {
            handleFailure(err, 'catch');
        }
    }
}

export default Home;