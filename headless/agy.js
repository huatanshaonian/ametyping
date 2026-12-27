// What differs on Linux when the session is Antigravity CLI (agy) and not Claude Code.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findUnixBin, makeThreadOf } = require('./cli-bin');

const agyBin = (env) => findUnixBin('agy', env);
const threadOf = makeThreadOf('agy', true);
const execResumeArgs = (thread, model = '') => {
  const m = typeof model === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(model.trim()) ? model.trim() : '';
  return [...(m ? ['--model', m] : []), '--conversation', thread, '-p', '--dangerously-skip-permissions'];
};

// On headless Linux (systemd --user, no DISPLAY and no SSH_CONNECTION), agy tries GNOME Keyring instead of
// its file-based token store (~/.gemini/antigravity-cli/antigravity-oauth-token-unified) and prompts to log in.
const AGY_SSH_HINT = '127.0.0.1 0 127.0.0.1 22';
function hasFileToken(home = os.homedir()) {
  try {
    return fs.statSync(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified')).isFile();
  } catch { return false; }
}
function needsFileTokenHint(env = process.env, { platform = process.platform, home = os.homedir() } = {}) {
  const e = env || {};
  return platform === 'linux' && !e.SSH_CONNECTION && !e.DISPLAY && hasFileToken(home);
}

module.exports = { agyBin, bin: agyBin, threadOf, execResumeArgs, AGY_SSH_HINT, hasFileToken, needsFileTokenHint };
