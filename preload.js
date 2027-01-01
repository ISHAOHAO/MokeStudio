'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

const api = {
  boot: () => invoke('app:boot'),

  updates: {
    check: () => invoke('updates:check'),
    download: () => invoke('updates:download'),
    install: (restart) => invoke('updates:install', restart),
    auto: (enabled) => invoke('updates:auto', enabled),
    cancelExit: () => invoke('updates:cancelExit'),
    releases: () => invoke('updates:releases'),
    onProgress: (callback) => { ipcRenderer.on('updates:progress', (_event, percent) => callback(percent)); },
    onExit: (callback) => { ipcRenderer.on('updates:exit', () => callback()); }
  },

  fonts: {
    glyphs: (fontFiles, codes) => invoke('fonts:glyphs', { fontFiles, codes }),
    import: () => invoke('fonts:import')
  },

  files: {
    open: (kind) => invoke('file:open', kind),
    save: (payload) => invoke('file:save', payload),
    write: (path, content) => invoke('file:write', { path, content }),
    savePages: (payload) => invoke('file:savePages', payload)
  },

  session: {
    load: () => invoke('session:load'),
    save: (data) => invoke('session:save', data)
  },

  serial: {
    list: () => invoke('serial:list')
  },

  machine: {
    state: () => invoke('machine:state'),
    connect: (payload) => invoke('machine:connect', payload),
    disconnect: () => invoke('machine:disconnect'),
    command: (text, timeout) => invoke('machine:command', { text, timeout }),
    realtime: (action) => invoke('machine:realtime', { action }),
    runJob: (lines, meta) => invoke('machine:runJob', { lines, meta }),
    pauseJob: () => invoke('machine:pauseJob'),
    resumeJob: () => invoke('machine:resumeJob'),
    stopJob: () => invoke('machine:stopJob'),
    getSettings: () => invoke('machine:getSettings')
  },

  window: {
    minimize: () => invoke('window:minimize'),
    toggleMaximize: () => invoke('window:toggleMaximize'),
    isMaximized: () => invoke('window:isMaximized'),
    close: () => invoke('window:close')
  },

  shell: {
    openPath: (target) => invoke('shell:openPath', target)
  },

  clipboard: {
    write: (text) => invoke('clipboard:write', text)
  },

  onMachineEvent: (callback) => {
    ipcRenderer.on('machine:event', (_event, data) => callback(data));
  },
  onWindowMaximized: (callback) => {
    ipcRenderer.on('window:maximized', (_event, value) => callback(value));
  }
};

contextBridge.exposeInMainWorld('moke', api);
