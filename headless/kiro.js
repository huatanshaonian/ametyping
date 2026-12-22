// What differs on Linux when the session is Kiro CLI (kiro-cli) and not Claude Code.
'use strict';
const { findUnixBin, makeThreadOf } = require('./cli-bin');

const kiroBin = (env) => findUnixBin('kiro-cli', env);
const threadOf = makeThreadOf('kiro', true);
const execResumeArgs = (session, text, model = '') => {
  const m = typeof model === 'string' && model.trim().toLowerCase() !== 'auto' && /^[A-Za-z0-9._:/-]{1,120}$/.test(model.trim()) ? model.trim() : '';
  return ['chat', '--resume-id', session, ...(m ? ['--model', m] : []), '--no-interactive', '--trust-all-tools', String(text == null ? '' : text)];
};

module.exports = { kiroBin, bin: kiroBin, threadOf, execResumeArgs };
