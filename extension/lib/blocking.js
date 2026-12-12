/**
 * Network blocking. The rules themselves live in rules/*.json (generated from the
 * filter lists) and Chrome applies them; this module only switches them on and off.
 */

const RULESETS = ['ads', 'trackers', 'custom']; // must match manifest.json
const PAUSE_RULE_ID = 1;
// Higher than every rule generated from the lists (see tools/lib/to-dnr.mjs PRIORITY).
const PAUSE_PRIORITY = 100;

export async function applyBlockingState(settings) {
  // 1. Global on/off: enable or disable the rule lists.
  const enabledNow = new Set(await chrome.declarativeNetRequest.getEnabledRulesets());
  const enableRulesetIds = settings.enabled ? RULESETS.filter((id) => !enabledNow.has(id)) : [];
  const disableRulesetIds = settings.enabled ? [] : RULESETS.filter((id) => enabledNow.has(id));
  if (enableRulesetIds.length || disableRulesetIds.length) {
    await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds, disableRulesetIds });
  }

  // 2. Paused sites: one "dynamic" rule that allows every request made by pages
  //    of those sites (allowAllRequests on the top-level page).
  const addRules = settings.pausedSites.length
    ? [{
        id: PAUSE_RULE_ID,
        priority: PAUSE_PRIORITY,
        action: { type: 'allowAllRequests' },
        condition: { requestDomains: settings.pausedSites, resourceTypes: ['main_frame'] },
      }]
    : [];
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [PAUSE_RULE_ID], addRules });
}
