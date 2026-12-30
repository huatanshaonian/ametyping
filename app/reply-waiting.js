'use strict';
// Multi-paragraph structural detector for whether an agent's final reply is genuinely
// waiting for the user to respond / decide right now (zero-LLM, deterministic).
// Distinguishes:
//   - Immediate questions / decisions ("选方案 A 还是 B？", "你确认后我再开工") -> true
//   - Scheduled / background follow-ups ("19:38 我会核对并把方案带过来", "算完后拿来讨论") -> false
//   - Polite sign-offs ("有需要随时告诉我", "Let me know if you need anything else") -> false

const MAX_ANALYZE_CHARS = 4000;

// Tail self-driving / scheduled follow-up / waiting-on-background signals
const SELF_DRIVEN_TAIL_RE = new RegExp([
  '(?:\\b\\d{1,2}:\\d{2}\\s*(?:我会|我将|我再|再去|复查|核对|汇报|检查|回来|唤醒))',
  '(?:(?:已登记|已设|设置|挂了|挂着|继续等待|静候|静默等待)[^。！？\\n]{0,28}(?:定时器|巡检|唤醒|自动唤醒|后续事件|后台|算完|跑完|出结果|完成|恢复))',
  '(?:(?:等待唤醒|等待后续事件唤醒|等待主控验收|保持待审状态|等待后台任务))',
  '(?:(?:算完后|跑完后|完成后|结束后|空出来后|抢到卡就跑)[^。！？\\n]{0,24}(?:我会|我再|我拿|再告诉你|再汇报|统一|一并|带过来))',
  '(?:\\b(?:waiting for (?:background|job|build|tests|completion|wake)|will check back|i\'?ll (?:check|report|follow up|let you know) (?:once|when|after))\\b)',
].join('|'), 'i');

// Polite optional sign-offs that look like "tell me" but do NOT block on user reply
const POLITE_SIGNOFF_RE = new RegExp([
  '(?:(?:如果|若|要是)?(?:你|您)?(?:有|还|后续)?(?:需要|问题|疑问|想|想看|要改|要我)[^。！？\\n]{0,28}(?:的话)?[，,]?\\s*(?:随时|直接)?(?:告诉我|说一声|联系我|叫我|说即可|告诉我即可|即可)[。！!.\\s]*$)',
  '(?:(?:需要我(?:帮忙)?[^。！？\\n]{0,30}的话[，,]?\\s*(?:随时|直接)?(?:告诉我|说一声|即可)[。！!.\\s]*$))',
  '(?:(?:如有(?:其他)?(?:问题|需要|建议)[，,]?\\s*(?:请)?(?:随时)?(?:告诉我|说一声|告知)[。！!.\\s]*$))',
  '(?:\\b(?:let me know if you (?:need|have|want)|feel free to (?:ask|reach out)|if you(?:\'d| would) like me to [^?.!\\n]{0,48},?\\s*(?:just )?(?:let me know|tell me|say the word))[.!?\\s]*$)',
].join('|'), 'i');

// Deferred / future-conditioned markers inside a decision section or sentence
const DEFERRED_COND_RE = new RegExp([
  '(?:(?:算完|跑完|完成|结束|出结果|空出来|有空|恢复|空闲|就绪)(?:之)?(?:后|以前|前|时)[^。！？\\n]{0,16}(?:再|先不动|我拿|我会|来和你|与你|讨论|合并|实测|决定|确认))',
  '(?:(?:先不动|之后再|稍后再|届时再|后续再|等[^，。！？\\n]{1,18}(?:空出来|有空|算完|跑完|完成|恢复|空闲)(?:前|以前|后|时)?[^。！？\\n]{0,12}(?:先不动|再|做|讨论|实测|决定)))',
  '(?:\\b(?:once|after|when)\\s+[^.\\n]{1,36}(?:finish(?:es|ed)?|complete(?:s|d)?|free|ready|done)\\b)',
].join('|'), 'i');

// Heading introducing a section of user decisions / open questions
const DECISION_HEADING_RE = /^(?:#{1,4}\s*)?(?:\*{1,2})?(?:等你(?:决定|确认|拍板|选择|回复)|待(?:你|您)?(?:决定|确认|拍板|选择)|需要(?:你|您)(?:确认|拍板|决定|选择)|请(?:你|您)?确认|open questions?|decisions? needed|waiting for your (?:decision|input|confirmation)|questions? for you)(?:\*{1,2})?[\s:：]*$/i;

// Positive explicit signals asking the user to decide / confirm / reply now
const EXPLICIT_ASK_RE = new RegExp([
  '(?:(?:请|麻烦|请你|请您|劳烦)(?:你|您)?(?:确认|拍板|决定|选择|告诉我|回复|指示|审批|批复|核对并确认|点个头|定一下|选一下))',
  '(?:(?:等你|等您|等待你|等待您)(?:确认|拍板|决定|选择|回复|指示|审批|批复|点头|意见))',
  '(?:(?:你|您)?(?:确认|同意|拍板|点头|认可|看下没问题)后(?:我)?(?:再|就)(?:动手|开工|开始|改|修改|执行|提交|合并|推送|继续|推进))',
  '(?:(?:你|您)看(?:是|按|选|要|怎么|用哪|采用|现在是|可以吗|行不行|要不要))',
  '(?:(?:你|您)(?:觉得|倾向|希望|想)(?:按|选|用|要|采用|怎么|哪))',
  '(?:(?:是否|要不要|需不需要|能不能|可不可以)(?:现在|直接|顺便|按|继续|执行|修改|提交|合并|推送|开工|开启|加|改|删|保留|响|切|用))',
  '(?:(?:方案|选项)\\s*[A-Z1-3][^。！？\\n]{0,30}(?:还是|或)[^。！？\\n]{0,30}(?:方案|选项)\\s*[A-Z1-3])',
  '(?:(?:待你|需要你|需你)(?:确认|拍板|决定|选择|回复|提供|决定一下))',
  '(?:(?:顺便|顺带)?(?:确认|说)(?:一)?(?:下|声)[^。！？\\n]{0,24}(?:还是|要不要|是否|想))',
  '(?:\\b(?:please confirm|waiting for your (?:reply|confirmation|decision|approval|input)|let me know (?:which|whether|how you|what you)|should i (?:proceed|go ahead|continue|commit|merge|apply|start)|would you like me to|which (?:option|approach|one) do you prefer|do you want me to|confirm (?:to|before i) proceed)\\b)',
].join('|'), 'i');

// Direct question-sentence ending with ? / ？
const QUESTION_END_RE = /[?？]\s*[)）"”'’」』】]*$/;

// Strip fenced code blocks, inline code, URLs, markdown bold/italic wrappers, and blockquote lines
function cleanMarkdownForAnalysis(raw) {
  let s = String(raw || '').replace(/\r\n/g, '\n');
  if (s.length > MAX_ANALYZE_CHARS) s = s.slice(-MAX_ANALYZE_CHARS);
  // Remove fenced code blocks
  s = s.replace(/```[\s\S]*?```/g, '\n');
  // Remove inline code spans
  s = s.replace(/`[^`\n]+`/g, '');
  // Remove URLs (which often contain query-string ?)
  s = s.replace(/https?:\/\/\S+/gi, '');
  // Remove markdown links keeping display text
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  // Drop blockquote lines (often quoting user text or error output)
  const lines = s.split('\n').filter((l) => !/^\s*>/.test(l));
  return lines.join('\n').trim();
}

function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？!?])\s*|\n+/)
    .map((x) => x.replace(/^\s*(?:[-*•●◦]\s+|\d+[.)、]\s*)/, '').trim())
    .filter(Boolean);
}

function hasDirectQuestionOrAsk(text) {
  const sents = splitSentences(text);
  for (const sent of sents) {
    if (!sent || DECISION_HEADING_RE.test(sent) || POLITE_SIGNOFF_RE.test(sent)) continue;
    if (DEFERRED_COND_RE.test(sent) && !QUESTION_END_RE.test(sent)) continue;
    if (QUESTION_END_RE.test(sent)) {
      // Ignore bare punctuation or tiny noise like "?"
      if (sent.replace(/[?？\s()（）"”'’]/g, '').length >= 2) return true;
    }
    if (EXPLICIT_ASK_RE.test(sent) && !DEFERRED_COND_RE.test(sent)) {
      return true;
    }
  }
  return false;
}

/**
 * Inspect a structured multi-paragraph assistant reply to decide whether the agent
 * is genuinely waiting for the user to reply / confirm / decide right now.
 *
 * @param {string} rawText
 * @param {{ bgWaiting?: boolean }} [opts]
 * @returns {boolean}
 */
function isWaitingForUserReply(rawText, opts = {}) {
  if (opts && opts.bgWaiting === true) return false;
  const cleaned = cleanMarkdownForAnalysis(rawText);
  if (!cleaned) return false;

  const paragraphs = cleaned
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!paragraphs.length) return false;

  // 1. Check tail paragraph for strong self-driven / scheduled / waiting-on-bg continuation
  const tailPara = paragraphs[paragraphs.length - 1];
  const tailHasQuestion = hasDirectQuestionOrAsk(tailPara);
  if (!tailHasQuestion && SELF_DRIVEN_TAIL_RE.test(tailPara)) {
    return false;
  }

  // Strip trailing polite sign-off paragraphs before positive checks
  const effectiveParas = [...paragraphs];
  while (effectiveParas.length) {
    const last = effectiveParas[effectiveParas.length - 1];
    if (POLITE_SIGNOFF_RE.test(last) && !QUESTION_END_RE.test(last)) {
      effectiveParas.pop();
    } else {
      break;
    }
  }
  if (!effectiveParas.length) return false;

  // Re-check self-driven tail after stripping polite sign-off
  const effTail = effectiveParas[effectiveParas.length - 1];
  if (!hasDirectQuestionOrAsk(effTail) && SELF_DRIVEN_TAIL_RE.test(effTail)) {
    return false;
  }

  // 2. Inspect any explicit "等你决定 / 待你确认 / 需要你拍板" sections across all paragraphs
  const deferredSectionParaIdx = new Set();
  for (let pi = 0; pi < effectiveParas.length; pi++) {
    const lines = effectiveParas[pi].split('\n').map((l) => l.trim()).filter(Boolean);
    const headIdx = lines.findIndex((l) => DECISION_HEADING_RE.test(l));
    if (headIdx < 0) continue;

    // Collect list items in this paragraph (after heading) or the immediately following paragraph
    const items = [];
    let consumedNext = false;
    const collectFrom = (arr, start) => {
      for (let j = start; j < arr.length; j++) {
        const l = arr[j];
        if (/^#{1,4}\s+/.test(l)) break;
        if (/^(?:[-*•●◦]\s+|\d+[.)、]\s*)/.test(l)) {
          items.push(l.replace(/^(?:[-*•●◦]\s+|\d+[.)、]\s*)/, '').trim());
        } else if (items.length) {
          if (SELF_DRIVEN_TAIL_RE.test(l)) break;
          items[items.length - 1] += ' ' + l;
        } else {
          items.push(l);
        }
      }
    };
    collectFrom(lines, headIdx + 1);
    if (!items.length && pi + 1 < effectiveParas.length) {
      const nextLines = effectiveParas[pi + 1].split('\n').map((l) => l.trim()).filter(Boolean);
      if (nextLines.some((l) => /^(?:[-*•●◦]\s+|\d+[.)、]\s*)/.test(l))) {
        collectFrom(nextLines, 0);
        consumedNext = true;
      }
    }
    if (items.length > 0) {
      const hasImmediateItem = items.some((it) => {
        if (POLITE_SIGNOFF_RE.test(it)) return false;
        if (QUESTION_END_RE.test(it)) return true;
        if (DEFERRED_COND_RE.test(it)) return false;
        return true;
      });
      if (hasImmediateItem) return true;
      deferredSectionParaIdx.add(pi);
      if (consumedNext) deferredSectionParaIdx.add(pi + 1);
    }
  }

  // 3. Inspect the last 2 non-deferred paragraphs for direct questions or explicit confirmation/decision prompts
  const nonDeferred = effectiveParas.filter((_, idx) => !deferredSectionParaIdx.has(idx));
  if (!nonDeferred.length) return false;
  const tailWindow = nonDeferred.slice(-2).join('\n');
  if (hasDirectQuestionOrAsk(tailWindow)) return true;

  // 4. Also scan earlier action paragraphs (up to last 6 paragraphs) for explicit ask statements
  //    (handles cases where the agent asks a question mid-reply and adds a brief note at the end)
  const midWindow = nonDeferred.slice(-6, -2);
  for (const p of midWindow) {
    if (SELF_DRIVEN_TAIL_RE.test(p)) continue;
    if (hasDirectQuestionOrAsk(p)) return true;
  }

  return false;
}

module.exports = {
  isWaitingForUserReply,
  cleanMarkdownForAnalysis,
};
