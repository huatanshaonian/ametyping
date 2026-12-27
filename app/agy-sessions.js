// Antigravity (agy) session-to-PID registry (~/.ametyping/agy-sessions/<id>.json).
'use strict';
const { createSessionRegistry } = require('./session-registry');

const reg = createSessionRegistry({
  dirName: 'agy-sessions',
  prefix: 'agy',
  caseInsensitiveUuid: true,
  requireProvider: '',
  requireIdentity: false,
  requireCwdString: false,
});

function rememberAgyOnly(s, home) {
  if (s && s.provider && s.provider !== 'agy') return;
  return reg.remember(s, home);
}

module.exports = {
  save: rememberAgyOnly,
  remove: reg.remove,
  load: reg.load,
  remember: rememberAgyOnly,
  forget: reg.forget,
  list: reg.list,
};
