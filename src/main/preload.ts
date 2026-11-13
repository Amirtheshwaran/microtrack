import { contextBridge, ipcRenderer } from 'electron';

// The only things the page can ask the main process to do.
contextBridge.exposeInMainWorld('microtrack', {
  listStores: () => ipcRenderer.invoke('stores:list'),
  getState: () => ipcRenderer.invoke('state:get'),
  addPurchase: (input: unknown) => ipcRenderer.invoke('purchase:add', input),
  removeItem: (id: string) => ipcRenderer.invoke('item:remove', id),
  runChecks: () => ipcRenderer.invoke('checks:run'),
  openItem: (id: string) => ipcRenderer.invoke('item:open', id),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (input: unknown) => ipcRenderer.invoke('settings:save', input),
  sendTestAlert: () => ipcRenderer.invoke('settings:test'),
  getAlertStatus: () => ipcRenderer.invoke('alerts:status'),
  onStateChanged: (callback: () => void) => {
    ipcRenderer.on('state:changed', () => callback());
  },
});
