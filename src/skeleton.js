// What a name looks like: two names with the same skeleton read as the same name to a person.
const CONFUSABLE = {
  '0': 'o', '1': 'l', 'i': 'l', '|': 'l', '!': 'l', '2': 'z', '3': 'e', '4': 'a', '@': 'a', '5': 's', '$': 's', '6': 'g', '7': 't', '8': 'b', '9': 'g',
  '\u0430': 'a', '\u0432': 'b', '\u0435': 'e', '\u043a': 'k', '\u043c': 'm', '\u043d': 'h', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0442': 't', '\u0443': 'y', '\u0445': 'x',
  '\u0456': 'l', '\u0455': 's', '\u0458': 'j', '\u0501': 'd', '\u051b': 'q', '\u051d': 'w',
  '\u03b1': 'a', '\u03b5': 'e', '\u03b9': 'l', '\u03ba': 'k', '\u03bd': 'v', '\u03bf': 'o', '\u03c1': 'p', '\u03c4': 't', '\u03c5': 'u', '\u03c7': 'x',
  '\u0131': 'l', '\u0251': 'a', '\u0261': 'g', '\u026a': 'l', '\u00f8': 'o', '\u0142': 'l', '\u0111': 'd'
};

export const skeleton = (text) => String(text || '')
  .normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[\s._\-]+/g, '')
  .split('').map((c) => CONFUSABLE[c] || c).join('')
  .replace(/[^a-z0-9\u0400-\u04ff\u0370-\u03ff\u3040-\u30ff\u4e00-\u9fff]/g, '')
  .replace(/rn/g, 'm').replace(/vv/g, 'w');
