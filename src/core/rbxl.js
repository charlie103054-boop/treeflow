'use strict';
const zlib = require('zlib');

function ensure(ok) {
  if (!ok) throw Error('無效的二進位 .rbxl（不支援 .rbxlx）');
}

function lz4(data, size) {
  const out = Buffer.alloc(size);
  let i = 0, j = 0;
  function length(n) {
    if (n === 15) {
      let b;
      do {
        ensure(i < data.length);
        b = data[i++];
        n += b;
      } while (b === 255);
    }
    return n;
  }
  while (i < data.length) {
    const token = data[i++];
    const n = length(token >> 4);
    ensure(i + n <= data.length && j + n <= size);
    data.copy(out, j, i, i + n);
    i += n;
    j += n;
    if (i === data.length) break;
    ensure(i + 2 <= data.length);
    const offset = data.readUInt16LE(i);
    i += 2;
    const count = length(token & 15) + 4;
    ensure(offset && offset <= j && j + count <= size);
    for (let k = 0; k < count; k++, j++) out[j] = out[j - offset];
  }
  ensure(j === size);
  return out;
}

function inspect(buf) {
  ensure(buf.subarray(0, 8).toString() === '<roblox!');
  const ids = new Map(), counts = new Map(), props = new Set();
  for (let i = 32; i + 16 <= buf.length;) {
    const tag = buf.toString('latin1', i, i + 4);
    const compressed = buf.readUInt32LE(i + 4), size = buf.readUInt32LE(i + 8);
    i += 16;
    let b = buf.subarray(i, i += compressed || size);
    ensure(i <= buf.length && size <= 256 * 1024 ** 2);
    if (tag === 'END\0') return { counts, props };
    if (!['INST', 'PROP'].includes(tag)) continue;
    if (compressed) b = b.subarray(0, 4).toString('hex') === '28b52ffd'
      ? zlib.zstdDecompressSync(b, { maxOutputLength: size }) : lz4(b, size);
    ensure(b.length === size && size >= 8);
    const id = b.readUInt32LE(), end = 8 + b.readUInt32LE(4);
    ensure(end < size);
    const name = b.toString('utf8', 8, end);
    if (tag === 'INST') {
      ensure(end + 5 <= size);
      ids.set(id, name);
      counts.set(name, (counts.get(name) || 0) + b.readUInt32LE(end + 1));
    } else {
      ensure(ids.has(id));
      props.add(ids.get(id) + '.' + name);
    }
  }
  ensure(false);
}

function compareRbxl(a, b) {
  const before = inspect(a), after = inspect(b);
  const loss = [...before.props].filter(p => !after.props.has(p));
  for (const [name, n] of before.counts) {
    const count = after.counts.get(name) || 0;
    if (n !== count) loss.push(name + ' 數量 ' + n + ' → ' + count);
  }
  return loss;
}
module.exports = { compareRbxl };
