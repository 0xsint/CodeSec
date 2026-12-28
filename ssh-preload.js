'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('sshApi', {
  profiles: call('ssh-profiles'), forget: call('ssh-forget'), pickKey: call('ssh-pick-key'),
  connect: call('ssh-connect'), disconnect: call('ssh-disconnect'), list: call('ssh-list'),
  openFolder: call('ssh-open-folder'), openFile: call('ssh-open-file'), sendProject: call('ssh-send-project'),
  upload: call('ssh-upload'), download: call('ssh-download'), mkdir: call('ssh-mkdir'), rename: call('ssh-rename'), remove: call('ssh-delete'),
  shell: call('ssh-shell'), shellWrite: call('ssh-shell-write'), shellResize: call('ssh-shell-resize'),
  onShellData: (fn) => ipcRenderer.on('ssh-shell-data', (_e, d) => fn(d)), onShellEnd: (fn) => ipcRenderer.on('ssh-shell-end', () => fn()),
  setupServer: call('ssh-setup-server'), serverReady: call('ssh-server-ready'),
  containers: call('ct-list'), enterContainer: call('ct-connect'), startDevContainer: call('ct-up'),
  drives: call('drive-list'), openDrive: call('drive-open'),
  theme: call('ui-theme'), onTheme: (fn) => ipcRenderer.on('ui-theme', (_e, t) => fn(t)),
  features: call('net-features'), openShare: call('net-share'), startRdp: call('net-rdp'),
  onProgress: (fn) => ipcRenderer.on('ssh-progress', (_e, p) => fn(p)),
});
