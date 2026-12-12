/**
 * The filter lists the extension is built from. Each list becomes its own Chrome
 * ruleset (extension/rules/<id>.json), so the extension can switch them separately.
 * If you add a list here, also add its ruleset to extension/manifest.json.
 */
export const LISTS = [
  {
    id: 'ads',
    name: 'EasyList',
    file: 'filters/raw/easylist.txt',
    url: 'https://easylist.to/easylist/easylist.txt',
    homepage: 'https://easylist.to/',
  },
  {
    id: 'trackers',
    name: 'EasyPrivacy',
    file: 'filters/raw/easyprivacy.txt',
    url: 'https://easylist.to/easylist/easyprivacy.txt',
    homepage: 'https://easylist.to/',
  },
  {
    id: 'custom',
    name: 'Project custom list',
    file: 'filters/custom.txt',
    url: null, // maintained by hand in this repository
    homepage: null,
  },
];
