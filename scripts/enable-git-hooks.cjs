// npm install / npm ci の後（package.json の prepare）に、git の作業場所なら commit のフックを有効にする。
// git でない場所・.githooks が無い場所・git が無い環境では何もせず、インストールを失敗させない。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

try {
  const root = path.resolve(__dirname, '..');
  const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (inside === 'true' && fs.existsSync(path.join(root, '.githooks'))) {
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
      cwd: root, stdio: ['ignore', 'ignore', 'ignore'],
    });
  }
} catch {
  // Git 管理外の展開・読み取り専用の環境では、フックの設定だけでインストールを失敗させない。
}
