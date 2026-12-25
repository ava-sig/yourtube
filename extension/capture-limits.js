// Shared by the popup and the extension service worker.
globalThis.YourTubeCaptureLimits = Object.freeze({
  choices: Object.freeze([5, 10, 20, 30]),
  defaultLimit: 5,
  maximum: 30,
  // Keep existing installations' smaller limits until the user changes them.
  normalize(value, fallback = 5) {
    const limit = Number(value);
    return Number.isInteger(limit) && limit >= 1 && limit <= 30 ? limit : fallback;
  }
});
