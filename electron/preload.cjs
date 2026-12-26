const { contextBridge } = require('electron');

const arg = process.argv.find((a) => a.startsWith('--quickscope-backend='));
const backendUrl = arg ? arg.slice('--quickscope-backend='.length) : null;

if (backendUrl) {
  contextBridge.exposeInMainWorld('__QUICKSCOPE_BACKEND__', backendUrl);
}
