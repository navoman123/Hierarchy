/**
 * Secret scrubbing, do-not-save filtering and lesson preparation for project memory.
 */
import {
  DO_NOT_SAVE_RULES,
  MEMORY_LIMITS,
  MEMORY_SECRET_REDACTION,
} from '../contracts.js';

const REDACT = MEMORY_SECRET_REDACTION;

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;

const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi;

const BEARER_RE = /\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]{4,}/gi;
const BASIC_RE = /\b(Basic)(\s+)[A-Za-z0-9+/=]{6,}/gi;

const PROVIDER_TOKEN_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{6,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{6,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/g,
  /\bxox[a-zA-Z]-[A-Za-z0-9-]{6,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{12,}/g,
  /\bAIza[0-9A-Za-z_-]{10,}/g,
  /\bglpat-[A-Za-z0-9_-]{6,}/g,
];

// Key alternatives shared by JSON, .env, YAML, query and CLI assignment patterns.
const ASSIGN_KEY = [
  'x-api-key',
  'api[_-]?key',
  'apikey',
  'access[_-]?token',
  'auth[_-]?token',
  'refresh[_-]?token',
  'id[_-]?token',
  'token',
  'secret[_-]?key',
  'client[_-]?secret',
  'secret',
  'password',
  'passwd',
  'pwd',
  'private[_-]?key',
].join('|');

const QUOTED_JSON_RE = new RegExp(
  `(["'])(${ASSIGN_KEY})\\1(\\s*:\\s*)(["'])(?:(?!\\4).)*?\\4`,
  'gi',
);

const QUOTED_KEY_SCALAR_RE = new RegExp(
  `(["'])(${ASSIGN_KEY})\\1(\\s*:\\s*)([^\\s,;"'}\\]\\n]+)`,
  'gi',
);

const QUOTED_AUTH_RE = new RegExp(
  `(["'])authorization\\1(\\s*:\\s*)(["'])(?:(Bearer|Basic|Token)\\s+)?([^"']*)\\3`,
  'gi',
);

const GENERIC_ASSIGN_RE = new RegExp(
  `(^|[\\s,?&;(-]+)(--?)?(${ASSIGN_KEY})(\\s*[:=]\\s*)(?:"([^"\\n]*)"|'([^'\\n]*)'|\`([^\`\\n]*)\`|([^\\s,;&)\\]}\\[\\]]+))`,
  'gim',
);

const CLI_FLAG_RE = new RegExp(
  `(^|[\\s;])(--?)(${ASSIGN_KEY})(\\s+)(["']?)([^\\s"']+)\\5`,
  'gim',
);

const CLI_AUTH_RE =
  /(^|[\s;])(--?)authorization(\s+)(["']?)((?:(?:Bearer|Basic|Token)\s+))?([^\s"']+)\4/gim;

const UNQUOTED_AUTH_RE = new RegExp(
  `(^|[\\s,?&;(-]+)(--?)?(authorization)(\\s*[:=]\\s*)(?:(Bearer|Basic|Token)\\s+)?([^\\s,;"']+)`,
  'gim',
);

function redactAssignments(text) {
  let out = text.replace(QUOTED_JSON_RE, (match, q1, key, sep, q2) => {
    return `${q1}${key}${q1}${sep}${q2}${REDACT}${q2}`;
  });

  out = out.replace(QUOTED_KEY_SCALAR_RE, (match, q1, key, sep, value) => {
    if (value === REDACT || value === 'null' || value === 'true' || value === 'false') return match;
    if (value.startsWith('{') || value.startsWith('[')) return match;
    return `${q1}${key}${q1}${sep}${REDACT}`;
  });

  out = out.replace(QUOTED_AUTH_RE, (match, q1, sep, q2, scheme) => {
    return `${q1}authorization${q1}${sep}${q2}${scheme ? `${scheme} ` : ''}${REDACT}${q2}`;
  });

  out = out.replace(UNQUOTED_AUTH_RE, (match, prefix, dashes, key, sep, scheme) => {
    return `${prefix}${dashes || ''}${key}${sep}${scheme ? `${scheme} ` : ''}${REDACT}`;
  });

  out = out.replace(
    GENERIC_ASSIGN_RE,
    (match, prefix, dashes, key, sep, vDouble, vSingle, vBacktick, vPlain) => {
      let value;
      let quote = '';
      if (vDouble !== undefined) {
        value = vDouble;
        quote = '"';
      } else if (vSingle !== undefined) {
        value = vSingle;
        quote = "'";
      } else if (vBacktick !== undefined) {
        value = vBacktick;
        quote = '`';
      } else {
        value = vPlain ?? '';
      }
      if (value === '' || value === REDACT) return match;
      return `${prefix}${dashes || ''}${key}${sep}${quote}${REDACT}${quote}`;
    },
  );

  out = out.replace(CLI_AUTH_RE, (match, prefix, dashes, space, quote, scheme, value) => {
    if (value === REDACT) return match;
    return `${prefix}${dashes}authorization${space}${quote}${scheme || ''}${REDACT}${quote}`;
  });

  out = out.replace(CLI_FLAG_RE, (match, prefix, dashes, key, space, quote, value) => {
    if (value === REDACT) return match;
    return `${prefix}${dashes}${key}${space}${quote}${REDACT}${quote}`;
  });

  return out;
}

/**
 * Redact secrets from free text. Idempotent and safe for ordinary prose.
 */
export function scrubSecrets(text) {
  let out = String(text ?? '');
  if (!out) return out;

  out = out.replace(PEM_BLOCK_RE, REDACT);
  out = out.replace(PEM_UNCLOSED_RE, REDACT);

  out = out.replace(URL_CREDENTIALS_RE, (match, schemeUser, password, at) => {
    return `${schemeUser}${REDACT}${at}`;
  });

  for (const pattern of PROVIDER_TOKEN_PATTERNS) {
    out = out.replace(pattern, REDACT);
  }

  // Keep the scheme word so "Authorization: Bearer [REDACTED]" stays readable.
  out = out.replace(BEARER_RE, (match, scheme, space) => `${scheme}${space}${REDACT}`);
  out = out.replace(BASIC_RE, (match, scheme, space) => `${scheme}${space}${REDACT}`);

  out = redactAssignments(out);

  return out;
}

// Extra reasonable rules on top of the contracts minimum.
const EXTRA_DO_NOT_SAVE_RULES = [
  {
    id: 'session_summary',
    pattern:
      /\b(today (we|i) (worked|fixed|did|changed)|in this (chat|conversation) (we|i)|this (chat|conversation) covered|finished (working on|the task) (today|now)|wrapped up (today|this session)|end of session)\b/i,
  },
  {
    id: 'task_status',
    pattern:
      /\b(pr|pull request)\s*#?\d+\b.*\b(status|open|closed|merged|draft|review requested)\b|\b(task|ticket|issue)\s*#?\d+\b.*\b(open|closed|complete|completed|in progress|blocked)\b/i,
  },
  {
    id: 'temporary_state',
    pattern:
      /\b(temp(orary|orarily)?\s+(fix|hack|binding|directory|dir|path|port|pid)|workaround (for now|temporarily)|for now[,:]?\s+(use|run|set)|currently (working|running|debugging|testing)|right now[,:]?\s+(we|i|the))\b/i,
  },
  {
    id: 'ephemeral_localhost',
    pattern: /\b(localhost|127\.0\.0\.1):\d{1,5}\b/i,
  },
  {
    id: 'ephemeral_pid',
    pattern: /\b(background process|process|server)\s+(is\s+)?(running\s+)?(?:with\s+)?pid\s*[:=#]?\s*\d+\b/i,
  },
];

const GENERIC_LINE_RE =
  /^(?:ok(?:ay)?|done|yes|no|true|false|todo|tbd|test(?:ing)?|fixed|updated?|changed?|nothing|none|n\/a|na|wip|misc|notes?|placeholder|undefined|null|same|more|less|thanks|hello|hi)[.!?\s]*$/i;

function isMeaningfulText(text) {
  const value = String(text ?? '').trim();
  if (value.length < 3) return false;
  if (!/[A-Za-z]/.test(value)) return false;
  if (GENERIC_LINE_RE.test(value)) return false;
  return true;
}

function residualAfterScrub(text) {
  return scrubSecrets(text).split(REDACT).join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Check whether text violates any do-not-save rule.
 * Secrets alone are not rejected as a rule; they are scrubbed on write, and
 * if nothing meaningful remains the lesson is rejected as 'empty'.
 */
export function checkDoNotSave(text) {
  const raw = String(text ?? '').trim();

  if (!isMeaningfulText(raw)) {
    return { allowed: false, ruleId: 'empty', reason: 'Lesson is empty, too short, or generic.' };
  }

  const rules = [...DO_NOT_SAVE_RULES, ...EXTRA_DO_NOT_SAVE_RULES];
  for (const rule of rules) {
    if (rule.pattern.test(raw)) {
      return {
        allowed: false,
        ruleId: rule.id,
        reason: `Lesson matches do-not-save rule: ${rule.id}.`,
      };
    }
  }

  if (!isMeaningfulText(residualAfterScrub(raw))) {
    return {
      allowed: false,
      ruleId: 'empty',
      reason: 'Lesson contains only redacted secrets or metadata.',
    };
  }

  return { allowed: true, ruleId: null, reason: null };
}

export function shouldSaveLesson(text) {
  return checkDoNotSave(text).allowed;
}

/**
 * Prepare a lesson for storage: single line, do-not-save checked, secrets
 * scrubbed, length-limited to MEMORY_LIMITS.MAX_LESSON_CHARS.
 */
export function prepareLesson(text) {
  const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim();
  const verdict = checkDoNotSave(collapsed);
  if (!verdict.allowed) {
    return { allowed: false, text: '', ruleId: verdict.ruleId, reason: verdict.reason };
  }

  let scrubbed = scrubSecrets(collapsed).replace(/\s+/g, ' ').trim();
  if (scrubbed.length > MEMORY_LIMITS.MAX_LESSON_CHARS) {
    scrubbed = scrubbed.slice(0, MEMORY_LIMITS.MAX_LESSON_CHARS).trim();
  }

  if (!isMeaningfulText(scrubbed) || !isMeaningfulText(residualAfterScrub(scrubbed))) {
    return {
      allowed: false,
      text: '',
      ruleId: 'empty',
      reason: 'Lesson has no meaningful content after scrubbing secrets.',
    };
  }

  return { allowed: true, text: scrubbed, ruleId: null, reason: null };
}
