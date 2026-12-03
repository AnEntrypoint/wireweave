const ESC = '\x1b'
const BEL = '\x07'
const CAN = '\x18'
const SUB = '\x1a'
const ENQ = '\x05'
const MAX_SEQUENCE = 256
const MAX_STRING = 100000
const STRING_OPENERS = new Set([']', 'P', '_', '^', 'X', 'k'])
const DROPPED_ESCAPES = new Set(['Z'])
const MAX_PARAMETER = 65535
const MAX_REPEAT = 500
const REPEATED = new Set(['b', 'I', 'L', 'M', 'S', 'T', 'Z'])
const NOT_PLAIN = /[\x05\x1b\x80-\x9f]/g

function isQuery(body, final) {
  const prefix = /^[<=>?]/.test(body) ? body[0] : ''
  const middle = /[ -/]*$/.exec(body)[0]
  if (final === 'c' || final === 'n' || final === 't' || final === 'i') return true
  if (final === 'p') return middle === '$'
  if (final === 'q') return prefix === '>'
  if (final === 'u') return prefix === '?' || middle === '&'
  if (final === 'm') return prefix === '?'
  if (final === 'S') return prefix === '?'
  if (final === 'x') return middle === ''
  if (final === 'y') return middle === '*'
  if (final === 'w') return middle === '$'
  if (final === 'v') return middle === '"'
  return false
}

function bounded(body, final) {
  const most = REPEATED.has(final) ? MAX_REPEAT : MAX_PARAMETER
  return body.replace(/\d+/g, (digits) => (Number(digits) > most ? String(most) : digits))
}

export function createTerminalFilter() {
  const decoder = new TextDecoder('utf-8')
  const encoder = new TextEncoder()
  let state = 'ground'
  let held = ''
  let length = 0
  let out = ''

  const begin = (next, text = '') => {
    state = next
    held = text
    length = 0
  }

  const ground = (char) => {
    if (char === ESC) begin('escape')
    else if (char !== ENQ) out += char
  }

  const escape = (char) => {
    if (char === '[') begin('control')
    else if (STRING_OPENERS.has(char)) begin('string')
    else if (char >= ' ' && char <= '/') {
      state = 'intermediate'
      held += char
      if (held.length > MAX_SEQUENCE) begin('ground')
    } else if (char >= '0' && char <= '~') {
      if (held || !DROPPED_ESCAPES.has(char)) out += ESC + held + char
      begin('ground')
    } else interrupt(char)
  }

  const interrupt = (char) => {
    if (char === ESC) begin('escape')
    else if (char === CAN || char === SUB) begin('ground')
    else if (char < ' ') {
      if (char !== ENQ) out += char
    } else begin('ground')
  }

  const control = (char) => {
    if (char >= '@' && char <= '~') {
      if (!isQuery(held, char)) out += ESC + '[' + bounded(held, char) + char
      begin('ground')
    } else if (char >= ' ' && char <= '?') {
      held += char
      if (held.length > MAX_SEQUENCE) begin('overlong')
    } else interrupt(char)
  }

  const overlong = (char) => {
    if (char >= '@' && char <= '~') begin('ground')
    else if (char < ' ') interrupt(char)
  }

  const string = (char) => {
    if (char === BEL || char === CAN || char === SUB) begin('ground')
    else if (char === ESC) begin('terminator')
    else if (++length > MAX_STRING) begin('ground')
  }

  const terminator = (char) => {
    if (char === '\\') begin('ground')
    else {
      begin('escape')
      escape(char)
    }
  }

  const handlers = { ground, escape, intermediate: escape, control, overlong, string, terminator }

  const feed = (char) => {
    const code = char.charCodeAt(0)
    if (code >= 0x80 && code <= 0x9f) {
      feed(ESC)
      feed(String.fromCharCode(code - 0x40))
    } else if (code !== 0x7f || state === 'ground') handlers[state](char)
  }

  return function filter(data) {
    const text = typeof data === 'string' ? data : decoder.decode(data, { stream: true })
    out = ''
    for (let at = 0; at < text.length;) {
      if (state === 'ground') {
        NOT_PLAIN.lastIndex = at
        const stop = NOT_PLAIN.exec(text)?.index ?? text.length
        out += text.slice(at, stop)
        at = stop
        if (at === text.length) break
      }
      const char = String.fromCodePoint(text.codePointAt(at))
      feed(char)
      at += char.length
    }
    return encoder.encode(out)
  }
}

export function plainText(text) {
  return String(text).replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').slice(0, 200)
}
