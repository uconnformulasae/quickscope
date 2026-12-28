const { contextBridge, ipcRenderer } = require('electron');

// Asked for once, while the page is still loading: the backend's address and
// this launch's API token (see electron/main.cjs and backend/auth.py).
const backend = ipcRenderer.sendSync('quickscope:backend');

if (backend) {
  contextBridge.exposeInMainWorld('__QUICKSCOPE_BACKEND__', backend.url);
  if (backend.token) {
    contextBridge.exposeInMainWorld('__QUICKSCOPE_TOKEN__', backend.token);
  }
}
