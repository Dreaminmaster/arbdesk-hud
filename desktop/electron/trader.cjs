const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('broker',{call:(action,data)=>ipcRenderer.invoke('orders:control',action,data)});
