/** What names a secret within a longer word, and that a long word holds nobody up. What a whole command shows is in preview.test.ts. */
import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../../src/schema/redact.ts';

describe('the name of a secret', () => {
  it.each([
    ['my.api-key_2=abc', 'my.api-key_2=***'],
    ['x-sig=abc', 'x-sig=***'],
    ['--set=db.password=abc', '--set=db.password=***'],
    ['a=token=abc', 'a=token=***'],
    ['a=b,token=abc;c=d', 'a=b,token=***;c=d'],
    ['x-auth: abc def', 'x-auth: ***'],
    ['--my-pwd abc', '--my-pwd ***'],
  ])('is found as a part of it: %s', (text, shown) => {
    expect(redactSecrets(text)).toBe(shown);
  });

  it.each(['design=abc', 'signal: abc', 'author=abc', 'x-authority: abc', 'tokenizer=abc', '--authors abc', 'token_file=abc', '"design": "abc"'])('is not seen in %s', (text) => {
    expect(redactSecrets(text)).toBe(text);
  });
});

describe('a key of JSON', () => {
  it.each([
    ['{"msg": "{\\"token\\": \\"abc\\"}"}', '{"msg": "{\\"token\\": \\"***\\"}"}'],
    ['"msg": "{\\"token\\": \\"abc\\"}"', '"msg": "{\\"token\\": \\"***\\"}"'],
    ['{"msg": {"token": "abc", "n": 1}}', '{"msg": {"token": "***", "n": 1}}'],
    ['{"msg": "token", "db.password" : "a b", "n": 1}', '{"msg": "token", "db.password" : "***", "n": 1}'],
    ["{'token': 123}", "{'token': ***}"],
  ])('that names a secret hides its value, also within the text of another: %s', (text, shown) => {
    expect(redactSecrets(text)).toBe(shown);
  });
});

describe('a long word', () => {
  // With a time that grows faster than the text, each of these takes minutes.
  it.each(['pwd', '"pwd', '\\"pwd', 'auth', 'api_key', 'author', '--pwd'])('of %j many times is looked through at once', (part) => {
    const word = part.replace('pwd', 'pwd'.repeat(5_000)).replace(/^(auth|api_key|author)$/, (x) => x.repeat(3_000));
    const from = performance.now();
    expect(redactSecrets(word)).toBe(word);
    expect(performance.now() - from).toBeLessThan(500);
  });
});
