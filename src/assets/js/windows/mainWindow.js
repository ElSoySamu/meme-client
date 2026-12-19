/**
 * @author Luuxis
 * Luuxis License v1.0 (voir fichier LICENSE pour les détails en FR/EN)
 */

const { app, BrowserWindow, Menu, ipcMain } = require("electron");
const path = require("path");
const os = require("os");
const pkg = require("../../../../package.json");

// ========== Discord RPC ==========
const RPC = require("discord-rpc");
const clientId = "1583610581691277324"; // Tu ID de Discord App
const rpc = new RPC.Client({ transport: "ipc" });
let startTimestamp = new Date();
let rpcReady = false;

function setActivity(details, state, extra = {}) {
  if (!rpcReady) return;
  try {
    const res = rpc.setActivity({
      details,
      state,
      largeImageKey: "logomeme", // tu imagen en Discord Dev Portal
      largeImageText: "Meme Client",
      startTimestamp,
      instance: false,
      ...extra
    });
    if (res && typeof res.catch === "function") res.catch(() => {});
  } catch {}
}

RPC.register(clientId);
rpc.on("ready", () => {
  rpcReady = true;
  setActivity("En el panel principal", "Launcher hecho por @SebasOwO.YML");
});
rpc.login({ clientId }).catch(console.error);

// ========== Ventana principal ==========
let dev = process.env.DEV_TOOL === 'open';
let mainWindow = undefined;

function getWindow() {
  return mainWindow;
}

function destroyWindow() {
  if (!mainWindow) return;
  app.quit();
  mainWindow = undefined;
}

function createWindow() {
  destroyWindow();
  mainWindow = new BrowserWindow({
    title: pkg.productname || "Meme Client",
    width: 1280,
    height: 720,
    minWidth: 980,
    minHeight: 552,
    resizable: true,
    icon: `./src/assets/images/icon.${os.platform() === "win32" ? "ico" : "png"}`,
    frame: false,
    show: false,
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: true
    },
  });

  Menu.setApplicationMenu(null);
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(`${app.getAppPath()}/src/launcher.html`));

  mainWindow.once('ready-to-show', () => {
    if (mainWindow) {
      if (dev) mainWindow.webContents.openDevTools({ mode: 'detach' });
      mainWindow.show();
    }
  });

  // Escucha eventos del renderer (instancia iniciada/cerrada)
  ipcMain.on("update-rpc", (event, payload) => {
    if (!payload) {
      setActivity("En el panel principal", "Launcher hecho por @SebasOwO.YML");
      return;
    }

    if (typeof payload === "string") {
      const instanceName = payload.trim();
      if (instanceName) {
        setActivity(`Jugando: ${instanceName}`, "Launcher hecho por @SebasOwO.YML");
      } else {
        setActivity("En el panel principal", "Launcher hecho por @SebasOwO.YML");
      }
      return;
    }

    const instanceName = String(payload.instance || payload.instanceName || "").trim();
    const phase = payload.phase || "playing";
    if (!instanceName) {
      setActivity("En el panel principal", "Launcher hecho por @SebasOwO.YML");
      return;
    }

    if (phase === "launching") {
      setActivity(`Iniciando: ${instanceName}`, "Launcher hecho por @SebasOwO.YML");
    } else if (phase === "idle") {
      setActivity(`Viendo: ${instanceName}`, "En el panel principal");
    } else {
      startTimestamp = payload.startTimestamp ? new Date(payload.startTimestamp) : new Date();
      setActivity(`Jugando: ${instanceName}`, "Launcher hecho por @SebasOwO.YML");
    }
  });
}

module.exports = {
  getWindow,
  createWindow,
  destroyWindow,
};