// What differs on Linux when the session is Codex CLI and not Claude Code.
'use strict';
const { findUnixBin, makeThreadOf } = require('./cli-bin');
const { codexModelEffortArgs } = require('../app/cli-effort');

const codexBin = (env) => findUnixBin('codex', env);
const threadOf = makeThreadOf('codex', false);
const execResumeArgs = (thread, model = '', effort = '') => {
  const mArgs = codexModelEffortArgs(model, effort);
  return ['exec', 'resume', '--skip-git-repo-check', ...mArgs, thread, '-'];
};

module.exports = { codexBin, threadOf, execResumeArgs };
