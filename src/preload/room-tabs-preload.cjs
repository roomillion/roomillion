"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("roomTabs", {
  ready: (groupId) => ipcRenderer.invoke("roomTabs:ready", groupId),
  action: (payload) => ipcRenderer.invoke("roomTabs:action", payload),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("roomTabs:state", listener);
    return () => ipcRenderer.removeListener("roomTabs:state", listener);
  }
});
