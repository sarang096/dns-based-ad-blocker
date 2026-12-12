/**
 * Runs at the very start of every page and frame (document_start).
 *
 * It only asks the background for this site's hiding rules. The background injects
 * the CSS with chrome.scripting.insertCSS, which works even on pages whose security
 * policy (CSP) forbids adding <style> tags. The generic rules for every site are
 * already added by Chrome itself (see lib/cosmetic.js).
 */
chrome.runtime.sendMessage({ type: 'cosmetic:get' }).catch(() => {
  // The extension was reloaded or the page is closing; nothing to do.
});
