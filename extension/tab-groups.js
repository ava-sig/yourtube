// Only tabs created by YourTube are grouped. Existing browser tabs are never moved.
const YOURTUBE_TAB_GROUPS_KEY = 'yourtubeOwnedTabGroups';
const YOURTUBE_TAB_GROUP_STYLES = {
  acquisition: { title: 'YourTube · Acquisition', color: 'blue', collapsed: true },
  interactive: { title: 'YourTube · FCAC', color: 'purple', collapsed: false },
  connection: { title: 'YourTube · Connections', color: 'yellow', collapsed: false },
  viewing: { title: 'YourTube · Viewing', color: 'green', collapsed: false }
};
let yourtubeTabGroupQueue = Promise.resolve();

async function groupYourTubeTab(tab, kind) {
  const style = YOURTUBE_TAB_GROUP_STYLES[kind];
  if (!style || !Number.isInteger(tab?.id) || !Number.isInteger(tab?.windowId) || !chrome.tabs.group || !chrome.tabGroups) return;
  // Keep group references across extension reloads and validate them before reuse.
  const storage = chrome.storage.local;
  const key = `${tab.windowId}:${kind}`;
  const saved = storage ? (await storage.get(YOURTUBE_TAB_GROUPS_KEY))[YOURTUBE_TAB_GROUPS_KEY] || {} : {};
  let groupId = saved[key] ?? yourtubeTabGroupIds.get(key);
  if (Number.isInteger(groupId)) {
    try {
      const group = await chrome.tabGroups.get(groupId);
      if (group.windowId !== tab.windowId || group.title !== style.title) throw new Error('Group changed');
      await chrome.tabs.group({ tabIds: [tab.id], groupId });
      return;
    } catch { yourtubeTabGroupIds.delete(key); delete saved[key]; }
  }
  groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  await chrome.tabGroups.update(groupId, style);
  yourtubeTabGroupIds.set(key, groupId);
  if (storage) await storage.set({ [YOURTUBE_TAB_GROUPS_KEY]: { ...saved, [key]: groupId } });
}
const yourtubeTabGroupIds = new Map();

async function createYourTubeTab(properties, kind = 'acquisition') {
  const tab = await chrome.tabs.create(properties);
  // Serialize group creation so simultaneous captures share one group per window.
  const grouping = yourtubeTabGroupQueue.then(() => groupYourTubeTab(tab, kind));
  yourtubeTabGroupQueue = grouping.catch(error => console.warn('[YourTube tabs] Could not group owned tab:', error?.message || error));
  await yourtubeTabGroupQueue;
  return tab;
}
