import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanPicture, withoutDetails } from '../src/image-metadata.js'

const text = (s) => [...Buffer.from(s, 'latin1')]
const segment = (marker, body) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body]
const tiff = (orientation) => [...text('MM'), 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0, ...text('GPS-SECRET-PLACE')]
const picture = (orientation) => Uint8Array.from([0xff, 0xd8,
  ...segment(0xe0, text('JFIF\0rest')), ...segment(0xe1, [...text('Exif\0\0'), ...tiff(orientation)]),
  ...segment(0xe1, text('http://ns.adobe.com/xap/1.0/\0XMP-AUTHOR')), ...segment(0xe2, text('ICC_PROFILE\0colours')),
  ...segment(0xe2, text('MPF\0second')), ...segment(0xed, text('Photoshop IPTC-NAME')), ...segment(0xfe, text('COMMENT-NOTE')),
  ...segment(0xdb, text('tables')), ...segment(0xda, text('head')), 1, 2, 0xff, 0x00, 3, 0xff, 0xd0, 4,
  ...segment(0xc4, text('more tables')), ...segment(0xda, text('head2')), 5, 6, 0xff, 0xd9, ...text('TRAILING-VIDEO')])
const string = (bytes) => Buffer.from(bytes).toString('latin1')

test('picture-jpeg: place, author, comment, thumbnails and appended data go; picture, colours and which way up stay', () => {
  const out = string(withoutDetails(picture(6)))
  for (const gone of ['GPS-SECRET', 'XMP-AUTHOR', 'MPF', 'IPTC-NAME', 'COMMENT-NOTE', 'TRAILING']) assert.ok(!out.includes(gone), gone)
  for (const kept of ['JFIF', 'ICC_PROFILE', 'tables', 'more tables', 'head2', 'Exif']) assert.ok(out.includes(kept), kept)
  assert.equal(out.slice(-4), string([5, 6, 0xff, 0xd9]))
  assert.ok(out.includes(string([1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6])))
  assert.ok(!string(withoutDetails(picture(1))).includes('Exif'))
  assert.equal(withoutDetails(withoutDetails(picture(6))), null)
})

const chunk = (type, data) => [0, 0, 0, data.length, ...text(type), ...data, 9, 9, 9, 9]
test('picture-png: text, time and details chunks go, animation and colour chunks stay', () => {
  const bytes = Uint8Array.from([0x89, ...text('PNG'), 13, 10, 26, 10, ...chunk('IHDR', text('h')), ...chunk('iCCP', text('colour')), ...chunk('tEXt', text('Author SECRET')), ...chunk('eXIf', tiff(1)), ...chunk('acTL', text('anim')), ...chunk('IDAT', text('pixels')), ...chunk('IEND', []), ...text('TRAILING')])
  const out = string(withoutDetails(bytes))
  for (const gone of ['SECRET', 'tEXt', 'eXIf', 'TRAILING']) assert.ok(!out.includes(gone), gone)
  for (const kept of ['IHDR', 'iCCP', 'acTL', 'pixels', 'IEND']) assert.ok(out.includes(kept), kept)
})

const riff = (type, data) => [...text(type), data.length, 0, 0, 0, ...data, ...(data.length & 1 ? [0] : [])]
test('picture-webp: details and XMP chunks go and the header says so', () => {
  const body = [...text('WEBP'), ...riff('VP8X', [0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0]), ...riff('VP8 ', text('pixels')), ...riff('EXIF', tiff(1)), ...riff('XMP ', text('XMP-SECRET'))]
  const out = withoutDetails(Uint8Array.from([...text('RIFF'), body.length, 0, 0, 0, ...body]))
  assert.ok(!string(out).includes('SECRET') && string(out).includes('pixels'))
  assert.equal(out[20], 0)
  assert.equal(new DataView(out.buffer).getUint32(4, true), out.length - 8)
})

test('picture-other: files that are no such picture are left alone, and a broken one is refused rather than sent', async () => {
  const song = new Blob([Uint8Array.from(text('ID3 secret song'))], { type: 'audio/mpeg' })
  assert.equal(await cleanPicture(song), song)
  assert.throws(() => withoutDetails(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0, 0, 0, 0, 0, 0])), /could not be removed/)
})
