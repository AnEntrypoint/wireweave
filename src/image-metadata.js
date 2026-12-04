// What a camera or editor writes into a picture file besides the picture: place, device, time, author, thumbnails, and
// whatever is appended after its end. The picture data, colour profile, animation and which way up it is are kept.
const ascii = (bytes, at, text) => text.split('').every((c, i) => bytes[at + i] === c.charCodeAt(0))
const join = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}
const broken = () => new Error('the details of this picture could not be read, so they could not be removed')

function orientationOf(tiff) {
  if (tiff.length < 14) return 1
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength)
  const little = tiff[0] === 0x49
  if (!little && tiff[0] !== 0x4d) return 1
  const ifd = view.getUint32(4, little)
  if (ifd + 2 > tiff.length) return 1
  for (let i = 0, n = view.getUint16(ifd, little); i < n; i++) {
    const at = ifd + 2 + i * 12
    if (at + 12 > tiff.length) return 1
    if (view.getUint16(at, little) !== 0x0112) continue
    const value = view.getUint16(at + 8, little)
    return value >= 1 && value <= 8 ? value : 1
  }
  return 1
}

const onlyOrientation = (value) => Uint8Array.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, value, 0, 0, 0, 0, 0, 0])
const EXIF = Uint8Array.from([0x45, 0x78, 0x69, 0x66, 0, 0])

function jpeg(bytes) {
  const kept = []
  let orientation = 1
  let at = 2
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) throw broken()
    const marker = bytes[at + 1]
    if (marker === 0xff) { at += 1; continue }
    if (marker === 0xd9) { kept.push(bytes.subarray(at, at + 2)); break }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { kept.push(bytes.subarray(at, at + 2)); at += 2; continue }
    const length = (bytes[at + 2] << 8) | bytes[at + 3]
    let end = at + 2 + length
    if (!(length >= 2) || end > bytes.length) throw broken()
    const body = at + 4
    if (marker === 0xda) {
      while (end < bytes.length && !(bytes[end] === 0xff && bytes[end + 1] !== 0 && !(bytes[end + 1] >= 0xd0 && bytes[end + 1] <= 0xd7))) end += 1
      kept.push(bytes.subarray(at, end))
    } else if (marker === 0xe1 && ascii(bytes, body, 'Exif')) {
      orientation = orientationOf(bytes.subarray(body + 6, end))
    } else if (!(marker >= 0xe0 && marker <= 0xef || marker === 0xfe) || (marker === 0xe0 && ascii(bytes, body, 'JFIF')) || (marker === 0xe2 && ascii(bytes, body, 'ICC_PROFILE')) || (marker === 0xee && ascii(bytes, body, 'Adobe'))) {
      kept.push(bytes.subarray(at, end))
    }
    at = end
  }
  if (orientation !== 1) {
    const payload = join([EXIF, onlyOrientation(orientation)])
    const segment = join([Uint8Array.from([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 255]), payload])
    const after = kept[0]?.[1] === 0xe0 ? 1 : 0
    kept.splice(after, 0, segment)
  }
  return join([bytes.subarray(0, 2), ...kept])
}

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const word = (n) => Uint8Array.from([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])
const PNG_DETAILS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'])

function png(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kept = [bytes.subarray(0, 8)]
  let orientation = 1
  let at = 8
  while (at + 12 <= bytes.length) {
    const end = at + 12 + view.getUint32(at)
    if (end > bytes.length) throw broken()
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8))
    if (type === 'eXIf') orientation = orientationOf(bytes.subarray(at + 8, end - 4))
    if (!PNG_DETAILS.has(type)) kept.push(bytes.subarray(at, end))
    at = end
    if (type === 'IEND') break
  }
  if (orientation !== 1) {
    const data = onlyOrientation(orientation)
    const named = join([Uint8Array.from('eXIf', (c) => c.charCodeAt(0)), data])
    kept.splice(2, 0, join([word(data.length), named, word(crc(named))]))
  }
  return join(kept)
}

function webp(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunks = []
  let orientation = 1
  let at = 12
  const size = Math.min(bytes.length, view.getUint32(4, true) + 8)
  while (at + 8 <= size) {
    const length = view.getUint32(at + 4, true)
    const end = at + 8 + length + (length & 1)
    if (at + 8 + length > size) throw broken()
    const type = String.fromCharCode(...bytes.subarray(at, at + 4))
    if (type === 'EXIF') { const data = bytes.subarray(at + 8, at + 8 + length); orientation = orientationOf(ascii(data, 0, 'Exif') ? data.subarray(6) : data) }
    else if (type !== 'XMP ') chunks.push({ type, bytes: bytes.slice(at, Math.min(end, bytes.length)) })
    at = end
  }
  const extended = chunks.find((c) => c.type === 'VP8X')
  if (extended) extended.bytes[8] = (extended.bytes[8] & ~0x0c) | (orientation !== 1 ? 0x08 : 0)
  if (extended && orientation !== 1) {
    const data = onlyOrientation(orientation)
    chunks.push({ type: 'EXIF', bytes: join([Uint8Array.from('EXIF', (c) => c.charCodeAt(0)), Uint8Array.from([data.length, 0, 0, 0]), data]) })
  }
  const body = join(chunks.map((c) => c.bytes))
  const head = bytes.slice(0, 12)
  new DataView(head.buffer).setUint32(4, body.length + 4, true)
  return join([head, body])
}

const formatOf = (bytes) => {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return jpeg
  if (bytes[0] === 0x89 && ascii(bytes, 1, 'PNG')) return png
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return webp
  return null
}

// The bytes without their details, or null where there is nothing to remove or the format is not one of these.
export function withoutDetails(bytes) {
  const strip = formatOf(bytes)
  if (!strip) return null
  const out = strip(bytes)
  return out.length === bytes.length && out.every((b, i) => b === bytes[i]) ? null : out
}

export async function cleanPicture(file) {
  if (!file || typeof file.arrayBuffer !== 'function') return file
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  if (!formatOf(head)) return file
  const out = withoutDetails(new Uint8Array(await file.arrayBuffer()))
  if (!out) return file
  return typeof File === 'function' && file.name !== undefined
    ? new File([out], file.name, { type: file.type, lastModified: Date.now() })
    : new Blob([out], { type: file.type })
}
