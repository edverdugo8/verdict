import { expect, test } from "vitest";
import { type Lang, scan } from "../../src/source/scan.js";

const code = (text: string, lang: Lang = "js") => {
  const result = scan(text, lang);
  expect(result.code).toHaveLength(text.length);
  return result.code.replace(/ +/g, " ");
};

test.each([
  ['a("eval(x)") // eval(y)', 'a(" ") '],
  ["`x ${eval(a)} y ${`in ${b}`} z`;c", "` ${eval(a)} ${` ${b}`} `;c"],
  ["`${{a:1}.a}` + eval(b)", "`${{a:1}.a}` + eval(b)"],
  ["x = /['\"`]/g; eval(a)", "x = / ; eval(a)"],
  ["a / b / eval(c)", "a / b / eval(c)"],
  ["return /\"/.test(q) && eval(c)", "return / .test(q) && eval(c)"],
  ["<p>Don't</p>\neval(a)", "<p>Don't</p>\neval(a)"],
  ["'it\\'s' + b", "' ' + b"],
  ["/* a\n b */ c", " \n c"],
])("javascript %#", (input, expected) => expect(code(input)).toBe(expected));

test.each([
  ["x = 'eval(1)' # eval", "x = ' ' "],
  ['"""doc\neval(1)\n"""\ny', '""" \n \n"""\ny'],
  ["f'{a}' + r'\\d'", "f' ' + r' '"],
  ["s = 'broken\nz = 1", "s = ' \nz = 1"],
])("python %#", (input, expected) => expect(code(input, "py")).toBe(expected));

test("interpolation is recorded", () => {
  const strings = [...scan("a(`x${y}`, `z`, 'w')", "js").strings.values()];
  expect(strings.map((s) => [s.value, s.interpolated])).toEqual([["x${y}", true], ["z", false], ["w", false]]);
  expect([...scan("f'{a}'", "py").strings.values()][0]?.interpolated).toBe(true);
});

test("unterminated input does not hang", () => {
  for (const text of ["`abc ${", "/* abc", "'abc", "'''abc", "/abc", "`\\"]) for (const lang of ["js", "py"] as const) scan(text, lang);
});
