// Minimal service worker — all logic lives in content.js and popup.js
chrome.runtime.onInstalled.addListener(() => {
  console.log('Track Zomato installed.');
});
