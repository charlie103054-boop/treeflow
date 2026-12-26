// 讀 zip 內容（不解到磁碟）。上傳前掃描和下載更新都用它。
'use strict';
const fs = require('fs');
const zlib = require('zlib');
const { promisify } = require('util');
const inflate = promisify(zlib.inflateRaw);

async function openZip(file) {
  const fd = await fs.promises.open(file, 'r');
  const at = async (pos, len) => {
    const b = Buffer.alloc(len);
    const { bytesRead } = await fd.read(b, 0, len, pos);
    if (bytesRead !== len) throw Error('zip 檔不完整');
    return b;
  };
  try {
    const { size } = await fd.stat();
    const tail = await at(Math.max(0, size - 65557), Math.min(size, 65557));
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    if (end < 0) throw Error('不是有效的 zip 檔');
    const count = tail.readUInt16LE(end + 10), len = tail.readUInt32LE(end + 12), start = tail.readUInt32LE(end + 16);
    if (count === 0xffff || start === 0xffffffff) throw Error('zip 檔太大，不支援');
    const dir = await at(start, len);
    const entries = [];
    for (let p = 0; p < len;) {
      if (dir.readUInt32LE(p) !== 0x02014b50) throw Error('zip 目錄損壞');
      const n = dir.readUInt16LE(p + 28), extra = dir.readUInt16LE(p + 30), note = dir.readUInt16LE(p + 32);
      // Windows 內建壓縮會用反斜線
      const name = dir.toString('utf8', p + 46, p + 46 + n).replace(/\\/g, '/');
      entries.push({ name, method: dir.readUInt16LE(p + 10), packed: dir.readUInt32LE(p + 20), size: dir.readUInt32LE(p + 24), offset: dir.readUInt32LE(p + 42) });
      p += 46 + n + extra + note;
    }
    if (entries.length !== count) throw Error('zip 目錄損壞');
    return {
      entries: entries.filter(e => !e.name.endsWith('/')),
      async read(e) {
        const head = await at(e.offset, 30);
        if (head.readUInt32LE(0) !== 0x04034b50) throw Error('zip 內容損壞');
        const raw = await at(e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), e.packed);
        if (e.method === 0) return raw;
        if (e.method !== 8) throw Error('不支援的壓縮方式');
        const out = await inflate(raw, { maxOutputLength: Math.max(1, e.size) });
        if (out.length !== e.size) throw Error('zip 內容損壞');
        return out;
      },
      close: () => fd.close(),
    };
  } catch (e) { await fd.close(); throw e; }
}

module.exports = { openZip };
