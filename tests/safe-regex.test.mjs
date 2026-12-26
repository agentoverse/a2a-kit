// The pattern matcher of scenario files: same answers as JavaScript's own, and never slow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePattern } from '../skills/add-a2a/scripts/lib/safe-regex.mjs';

test('it agrees with RegExp', () => {
  const patterns = ['a', 'abc', 'a|b', '^abc$', 'a.c', '[a-c]+', '[^a-c]', '\\d{2,3}', '\\d{2}', 'x{2,}', '(ab)+c', '(?:ab|cd)*e', 'a*', '^a*$', 'colou?r', '\\bcat\\b', '\\Bcat', '\\$\\d+\\.\\d\\d', '[\\d.]+', '[-a]', '[a-]', '\\w+@\\w+\\.com', '^$',
    '(a|ab)(c|bcd)', '(a*)*b', '(|a)+', '[\\]x]', 'a{2}b{0,1}', '{run}', 'a{,2}', '\\s+$', '[^\\s]+', '.*z', 'a+?b', '\\u'.length ? 'é' : '', '^(\\d+) items?\\.$', '[\\w-]+', '\\S\\s\\S'];
  const texts = ['', 'a', 'abc', 'aabbcc', 'xabcx', 'a\nc', 'ababc', 'cdabe', '12', '1234', 'xxx', 'color colour', 'the cat sat', 'concat', 'costs $12.50', 'me@x.com', ']', 'aab', '{run}', 'a{,2}', 'end  ', 'z', 'é', '3 items.', '1 item.', 'a-b', 'a b', '\u{1F600}', 'abcd'];
  for (const p of patterns) for (const t of texts) assert.equal(compilePattern(p)(t), new RegExp(p, p === '{run}' || p === 'a{,2}' ? '' : 'u').test(t), `${p} on ${JSON.stringify(t)}`);
});

test('(?i) ignores case, also in sets', () => {
  assert.ok(compilePattern('(?i)^PARIS')('paris is'));
  assert.ok(compilePattern('(?i)[a-c]x')('Bx'));
  assert.ok(!compilePattern('(?i)[^a]')('A'));
  assert.ok(compilePattern('(?i)žluť')('ŽLUŤ'));
});

test('patterns that take JavaScript for ever take a moment', () => {
  const t0 = Date.now();
  for (const p of ['(a+)+$', '(a|a)*b', '(a|aa)+$', '([a-z]+)*\\d', '(.*a){20}', 'a*a*a*a*a*b', '(x+x+)+y']) assert.equal(compilePattern(p)('a'.repeat(5000) + '!'), p === '(.*a){20}');
  compilePattern('(.*a){60}b')('a'.repeat(200000));
  assert.ok(Date.now() - t0 < 8000, `${Date.now() - t0} ms`);
});

test('what it does not support is refused with a reason', () => {
  for (const [p, says] of [['(?=a)', /groups/], ['(?<n>a)', /groups/], ['(a)\\1', /back-references/], ['\\p{L}', /not supported/], ['a**', /two repeats/], ['*a', /nothing to repeat/], ['(a', /no \)/], ['a)', /no \(/], ['[a', /no \]/], ['a\\', /backslash/],
    ['a{500}', /at most 200/], ['((a{100}){100}){100}', /too large/], ['[z-a]', /wrong order/], ['x'.repeat(301), /longer than/], ['', /non-empty/]]) {
    assert.throws(() => compilePattern(p), says, p);
  }
});
