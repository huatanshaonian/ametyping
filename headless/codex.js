// What differs on Linux when the session is Codex CLI and not Claude Code.
'use strict';
const { findUnixBin, makeThreadOf } = require('./cli-bin');

const codexBin = (env) => findUnixBin('codex', env);
const threadOf = makeThreadOf('codex', false);
const execResumeArgs = (thread, model = '') => {
  const m = typeof model === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(model.trim()) ? model.trim() : '';
  const ef = m ? /^(.+)-(low|medium|high|xhigh|max|ultra)$/i.exec(m) : null;
  const mArgs = !m ? [] : ef ? ['--model', ef[1], '-c', `model_reasoning_effort="${ef[2].toLowerCase()}"`] : ['--model', m];
  return ['exec', 'resume', '--skip-git-repo-check', ...mArgs, thread, '-'];
};

module.exports = { codexBin, threadOf, execResumeArgs };
