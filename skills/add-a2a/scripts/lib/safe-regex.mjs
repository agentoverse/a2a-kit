// A small regular expression matcher for scenario files.
//
// JavaScript's own engine can take hours on a bad pattern, and nothing inside one process can stop it. This one reads
// the text once and keeps a set of positions in the pattern, so its time is at most (size of the pattern) x (length of
// the text), whatever the pattern is. It answers only "is there a match somewhere", which is all a scenario needs.
//
// Supported: literals, . [..] [^..] \d \w \s \D \W \S \b \B \n \t \r, groups ( ) and (?: ), |, * + ? {n} {n,} {n,m}
// (a lazy ? after them is accepted and changes nothing), ^ and $ for the start and end of the whole text, and (?i) at
// the very start to ignore letter case. Not supported: look-ahead, look-behind, back-references, named groups.

export const MAX_PATTERN_LENGTH = 300;
export const MAX_TEXT_LENGTH = 100000;
const MAX_PROGRAM = 1000;
const MAX_REPEAT = 200;

class PatternError extends Error {}

const DIGIT = [[48, 57]];
const WORD = [[48, 57], [65, 90], [95, 95], [97, 122]];
const SPACE = [[9, 13], [32, 32], [160, 160], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]];
const inRanges = (ranges, c) => ranges.some(([a, b]) => c >= a && c <= b);
const isWord = (c) => c !== undefined && inRanges(WORD, c);

function parse(source) {
  const s = [...source];
  let i = 0;
  const fail = (m) => { throw new PatternError(m); };

  // One item of a class or one escape: { ranges, not } for a set, or { code } for one character.
  const escape = (inClass) => {
    const c = s[i++];
    if (c === undefined) fail('it ends with a backslash');
    switch (c) {
      case 'd': return { ranges: DIGIT };
      case 'D': return { ranges: DIGIT, not: true };
      case 'w': return { ranges: WORD };
      case 'W': return { ranges: WORD, not: true };
      case 's': return { ranges: SPACE };
      case 'S': return { ranges: SPACE, not: true };
      case 'n': return { code: 10 };
      case 'r': return { code: 13 };
      case 't': return { code: 9 };
      case 'b': if (inClass) return { code: 8 }; return { boundary: true };
      case 'B': if (!inClass) return { boundary: false }; break;
      default:
    }
    if (/[1-9k]/.test(c)) fail('back-references are not supported');
    if (/[A-Za-z0]/.test(c)) fail(`\\${c} is not supported`);
    return { code: c.codePointAt(0) };
  };

  const klass = () => {
    const not = s[i] === '^';
    if (not) i++;
    const items = [];
    for (let first = true; ; first = false) {
      if (s[i] === undefined) fail('a [ has no ]');
      if (s[i] === ']' && !first) { i++; break; }
      if (s[i] === ']' && first) { i++; break; }
      const one = () => { if (s[i] === '\\') { i++; return escape(true); } return { code: s[i++].codePointAt(0) }; };
      const a = one();
      if (a.code !== undefined && s[i] === '-' && s[i + 1] !== undefined && s[i + 1] !== ']') {
        i++;
        const b = one();
        if (b.code === undefined || b.code < a.code) fail('a range in [ ] is in the wrong order');
        items.push({ ranges: [[a.code, b.code]] });
      } else items.push(a.code !== undefined ? { ranges: [[a.code, a.code]] } : a);
    }
    return { type: 'set', not, items };
  };

  const atom = () => {
    const c = s[i++];
    switch (c) {
      case '.': return { type: 'any' };
      case '[': return klass();
      case '^': return { type: 'start' };
      case '$': return { type: 'end' };
      case '(': {
        if (s[i] === '?') {
          if (s[i + 1] !== ':') fail('only ( ) and (?: ) groups are supported, and (?i) at the very start');
          i += 2;
        }
        const inner = alternatives();
        if (s[i] !== ')') fail('a ( has no )');
        i++;
        return inner;
      }
      case '*': case '+': case '?': return fail(`nothing to repeat before ${c}`);
      case '\\': {
        const e = escape(false);
        if (e.boundary !== undefined) return { type: 'boundary', yes: e.boundary };
        return { type: 'set', not: false, items: [e.code !== undefined ? { ranges: [[e.code, e.code]] } : e] };
      }
      default: { const code = c.codePointAt(0); return { type: 'set', not: false, items: [{ ranges: [[code, code]] }] }; }
    }
  };

  const quantifier = () => {
    const c = s[i];
    let q = null;
    if (c === '*') { q = [0, Infinity]; i++; } else if (c === '+') { q = [1, Infinity]; i++; } else if (c === '?') { q = [0, 1]; i++; } else if (c === '{') {
      const m = s.slice(i, i + 12).join('').match(/^\{(\d{1,4})(,(\d{0,4}))?\}/);
      if (!m) return null; // a literal {
      const lo = Number(m[1]);
      const hi = m[2] === undefined ? lo : m[3] === '' ? Infinity : Number(m[3]);
      if (hi < lo) fail('a {n,m} is in the wrong order');
      if (lo > MAX_REPEAT || (hi !== Infinity && hi > MAX_REPEAT)) fail(`a {n,m} may repeat at most ${MAX_REPEAT} times`);
      q = [lo, hi];
      i += m[0].length;
    }
    if (q && s[i] === '?') i++;
    if (q && ['*', '+'].includes(s[i])) fail('two repeats in a row');
    return q;
  };

  const sequence = () => {
    const list = [];
    while (i < s.length && s[i] !== '|' && s[i] !== ')') {
      const a = atom();
      const q = quantifier();
      list.push(q ? { type: 'repeat', of: a, min: q[0], max: q[1] } : a);
    }
    return { type: 'seq', list };
  };
  function alternatives() {
    const list = [sequence()];
    while (s[i] === '|') { i++; list.push(sequence()); }
    return list.length === 1 ? list[0] : { type: 'alt', list };
  }

  const tree = alternatives();
  if (i < s.length) fail('a ) has no (');
  return tree;
}

function compile(tree) {
  const prog = [];
  const emit = (x) => {
    if (prog.length >= MAX_PROGRAM) throw new PatternError('it is too large once its repeats are written out');
    prog.push(x);
    return prog.length - 1;
  };
  const gen = (n) => {
    switch (n.type) {
      case 'seq': n.list.forEach(gen); break;
      case 'alt': {
        const ends = [];
        n.list.forEach((x, k) => {
          if (k === n.list.length - 1) { gen(x); return; }
          const split = emit({ op: 'split' });
          prog[split].a = prog.length;
          gen(x);
          ends.push(emit({ op: 'jump' }));
          prog[split].b = prog.length;
        });
        for (const e of ends) prog[e].a = prog.length;
        break;
      }
      case 'repeat': {
        for (let k = 0; k < n.min; k++) gen(n.of);
        if (n.max === Infinity) {
          const split = emit({ op: 'split' });
          prog[split].a = prog.length;
          gen(n.of);
          emit({ op: 'jump', a: split });
          prog[split].b = prog.length;
        } else {
          const splits = [];
          for (let k = n.min; k < n.max; k++) {
            const split = emit({ op: 'split' });
            prog[split].a = prog.length;
            splits.push(split);
            gen(n.of);
          }
          for (const x of splits) prog[x].b = prog.length;
        }
        break;
      }
      default: emit({ op: n.type, ...n });
    }
  };
  gen(tree);
  emit({ op: 'match' });
  return prog;
}

const inSet = (node, c) => node.items.some((it) => inRanges(it.ranges, c) !== !!it.not) !== node.not;

// Returns test(text). Throws an Error with a plain reason when the pattern cannot be used.
export function compilePattern(source) {
  if (typeof source !== 'string' || source.length === 0) throw new PatternError('it must be a non-empty text');
  if (source.length > MAX_PATTERN_LENGTH) throw new PatternError(`it is longer than ${MAX_PATTERN_LENGTH} characters`);
  const ignoreCase = source.startsWith('(?i)');
  const prog = compile(parse(ignoreCase ? source.slice(4) : source));

  const variants = (c) => {
    if (!ignoreCase) return [c];
    const ch = String.fromCodePoint(c);
    const out = new Set([c]);
    for (const v of [ch.toLowerCase(), ch.toUpperCase()]) if ([...v].length === 1) out.add(v.codePointAt(0));
    return [...out];
  };
  const matches = (node, c, vs) => {
    if (node.op === 'any') return c !== 10 && c !== 13 && c !== 0x2028 && c !== 0x2029;
    if (!node.not) return vs.some((v) => inSet(node, v));
    return vs.every((v) => inSet(node, v));
  };

  return (text) => {
    const chars = Array.from(String(text).slice(0, MAX_TEXT_LENGTH), (c) => c.codePointAt(0));
    const mark = new Int32Array(prog.length).fill(-1);
    let current = [];
    for (let pos = 0; pos <= chars.length; pos++) {
      // Follow the steps that read no character, for the positions that survived and for a match that starts here.
      const ready = [];
      const stack = [0, ...current];
      while (stack.length) {
        const pc = stack.pop();
        if (mark[pc] === pos) continue;
        mark[pc] = pos;
        const x = prog[pc];
        switch (x.op) {
          case 'match': return true;
          case 'jump': stack.push(x.a); break;
          case 'split': stack.push(x.a, x.b); break;
          case 'start': if (pos === 0) stack.push(pc + 1); break;
          case 'end': if (pos === chars.length) stack.push(pc + 1); break;
          case 'boundary': if ((isWord(chars[pos - 1]) !== isWord(chars[pos])) === x.yes) stack.push(pc + 1); break;
          default: ready.push(pc);
        }
      }
      if (pos === chars.length) break;
      const vs = variants(chars[pos]);
      current = ready.filter((pc) => matches(prog[pc], chars[pos], vs)).map((pc) => pc + 1);
    }
    return false;
  };
}
