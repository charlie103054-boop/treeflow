// 打包 Windows 免安裝版：node scripts/build-win.js
// 不用 asar，原始碼留在 resources/app 裡，之後可以直接在工具裡改自己。
const { packager } = require('@electron/packager');
const path = require('path');

(async () => {
  const out = await packager({
    dir: path.join(__dirname, '..'),
    out: path.join(__dirname, '..', 'dist'),
    platform: 'win32',
    arch: 'x64',
    overwrite: true,
    asar: false,
    executableName: 'TreeFlow',
    name: 'TreeFlow',
    appCopyright: 'TreeFlow',
    ignore: [/^\/dist($|\/)/, /^\/test($|\/)/, /^\/scripts($|\/)/, /^\/\.git($|\/)/],
    win32metadata: { ProductName: '樹狀工作流', FileDescription: '樹狀工作流' },
  });
  console.log('完成：', out.join(', '));
})().catch((e) => { console.error(e); process.exit(1); });
