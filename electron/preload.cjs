/**
 * QuickScope — Electron preload
 *
 * Runs before the renderer scripts load. Exposes the backend URL (chosen by
 * main.js and passed via --quickscope-backend=...) as window.__QUICKSCOPE_BACKEND__,
 * and the path of a picked video file as window.quickscope.getPathForFile.
 */

const { contextBridge, webUtils } = require('electron');

const arg = process.argv.find((a) => a.startsWith('--quickscope-backend='));
const backendUrl = arg ? arg.slice('--quickscope-backend='.length) : null;

if (backendUrl) {
  contextBridge.exposeInMainWorld('__QUICKSCOPE_BACKEND__', backendUrl);
}

// A file input or drop in the renderer has no path of its own. webUtils reads
// the path the OS gave Electron, so the backend can stream that file in place.
contextBridge.exposeInMainWorld('quickscope', {
  getPathForFile(file) {
    try {
      const filePath = webUtils.getPathForFile(file);
      return typeof filePath === 'string' ? filePath : '';
    } catch {
      return '';
    }
  },
});
