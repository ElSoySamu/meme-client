/**
 * @author Luuxis
 * Luuxis License v1.0 (voir fichier LICENSE pour les détails en FR/EN)
 */
import Login from './panels/login.js';
import Home from './panels/home.js';
import Settings from './panels/settings.js';

import { logger, config, changePanel, database, popup, setBackground, accountSelect, addAccount, pkg } from './utils.js';
const { AZauth, Microsoft, Mojang } = require('minecraft-java-core');

const { ipcRenderer } = require('electron');
const fs = require('fs');
const os = require('os');

class Launcher {
    async init() {
        this.initLog();
        console.log('Inicializando el lanzador...');
        this.shortcut();
        await setBackground();
        this.initFrame();
        this.config = await config.GetConfig().then(res => res).catch(err => ({ error: err }));
        if (this.config?.error) return this.errorConnect();
        this.db = new database();
        await this.initConfigClient();
        this.createPanels(Login, Home, Settings);
        await this.startLauncher();
    }

    initLog() {
        document.addEventListener('keydown', e => {
            if ((e.ctrlKey && e.shiftKey && e.keyCode === 73) || e.keyCode === 123) {
                ipcRenderer.send('main-window-dev-tools-close');
                ipcRenderer.send('main-window-dev-tools');
            }
        });
        new logger(pkg.name, '#7289da');
    }

    shortcut() {
        document.addEventListener('keydown', e => {
            if (e.ctrlKey && e.keyCode === 87) {
                ipcRenderer.send('main-window-close');
            }
        });
    }

    errorConnect() {
        new popup().openPopup({
            title: this.config.error.code || 'Error',
            content: this.config.error.message || 'No se pudo conectar con el servidor.',
            color: 'red',
            exit: true,
            options: true
        });
    }

    initFrame() {
        console.log('Inicializando marco...');
        const platform = os.platform() === 'darwin' ? 'darwin' : 'other';

        document.querySelector(`.${platform} .frame`)?.classList.toggle('hide');

        document.querySelector(`.${platform} .frame #minimize`)?.addEventListener('click', () => {
            ipcRenderer.send('main-window-minimize');
        });

        let maximized = false;
        const maximize = document.querySelector(`.${platform} .frame #maximize`);
        maximize?.addEventListener('click', () => {
            ipcRenderer.send('main-window-maximize');
            maximized = !maximized;
            maximize.classList.toggle('icon-maximize');
            maximize.classList.toggle('icon-restore-down');
        });

        document.querySelector(`.${platform} .frame #close`)?.addEventListener('click', () => {
            ipcRenderer.send('main-window-close');
        });
    }

    async initConfigClient() {
        console.log('Inicializando configuración del cliente...');
        const configClient = await this.db.readData('configClient');

        if (!configClient) {
            await this.db.createData('configClient', {
                account_selected: null,
                instance_selct: null,
                custom_instances: [],
                java_config: {
                    java_path: null,
                    java_memory: { min: 2, max: 4 }
                },
                game_config: {
                    screen_size: { width: 854, height: 480 }
                },
                launcher_config: {
                    download_multi: 5,
                    theme: 'dark',
                    closeLauncher: 'close-launcher',
                    intelEnabledMac: true,
                    memory: { min: 2, max: 4 }
                }
            });
        }
    }

    createPanels(...panels) {
        const panelsElem = document.querySelector('.panels');
        for (const PanelClass of panels) {
            console.log(`Inicializando ${PanelClass.name} Panel...`);
            const div = document.createElement('div');
            div.classList.add('panel', PanelClass.id);
            div.innerHTML = fs.readFileSync(`${__dirname}/panels/${PanelClass.id}.html`, 'utf8');
            panelsElem.appendChild(div);
            try {
                new PanelClass().init(this.config);
            } catch (err) {
                console.error(`[Panel ${PanelClass.name}] Error al iniciar:`, err);
            }
        }
    }

    async persistRefreshedAccount(account_ID, refreshed, fallbackType, account_selected, configClient) {
        const merged = {
            ...(refreshed && typeof refreshed === 'object' ? refreshed : {}),
            ID: account_ID,
            meta: {
                ...(refreshed?.meta && typeof refreshed.meta === 'object' ? refreshed.meta : {}),
                type: refreshed?.meta?.type || fallbackType
            }
        };
        await this.db.updateData('accounts', merged, account_ID);
        await addAccount?.(merged);
        if (account_ID === account_selected) {
            configClient.account_selected = account_ID;
            accountSelect?.(merged);
        }
    }

    async startLauncher() {
        let accounts = (await this.db.readAllData('accounts')) || [];
        let configClient = (await this.db.readData('configClient')) || {};
        let account_selected = configClient.account_selected ?? null;
        const popupRefresh = new popup();

        if (!accounts.length) {
            configClient.account_selected = null;
            await this.db.updateData('configClient', configClient);
            popupRefresh.closePopup?.();
            return changePanel('login');
        }

        for (const account of accounts) {
            const account_ID = account?.ID;
            const type = account?.meta?.type;

            if (!account_ID || account?.error) {
                if (account_ID) await this.db.deleteData('accounts', account_ID);
                continue;
            }

            if (type === 'Xbox') {
                console.log(`Tipo de cuenta: ${type} | Nombre de usuario: ${account.name}`);
                popupRefresh.openPopup?.({
                    title: 'Conexión',
                    content: `Actualizar tipo de cuenta: ${type} | Nombre de usuario: ${account.name}`,
                    color: 'var(--color)',
                    background: false
                });

                const refresh_accounts = await new Microsoft(this.config.client_id).refresh(account).catch(() => ({ error: true, errorMessage: 'Error de red' }));
                if (refresh_accounts?.error) {
                    await this.db.deleteData('accounts', account_ID);
                    if (account_ID === account_selected) {
                        configClient.account_selected = null;
                        await this.db.updateData('configClient', configClient);
                    }
                    console.error(`[Account] ${account.name}: ${refresh_accounts.errorMessage}`);
                    continue;
                }

                await this.persistRefreshedAccount(account_ID, refresh_accounts, 'Xbox', account_selected, configClient);
            } else if (type === 'AZauth') {
                console.log(`Account Type: ${type} | Username: ${account.name}`);
                popupRefresh.openPopup?.({
                    title: 'Conexión',
                    content: `Actualizando cuenta: ${type} | Usuario: ${account.name}`,
                    color: 'var(--color)',
                    background: false
                });

                const refresh_accounts = await new AZauth(this.config.online).verify(account).catch(() => ({ error: true, message: 'Error de red' }));
                if (refresh_accounts?.error) {
                    await this.db.deleteData('accounts', account_ID);
                    if (account_ID === account_selected) {
                        configClient.account_selected = null;
                        await this.db.updateData('configClient', configClient);
                    }
                    console.error(`[Account] ${account.name}: ${refresh_accounts.message}`);
                    continue;
                }

                await this.persistRefreshedAccount(account_ID, refresh_accounts, 'AZauth', account_selected, configClient);
            } else if (type === 'Mojang') {
                console.log(`Account Type: ${type} | Username: ${account.name}`);
                popupRefresh.openPopup?.({
                    title: 'Conexión',
                    content: `Actualizando cuenta: ${type} | Usuario: ${account.name}`,
                    color: 'var(--color)',
                    background: false
                });

                if (account?.meta?.online === false) {
                    const refresh_accounts = await Mojang.login(account.name).catch(() => account);
                    const offlineAccount = {
                        ...account,
                        ...(refresh_accounts && typeof refresh_accounts === 'object' ? refresh_accounts : {}),
                        meta: {
                            ...(account?.meta || {}),
                            ...(refresh_accounts?.meta || {}),
                            type: 'Mojang',
                            online: false
                        }
                    };
                    await this.persistRefreshedAccount(account_ID, offlineAccount, 'Mojang', account_selected, configClient);
                    continue;
                }

                const refresh_accounts = await Mojang.refresh(account).catch(() => ({ error: true, errorMessage: 'Error de red' }));
                if (refresh_accounts?.error) {
                    await this.db.deleteData('accounts', account_ID);
                    if (account_ID === account_selected) {
                        configClient.account_selected = null;
                        await this.db.updateData('configClient', configClient);
                    }
                    console.error(`[Account] ${account.name}: ${refresh_accounts.errorMessage}`);
                    continue;
                }

                await this.persistRefreshedAccount(account_ID, refresh_accounts, 'Mojang', account_selected, configClient);
            } else {
                console.error(`[Account] ${account.name}: Account Type Not Found`);
                await this.db.deleteData('accounts', account_ID);
                if (account_ID === account_selected) {
                    configClient.account_selected = null;
                    await this.db.updateData('configClient', configClient);
                }
            }
        }

        accounts = (await this.db.readAllData('accounts')) || [];
        configClient = (await this.db.readData('configClient')) || {};
        account_selected = configClient.account_selected ?? null;

        if (!accounts.length) {
            configClient.account_selected = null;
            await this.db.updateData('configClient', configClient);
            popupRefresh.closePopup?.();
            return changePanel('login');
        }

        if (!account_selected) {
            const firstAccount = accounts[0];
            if (firstAccount?.ID) {
                configClient.account_selected = firstAccount.ID;
                await this.db.updateData('configClient', configClient);
                accountSelect?.(firstAccount);
            }
        }

        popupRefresh.closePopup?.();
        changePanel('home');
    }
}

new Launcher().init();