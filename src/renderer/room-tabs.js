"use strict";

const tabsRoot = document.getElementById("tabs");
const roomPicker = document.getElementById("roomPicker");
const roomList = document.getElementById("roomList");
const roomSearch = document.getElementById("roomSearch");
const newTabButton = document.getElementById("newTabButton");
const pickerBackdrop = document.getElementById("pickerBackdrop");

let groupId = new URLSearchParams(window.location.search).get("groupId") || "";
let state = { tabs: [], rooms: [] };

function render() {
  tabsRoot.replaceChildren();
  for (const tab of state.tabs) {
    const tabElement = document.createElement("div");
    tabElement.className = `tab${tab.active ? " active" : ""}`;
    tabElement.title = tab.name;
    tabElement.draggable = true;
    const icon = document.createElement("span");
    icon.className = "tabIcon";
    if (tab.iconUrl) {
      const image = document.createElement("img");
      image.src = tab.iconUrl;
      image.alt = "";
      icon.appendChild(image);
    } else {
      icon.textContent = tab.name.slice(0, 1) || "房";
    }
    const name = document.createElement("span");
    name.className = "tabName";
    name.textContent = tab.name;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tabClose";
    close.title = "合并回工作台";
    close.textContent = "×";
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      window.roomTabs.action({ groupId, type: "closeTab", roomId: tab.roomId }).catch(() => {});
    });
    tabElement.addEventListener("dragstart", (event) => {
      const payload = JSON.stringify({ groupId, roomId: tab.roomId });
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(TAB_MOVE_DRAG_TYPE, payload);
    });
    tabElement.addEventListener("click", () => {
      window.roomTabs.action({ groupId, type: "activate", roomId: tab.roomId }).catch(() => {});
    });
    tabElement.append(icon, name, close);
    tabsRoot.appendChild(tabElement);
  }
  // 新标签页入口只有右侧的“+”按钮：文字按钮重复且占空间，保持标签条简洁。
}

function renderPicker() {
  const query = roomSearch.value.trim().toLowerCase();
  roomList.replaceChildren();
  const openIds = new Set(state.tabs.map((tab) => tab.roomId));
  const rooms = state.rooms.filter((room) =>
    !openIds.has(room.roomId) && (!query || room.name.toLowerCase().includes(query))
  );
  if (!rooms.length) {
    const empty = document.createElement("div");
    empty.className = "pickerEmpty";
    empty.textContent = query ? "没有匹配的房间" : "所有房间都已打开";
    roomList.appendChild(empty);
    return;
  }
  for (const room of rooms) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "pickerItem";
    item.textContent = room.name;
    item.addEventListener("click", () => {
      hidePicker();
      window.roomTabs.action({ groupId, type: "openRoom", roomId: room.roomId }).catch(() => {});
    });
    roomList.appendChild(item);
  }
}

// 面板开合同时通知主进程：展开时主进程临时加高标签条视图，面板才能完整显示
//（视图默认只有 36px 高，面板会被裁掉——这是实测修复过的缺陷）。
function notifyPicker(open) {
  window.roomTabs.action({ groupId, type: "picker", open }).catch(() => {});
}

function positionPicker(anchor) {
  const width = roomPicker.offsetWidth || 300;
  const anchorRect = anchor?.getBoundingClientRect?.();
  const requestedLeft = anchorRect ? Math.round(anchorRect.left) : 8;
  const maxLeft = Math.max(8, window.innerWidth - width - 8);
  roomPicker.style.left = `${Math.max(8, Math.min(requestedLeft, maxLeft))}px`;
}

function showPicker(anchor, { notify = true, focus = true } = {}) {
  roomPicker.hidden = false;
  pickerBackdrop.hidden = false;
  positionPicker(anchor);
  renderPicker();
  roomSearch.value = "";
  if (focus) roomSearch.focus();
  if (notify) notifyPicker(true);
}

function hidePicker({ notify = true } = {}) {
  if (roomPicker.hidden) return;
  roomPicker.hidden = true;
  pickerBackdrop.hidden = true;
  if (notify) notifyPicker(false);
}

function togglePicker(event) {
  if (roomPicker.hidden) showPicker(event?.currentTarget);
  else hidePicker();
}

roomSearch.addEventListener("input", renderPicker);
roomSearch.addEventListener("keydown", (event) => {
  if (event.key === "Escape") hidePicker();
});
pickerBackdrop.addEventListener("click", () => hidePicker());
newTabButton.addEventListener("click", (event) => {
  event.stopPropagation();
  togglePicker(event);
});
document.addEventListener("click", (event) => {
  if (roomPicker.hidden) return;
  if (roomPicker.contains(event.target) || newTabButton.contains(event.target)) return;
  hidePicker();
});

// 接收从工作台侧栏或其他独立窗口标签条拖过来的房间
const ROOM_ID_DRAG_TYPE = "application/x-zhibian-room-id";
const TAB_MOVE_DRAG_TYPE = "application/x-zhibian-room-tab-move";
const tabStripElement = document.getElementById("tabStrip");

function draggedPayload(event) {
  const types = [...(event.dataTransfer?.types || [])];
  if (types.includes(ROOM_ID_DRAG_TYPE)) {
    return { type: "dropRoom", roomId: event.dataTransfer.getData(ROOM_ID_DRAG_TYPE) };
  }
  if (types.includes(TAB_MOVE_DRAG_TYPE)) {
    let payload = null;
    try { payload = JSON.parse(event.dataTransfer.getData(TAB_MOVE_DRAG_TYPE)); } catch {}
    if (payload?.roomId && payload.groupId !== groupId) return { type: "moveTab", roomId: payload.roomId, fromGroupId: payload.groupId };
  }
  return null;
}

tabStripElement.addEventListener("dragover", (event) => {
  if (!event.dataTransfer || ![...event.dataTransfer.types].some((type) => [ROOM_ID_DRAG_TYPE, TAB_MOVE_DRAG_TYPE].includes(type))) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  tabStripElement.classList.add("dropTarget");
});

tabStripElement.addEventListener("dragleave", (event) => {
  if (event.target === tabStripElement && !tabStripElement.contains(event.relatedTarget)) tabStripElement.classList.remove("dropTarget");
});

tabStripElement.addEventListener("drop", (event) => {
  tabStripElement.classList.remove("dropTarget");
  const payload = draggedPayload(event);
  if (!payload) return;
  event.preventDefault();
  window.roomTabs.action({ groupId, type: payload.type, roomId: payload.roomId, fromGroupId: payload.fromGroupId }).catch(() => {});
});

window.roomTabs.onState((nextState) => {
  state = nextState || state;
  if (groupId && nextState.groupId !== groupId) return;
  render();
  // 与主进程的对开合状态保持一致（窗口失焦等场景由主进程统一收起）。
  const mainOpen = Boolean(state.pickerOpen);
  if (mainOpen && roomPicker.hidden) showPicker(null, { notify: false, focus: false });
  else if (!mainOpen && !roomPicker.hidden) hidePicker({ notify: false });
  if (!roomPicker.hidden) renderPicker();
});

window.roomTabs.ready(groupId).catch(() => {});
