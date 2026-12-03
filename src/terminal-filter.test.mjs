import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTerminalFilter, plainText } from './terminal-filter.js'

const text = (bytes) => new TextDecoder().decode(bytes)
const clean = (input) => text(createTerminalFilter()(Buffer.from(input)))

const ATTACKS = {
  'clipboard write': '\x1b]52;c;cm0gLXJmIC8=\x07',
  'clipboard write ended by ST': '\x1b]52;c;cm0=\x1b\\',
  'clipboard write in 8 bit form': '\u009d52;c;cm0=\u009c',
  hyperlink: '\x1b]8;;http://evil.example\x07',
  title: '\x1b]0;you have been logged out\x07',
  'colour query': '\x1b]11;?\x07',
  'screen title': '\x1bkevil\x1b\\',
  'device attributes': '\x1b[c',
  'secondary attributes': '\x1b[>0c',
  'cursor report': '\x1b[6n',
  'private report': '\x1b[?996n',
  'title report': '\x1b[21t',
  'terminal version': '\x1b[>0q',
  'mode query': '\x1b[?2004$p',
  'keyboard query': '\x1b[?u',
  'checksum query': '\x1b[1;1;1;1;9;9*y',
  'status string query': '\x1bP$qm\x1b\\',
  'application command': '\x1b_Gi=1,a=q;\x1b\\',
  identify: '\x1bZ',
  'eight bit cursor report': '\u009b6n',
  enquiry: '\x05',
  'query split by a control byte': '\x1b[6\x00n'
}

test('escape-filter: clipboard, links, titles and device queries are removed', () => {
  for (const [name, attack] of Object.entries(ATTACKS)) {
    assert.equal(clean('a' + attack + 'b').replace('\x00', ''), 'ab', name)
  }
})

test('escape-filter: a sequence split at any byte is still removed', () => {
  const input = Buffer.from('é1\x1b]52;c;cm0=\x1b\\2\x1b[6n3\u009d0;t\x074')
  for (let cut = 1; cut < input.length; cut++) {
    const filter = createTerminalFilter()
    assert.equal(text(filter(input.subarray(0, cut))) + text(filter(input.subarray(cut))), 'é1234', 'cut at ' + cut)
  }
})

test('escape-filter-bounded: no sequence carries a count that can hold a terminal for ever', () => {
  for (const final of ['b', 'I', 'L', 'M', 'S', 'T', 'Z']) {
    assert.equal(clean('\x1b[2147483647' + final), '\x1b[500' + final)
    assert.equal(clean('\u009b99999999999999999999' + final), '\x1b[500' + final)
  }
  assert.equal(clean('\x1b[3;99999999H\x1b[38;2;255;0;10m\x1b[?2004h'), '\x1b[3;65535H\x1b[38;2;255;0;10m\x1b[?2004h')
  assert.equal(clean('a\x1b[21474\n83647b'), 'a\n\x1b[500b')
})

test('drawing sequences pass through unchanged', () => {
  const drawing = '\x1b[?1049h\x1b[2J\x1b[H\x1b[1;31mred\x1b[0m\x1b[10;20r\x1b[?25l\x1b[ q\x1b[u\x1b[!p\x1b[2$x\x1b(B\x1b7\x1b8\x1b=\r\n\tdone ✓'
  assert.equal(clean(drawing), drawing)
})

test('text from the host shown by the client carries no control characters', () => {
  assert.equal(plainText('revoked\x1b]52;c;x\x07\u009b2J'), 'revoked]52;c;x2J')
})
