const {contextBridge,ipcRenderer}=require('electron');

contextBridge.exposeInMainWorld('arbdeskDesktop',{
  openDataDir:()=>ipcRenderer.invoke('arbdesk:open-data-dir'),
  engineInfo:()=>ipcRenderer.invoke('arbdesk:engine-info'),
  saveCredentials:(payload)=>ipcRenderer.invoke('arbdesk:save-credentials',payload),
  loadCredentials:()=>ipcRenderer.invoke('arbdesk:load-credentials'),
  clearCredentials:()=>ipcRenderer.invoke('arbdesk:clear-credentials'),
  platform:process.platform,
  isMac:process.platform==='darwin',
});
