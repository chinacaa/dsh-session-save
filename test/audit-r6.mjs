/**
 * 第六轮审计：DSH 0.3.0 的附件布局变化（R6）。
 *
 * 为什么需要这一套：0.3.0 把「文件附件」的落盘拆成了两处 ——
 *   `attachments/v1/file-objects/<2>/<sha>`  字节（内容寻址）
 *   `attachments/v1/files/<2>/<sha>/<name>`  按**展示名**的别名（硬链接）
 * 而读取端只认别名路径（`storedFilePath` 拼的是 `files/<2>/<sha>/<name>`）。
 * 于是「字节回填成功、引用照样打不开」成了一个静默故障：哈希在、文件在，
 * 但 DSH 按名字去找那一条路径，找不到就是 ATTACHMENT_NOT_FOUND，重试不会自愈。
 *
 * 别名只能从会话日志里还原：包里只有内容地址，名字是 DSH 写日志时带的。
 * 所以这套测试盯三件事：
 *   1. 日志里带名字的文件引用，导入后必须出现 `files/<2>/<sha>/<name>`，字节一致；
 *   2. 名字必须逐字复刻 DSH 的 `fileLeafName`（入口校验要求 name === fileLeafName(name)），
 *      否则别名建出来也读不到 —— 这里用敌意名字（路径穿越、Windows 保留名、超长、分隔符）钉死；
 *   3. 幂等：再打开一次不重复建、不报错。
 *
 * 另加一条与代码无关但与「能装进新宿主」有关的断言：`package.json` 的 `engines.dsh`
 * 必须真的接受 0.3.0-rc.1 —— 写错上界，插件会被 dsh-app-boot 整条跳过，
 * 表现是「装上了但路由 404」，没有任何日志。
 *
 *   node plugins/dsh-session-save/test/audit-r6.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

import { autoCleanup, loadRoutes, makeFixture } from './fixture.mjs';

const fx = makeFixture();
autoCleanup(fx);

const { mod, routes } = await loadRoutes('../index.js');
const { ROUTE, OPEN_ROUTE } = mod;
const saveRoute = routes.get(ROUTE);
const openRoute = routes.get(OPEN_ROUTE);
if (saveRoute === undefined) throw new Error(`route was not registered: ${ROUTE}`);
if (openRoute === undefined) throw new Error(`route was not registered: ${OPEN_ROUTE}`);

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const ZSTD_OPTS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), ZSTD_OPTS);

/* ── 1. 名字用例：日志里写什么，别名目录就得叫什么 ── */

const NAME_CASES = [
  { raw: 'report 2026.pdf', leaf: 'report 2026.pdf', note: '普通名字原样保留' },
  { raw: '/home/u/../../etc/passwd', leaf: 'passwd', note: '路径被剥到叶子，穿越无效' },
  { raw: 'a<b>c:d"e|f?g*h.txt', leaf: 'a_b_c_d_e_f_g_h.txt', note: 'Windows 禁用字符换 _' },
  { raw: 'CON', leaf: '_CON', note: 'Windows 设备名加前缀' },
  { raw: 'C:\\Users\\aa\\图 表.png', leaf: '图 表.png', note: '反斜杠也当分隔符，中文名保留' },
  { raw: 'sub/dir/2026-12 报告=v2.docx', leaf: '2026-12 报告=v2.docx', note: '斜杠分隔 + 中英文混排' },
];

const fileObjectsRoot = path.join(fx.home, 'attachments', 'v1', 'file-objects');
const aliasRoot = path.join(fx.home, 'attachments', 'v1', 'files');
const objectPath = (root, sha) => path.join(root, sha.slice(0, 2), sha);

const cases = NAME_CASES.map((item, index) => {
  const bytes = Buffer.from(`attachment #${index} for ${item.leaf}\n`, 'utf8');
  const sha = sha256(bytes);
  const object = objectPath(fileObjectsRoot, sha);
  fs.mkdirSync(path.dirname(object), { recursive: true });
  fs.writeFileSync(object, bytes);
  return { ...item, bytes, sha, object, alias: path.join(objectPath(aliasRoot, sha), item.leaf) };
});
console.log(`✅ 造好 ${cases.length} 个 file 对象（只有 file-objects 里的字节，没有别名 —— 与 0.3.0 新写入前的状态一致）`);

/* ── 2. 会话日志：一条 header 帧 + 一帧正文，正文里带 6 条文件引用 ── */

const header = JSON.stringify({
  type: 'session',
  version: 4,
  id: fx.session.id,
  createdAt: 1792340086210,
  cwd: fx.cwd,
  isSeeded: false,
  delegationDepth: 0,
  agentPreset: 'standard',
});
const body = `${[
  JSON.stringify({ type: 'turn/start', at: 1792340086211, turn: 1 }),
  JSON.stringify({
    type: 'message',
    at: 1792340086212,
    role: 'user',
    content: cases.map((item) => ({ type: 'file', attachmentId: `sha256:${item.sha}`, name: item.raw })),
  }),
  JSON.stringify({ type: 'turn/end', at: 1792340086213, turn: 1 }),
].join('\n')}\n`;
fs.writeFileSync(fx.session.file, Buffer.concat([frame(`${header}\n`), frame(body)]));
console.log(`✅ 日志里写入 ${cases.length} 条带名字的 file 引用`);

/* ── 3. 保存：包里应带上这 6 个对象 ── */

const tmp = fs.mkdtempSync(path.join(fx.base, 'r6-'));
const target = path.join(tmp, 'r6.dsproj');
const stateFile = path.join(fx.home, 'storages', 'session-save.json');
const stateBackup = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : undefined;
{
  const state = stateBackup === undefined ? {} : JSON.parse(stateBackup);
  state.lastDir = tmp;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

const saved = await saveRoute(
  new Request(
    `http://127.0.0.1:3080${ROUTE}?sessionId=${encodeURIComponent(fx.session.id)}&path=${encodeURIComponent(target)}`,
  ),
);
const savedBody = await saved.json();
if (saved.status !== 200 || savedBody.status !== 'saved') {
  throw new Error(`保存失败: ${saved.status} ${JSON.stringify(savedBody)}`);
}
console.log('✅ 保存成功 · HTTP 200 saved');

/* ── 4. 把本机对象全部删掉：导入必须能从包里重建字节 + 别名 ── */

fs.rmSync(fileObjectsRoot, { recursive: true, force: true });
fs.rmSync(aliasRoot, { recursive: true, force: true });
for (const item of cases) {
  if (fs.existsSync(item.object)) throw new Error('对象没删干净，reuse 分支测不到回填');
}
console.log('✅ 本机对象与别名目录已清空');

/* 换工作区打开 → 走 relocate 分支（新会话 id），这是「换台机器导入」的主路径 */
const opened = await openRoute(
  new Request(
    `http://127.0.0.1:3080${OPEN_ROUTE}?path=${encodeURIComponent(target)}&cwd=${encodeURIComponent(fx.out)}`,
  ),
);
const openedBody = await opened.json();
if (opened.status !== 200 || (openedBody.status !== 'opened' && openedBody.status !== 'imported')) {
  throw new Error(`打开失败: ${opened.status} ${JSON.stringify(openedBody)}`);
}
console.log(`✅ 打开成功 · status=${openedBody.status}`);

/* ── 5. 字节与别名都到位了吗 ── */

for (const item of cases) {
  if (!fs.existsSync(item.object)) throw new Error(`字节没回填: ${item.object}`);
  if (!fs.readFileSync(item.object).equals(item.bytes)) throw new Error(`回填字节不一致: ${item.sha}`);
}
console.log(`✅ ${cases.length} 个对象字节按哈希回到 file-objects/`);

for (const item of cases) {
  if (!fs.existsSync(item.alias)) {
    throw new Error(`别名缺失（${item.note}）: ${item.alias}`);
  }
  if (!fs.readFileSync(item.alias).equals(item.bytes)) throw new Error(`别名内容不一致: ${item.alias}`);
  // 别名必须是叶子名，不能把整条路径再带进来
  if (path.basename(item.alias) !== item.leaf) throw new Error(`别名不是预期叶子名: ${item.alias}`);
}
console.log(`✅ ${cases.length} 条别名按 fileLeafName 规则落在 files/<2>/<sha>/<name>`);

/* 目录里不该多出别的名字（穿越名残留、临时文件等） */
for (const item of cases) {
  const shardDir = path.dirname(item.alias);
  const names = fs.readdirSync(shardDir);
  if (names.length !== 1 || names[0] !== item.leaf) {
    throw new Error(`shard 目录里出现了预期外的条目: ${shardDir} → ${JSON.stringify(names)}`);
  }
}
console.log('✅ 每个 shard 目录里只有那一个别名，没有穿越名残留');

/* ── 5b. 名字规则的单测：超长名在本机建不出别名（Windows 路径长度上限），只能在这里钉死 ── */

const { fileLeafName } = mod;
const leafCases = [
  ['report 2026.pdf', 'report 2026.pdf'],
  ['../../etc/passwd', 'passwd'],
  ['a<b>c:d"e|f?g*h.txt', 'a_b_c_d_e_f_g_h.txt'],
  ['CON', '_CON'],
  ['lpt1.log', '_lpt1.log'],
  ['C:\\Users\\aa\\图 表.png', '图 表.png'],
  [`${'y'.repeat(300)}.txt`, 'y'.repeat(255)],
  ['', 'file'],
  ['..', 'file'],
  ['   ', 'file'],
  ['trailing. . .', 'trailing'],
  ['\u0000ctl\u001f.txt', 'ctl.txt'],
];
for (const [input, expected] of leafCases) {
  const actual = fileLeafName(input);
  if (actual !== expected) {
    throw new Error(`fileLeafName(${JSON.stringify(input)}) = ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
  }
  if (Buffer.byteLength(actual) > 255) throw new Error(`fileLeafName 结果超过 255 字节: ${Buffer.byteLength(actual)}`);
  if (fileLeafName(actual) !== actual) throw new Error(`fileLeafName 不幂等: ${JSON.stringify(actual)}`);
}
if (fileLeafName(undefined) !== 'file') throw new Error('fileLeafName(undefined) 应为 file');
console.log(`✅ fileLeafName 单测 ${leafCases.length} 例 · 含 255 字节截断、设备名、控制字符、幂等`);

/* ── 6. 幂等：再打开一次，不该重复建、也不该报错 ── */

const reopen = await openRoute(
  new Request(
    `http://127.0.0.1:3080${OPEN_ROUTE}?path=${encodeURIComponent(target)}&cwd=${encodeURIComponent(fx.out)}`,
  ),
);
const reopenBody = await reopen.json();
if (reopen.status !== 200 || (reopenBody.status !== 'opened' && reopenBody.status !== 'imported')) {
  throw new Error(`二次打开失败: ${reopen.status} ${JSON.stringify(reopenBody)}`);
}
for (const item of cases) {
  if (!fs.existsSync(item.alias)) throw new Error(`二次打开后别名消失: ${item.alias}`);
  if (!fs.readFileSync(item.alias).equals(item.bytes)) throw new Error(`二次打开后别名内容被改: ${item.alias}`);
}
console.log(`✅ 二次打开幂等 · status=${reopenBody.status} · 别名与内容都没被动过`);

/* ── 7. engines：上界写错，插件会被整条跳过（表现为路由 404，没有任何日志） ── */

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const range = pkg.engines?.dsh ?? '';
if (typeof range !== 'string' || range === '') throw new Error('package.json 缺 engines.dsh');

/** 只支持 `>=A <B` 这种两段式，且要跟 dsh-app-boot 一样按 includePrerelease 比较。 */
const parseVer = (value) => {
  const matched = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim());
  if (matched === null) return undefined;
  return { core: [Number(matched[1]), Number(matched[2]), Number(matched[3])], pre: matched[4] };
};
const compare = (left, right) => {
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  if (left.pre === undefined && right.pre === undefined) return 0;
  // 有 prerelease 的一律更小（0.3.0-rc.1 < 0.3.0）
  if (left.pre === undefined) return 1;
  if (right.pre === undefined) return -1;
  return left.pre === right.pre ? 0 : left.pre < right.pre ? -1 : 1;
};
const bounds = range.split(/\s+/u).filter((part) => part !== '');
const accepted = (version) => {
  const parsed = parseVer(version);
  if (parsed === undefined) return false;
  for (const bound of bounds) {
    const matched = /^(>=|>|<=|<)(.+)$/u.exec(bound);
    if (matched === null) throw new Error(`engines.dsh 里有本测试不认识的写法: ${bound}`);
    const limit = parseVer(matched[2]);
    if (limit === undefined) throw new Error(`engines.dsh 的版本号解析不出: ${matched[2]}`);
    const order = compare(parsed, limit);
    const ok =
      (matched[1] === '>=' && order >= 0) ||
      (matched[1] === '>' && order > 0) ||
      (matched[1] === '<=' && order <= 0) ||
      (matched[1] === '<' && order < 0);
    if (!ok) return false;
  }
  return true;
};

if (!accepted('0.3.0-rc.1')) throw new Error(`engines.dsh = "${range}" 不接受 0.3.0-rc.1`);
if (!accepted('0.3.0')) throw new Error(`engines.dsh = "${range}" 不接受 0.3.0`);
if (!accepted('0.4.0-rc.1')) throw new Error(`engines.dsh = "${range}" 不接受 0.4.0-rc.1`);
if (!accepted('0.4.0')) throw new Error(`engines.dsh = "${range}" 不接受 0.4.0`);
if (!accepted('0.2.2')) throw new Error(`engines.dsh = "${range}" 不接受 0.2.2（旧宿主不该被踢掉）`);
if (accepted('0.5.0-0')) throw new Error(`engines.dsh = "${range}" 上界没卡住 0.5.0-0（升 MINOR 可能破坏）`);
if (accepted('0.5.0')) throw new Error(`engines.dsh = "${range}" 上界没卡住 0.5.0（升 MINOR 可能破坏）`);
if (accepted('0.2.1-rc.0')) throw new Error(`engines.dsh = "${range}" 下限放得太低：0.2.1-rc.0 没有 hero 座位`);
if (accepted('0.2.0')) throw new Error(`engines.dsh = "${range}" 不应接受 0.2.0`);
console.log(`✅ engines.dsh = "${range}" · 接受 0.2.2 / 0.3.0 / 0.4.0-rc.1 / 0.4.0，挡住 0.2.1-rc.0 与 0.5.0-0`);

if (stateBackup === undefined) fs.rmSync(stateFile, { force: true });
else fs.writeFileSync(stateFile, stateBackup);
console.log('\n第六轮审计全部通过 ✅');
