// The screens of the app, shared by the sidebar and the command palette.

/**
 * Menu in groups: every session at a glance, the work itself, what every session is told, what feeds the work (subscriptions, models, usage), then settings.
 * @type {[key: string, href: string, icon: IconName][][]}
 */
export const NAV = [
  [['master', '/master', 'master']],
  [
    ['files', '/files', 'folder'],
    ['routines', '/routines', 'clock'],
    ['agents', '/agents', 'code'],
    ['images', '/images', 'image'],
  ],
  [
    ['memory', '/memory', 'book'],
    ['skills', '/skills', 'skill'],
    ['mcp', '/mcp', 'plug'],
    ['prompts', '/prompts', 'prompt'],
  ],
  [
    ['accounts', '/accounts', 'users'],
    ['models', '/models', 'cpu'],
    ['usage', '/usage', 'chart'],
  ],
  [['settings', '/settings', 'settings']],
];
