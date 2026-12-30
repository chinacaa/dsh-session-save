/**
 * 打开功能自检：save 出一个包 → open 回本机（应复用现有会话）→
 * open 到新 cwd（应复制一份并改写 header）→ 比对帧、清理残留。
 *
 * 运行：node plugins/dsh-session-save/test/open.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { autoCleanup, loadRoutes, makeFixture } from './fixture.mjs';

// 夹具必须先建好：index.js 在模块顶层读 DSH_HOME 决定数据根。
const fx = makeFixture();
autoCleanup(fx);
const DSH_HOME = fx.home;
const SESSIONS = fx.sessions;
const MEMORY = fx.memory;

const { mod, routes: handlers } = await loadRoutes('../index.js');
const { scanZstdFrames, zipRead, zipWrite } = mod;

const save = handlers.get('/api/session.save');
const open = handlers.get('/api/session.open');
if (save === undefined || open === undefined) {
  console.error(`✗ 路由未注册：save=${save !== undefined} open=${open !== undefined}`);
  process.exit(1);
}

const call = async (handler, query) => {
  const url = new URL(`http://127.0.0.1:3080/x?${new URLSearchParams(query).toString()}`);
  const response = await handler(new Request(url));
  return { status: response.status, body: await response.json() };
};

const listDirs = (root) => {
  try {
    return new Set(fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name));
  } catch {
    return new Set();
  }
};

/** 夹具里的目标会话 */
function pickSession() {
  return fx.session;
}

const decodeFirstLine = (file) => {
  const buf = fs.readFileSync(file);
  const frames = scanZstdFrames(buf);
  const text = zlib.zstdDecompressSync(buf.subarray(frames[0].start, frames[0].end)).toString('utf8');
  return { header: JSON.parse(text.slice(0, text.indexOf('\n'))), frames: frames.length };
};

const sessionsBefore = listDirs(SESSIONS);
const memoryBefore = listDirs(MEMORY);

const target = pickSession();
console.log(`会话：${target.id}（夹具）· ${(target.size / 1024).toFixed(1)} KB`);

const tmpDir = path.join(fx.base, `open-${Date.now()}`);
fs.mkdirSync(tmpDir, { recursive: true });
const pkg = path.join(tmpDir, 'round.dsproj');

// 保存路由只允许写到「上次用的目录」或已记住文件的目录下，测试前把 lastDir 指到本次临时目录，
// 结束时把状态文件恢复原样（原来没有就删掉）。
const stateFile = path.join(DSH_HOME, 'storages', 'session-save.json');
const stateBackup = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : undefined;
const restoreState = () => {
  if (stateBackup === undefined) fs.rmSync(stateFile, { force: true });
  else fs.writeFileSync(stateFile, stateBackup);
};
{
  const state = stateBackup === undefined ? {} : JSON.parse(stateBackup);
  state.lastDir = tmpDir;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

const failures = [];
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '✅' : '✗'} ${label}${detail === '' ? '' : ` · ${detail}`}`);
  if (!ok) failures.push(label);
};

// 1) 先存一个包
const saved = await call(save, { sessionId: target.id, path: pkg });
check(saved.body.status === 'saved', '保存出包', `${(saved.body.bytes / 1024).toFixed(1)} KB`);

// 2) 打开：本机已有同一会话 → 复用，不复制
const reused = await call(open, { path: pkg });
check(reused.body.status === 'opened', '打开（本机复用）', reused.body.message ?? '');
check(reused.body.reused === true, '判定为复用现有会话');
check(path.resolve(reused.body.target ?? '') === path.resolve(target.file), '指向原会话文件', reused.body.target ?? '');

// 3) 打开到新 cwd → 复制一份并改写 header
const newCwd = path.join(tmpDir, 'landed');
fs.mkdirSync(newCwd, { recursive: true });
const landed = await call(open, { path: pkg, cwd: newCwd });
check(landed.body.status === 'opened', '打开（新 cwd）', landed.body.message ?? '');
check(landed.body.reused !== true, '新 cwd 下不复用');

if (landed.body.status === 'opened') {
  const written = landed.body.target;
  check(fs.existsSync(written), '会话文件已落地', written);
  const src = decodeFirstLine(target.file);
  const dst = decodeFirstLine(written);
  // 本机已有同一会话（同 id + 同 createdAt）时，落到别的工作区会另开一份并换新 id，
  // 因为 id 必须在一个 DSH_HOME 内唯一。
  check(landed.body.renamed === true, '换了新 id（id 需全机唯一）');
  check(landed.body.replacedId === src.header.id, '记录原 id', String(landed.body.replacedId));
  check(dst.header.id === landed.body.sessionId, '文件里的 id 与返回一致', dst.header.id);
  check(dst.header.cwd === newCwd, 'cwd 改写为目标路径', dst.header.cwd);
  check(dst.header.createdAt === src.header.createdAt, 'createdAt 不变');
  check(dst.frames === src.frames, '帧数一致', `${dst.frames} == ${src.frames}`);

  // 帧 1..n 原字节一致（header 帧被重写）
  const a = fs.readFileSync(target.file);
  const b = fs.readFileSync(written);
  const fa = scanZstdFrames(a);
  const fb = scanZstdFrames(b);
  const restA = a.subarray(fa[1].start);
  const restB = b.subarray(fb[1].start);
  check(restA.equals(restB), '帧 1..n 原字节一致', `${restA.length} 字节`);

  // 每帧解压后文本一致
  let sameText = true;
  for (let i = 1; i < Math.min(fa.length, fb.length); i += 1) {
    const ta = zlib.zstdDecompressSync(a.subarray(fa[i].start, fa[i].end));
    const tb = zlib.zstdDecompressSync(b.subarray(fb[i].start, fb[i].end));
    if (!ta.equals(tb)) {
      sameText = false;
      break;
    }
  }
  check(sameText, '帧 1..n 解压内容一致');
  check(typeof landed.body.title === 'string' || landed.body.title === undefined, '能读出标题', String(landed.body.title));
  check((landed.body.stats?.lines ?? 0) > 0, '事件行数可读', `${landed.body.stats?.lines}`);
  // 记忆通道：打开默认是 copy（落副本），只有显式 memory=restore 才落原名
  check(landed.body.memoryMode === 'copy', '默认按 copy 处理记忆', String(landed.body.memoryMode));
  check(landed.body.memoryWritten === 0, '包里没有记忆时不写记忆', String(landed.body.memoryWritten));
}

// 3b) 显式 memory=restore 也要能正常打开（包里没记忆时是空操作，不能报错）
const restoreCwd = path.join(tmpDir, 'restore-mode');
fs.mkdirSync(restoreCwd, { recursive: true });
const restoreRun = await call(open, { path: pkg, cwd: restoreCwd, memory: 'restore' });
check(restoreRun.body.status === 'opened', 'memory=restore 也能打开', restoreRun.body.message ?? '');
check(restoreRun.body.memoryMode === 'restore', 'restore 模式被服务端识别', String(restoreRun.body.memoryMode));
check(restoreRun.body.memoryWritten === 0, 'restore 在没有记忆条目时不写盘', String(restoreRun.body.memoryWritten));

// 4) 本机没有这个 id 的会话 → 先问「打开到哪个工作区」，给了 cwd 才落地
const ZSTD_OPTS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
const foreignId = `session-${randomUUID()}`;
const entries = zipRead(fs.readFileSync(pkg));
const sessionName = [...entries.keys()].find((name) => name.startsWith('session/') && name.endsWith('.zstd'));
const rawSession = entries.get(sessionName);
const frames = scanZstdFrames(rawSession);
const headText = zlib.zstdDecompressSync(rawSession.subarray(frames[0].start, frames[0].end)).toString('utf8');
const headJson = JSON.parse(headText.slice(0, headText.indexOf('\n')));
const newline = headText.indexOf('\n');
const patchedHead = zlib.zstdCompressSync(
  Buffer.from(`${JSON.stringify({ ...headJson, id: foreignId })}\n${headText.slice(newline + 1)}`, 'utf8'),
  ZSTD_OPTS,
);
const foreignRaw = Buffer.concat([patchedHead, rawSession.subarray(frames[1].start)]);
entries.set(sessionName, foreignRaw);
const manifestEntry = entries.get('manifest.json');
if (manifestEntry !== undefined) {
  const manifest = JSON.parse(manifestEntry.toString('utf8'));
  manifest.session = { ...manifest.session, id: foreignId };
  // 换了 id 就要重算这条的指纹（不是删掉）：parts 得覆盖每个内容条目。
  if (manifest.parts !== undefined) {
    manifest.parts[sessionName] = {
      sha256: createHash('sha256').update(foreignRaw).digest('hex'),
      bytes: foreignRaw.length,
    };
  }
  entries.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
}
const foreign = path.join(tmpDir, 'foreign.dsproj');
fs.writeFileSync(
  foreign,
  zipWrite([...entries].map(([name, data]) => ({ name, data, store: name.endsWith('.zstd') }))),
);

const askWhere = await call(open, { path: foreign });
check(askWhere.body.status === 'need-workspace', '本机没有这个 id → 询问工作区', askWhere.body.status);
check(askWhere.body.sessionId === foreignId, '问的时候带上会话 id', String(askWhere.body.sessionId));
check(Array.isArray(askWhere.body.workspaces), '返回工作区列表', `${askWhere.body.workspaces?.length ?? 0} 个`);
check(
  (askWhere.body.workspaces ?? []).every((w) => typeof w.path === 'string' && typeof w.title === 'string'),
  '工作区条目有 title / path',
  (askWhere.body.workspaces ?? []).map((w) => w.title).join('、'),
);
check(askWhere.body.originalCwd === decodeFirstLine(target.file).header.cwd, '带上包里的原工作区', String(askWhere.body.originalCwd));

const wsRoute = handlers.get('/api/session.workspaces');
const listed = await wsRoute(new Request(new URL('http://127.0.0.1:3080/x')));
const listedBody = await listed.json();
check(listedBody.status === 'ok' && Array.isArray(listedBody.workspaces), '工作区路由可用', `${listedBody.workspaces?.length ?? 0} 个`);

const chosen = path.join(tmpDir, 'chosen');
fs.mkdirSync(chosen, { recursive: true });
const placed = await call(open, { path: foreign, cwd: chosen });
check(placed.body.status === 'opened', '选好工作区后打开成功', placed.body.message ?? '');
check(placed.body.sessionId === foreignId, 'id 保持（本机本来没有）', String(placed.body.sessionId));
if (placed.body.status === 'opened') {
  const dst = decodeFirstLine(placed.body.target);
  check(dst.header.cwd === chosen, 'cwd 是选定的工作区', dst.header.cwd);
}

// 5) 错误路径
const missing = await call(open, { path: path.join(tmpDir, 'nope.dsproj') });
check(missing.status === 404 && missing.body.status === 'error', '不存在的文件报 404', missing.body.message ?? '');

// 6) 清理
const sessionsAfter = listDirs(SESSIONS);
for (const name of sessionsAfter) {
  if (sessionsBefore.has(name)) continue;
  fs.rmSync(path.join(SESSIONS, name), { recursive: true, force: true });
}
const memoryAfter = listDirs(MEMORY);
for (const name of memoryAfter) {
  if (memoryBefore.has(name)) continue;
  fs.rmSync(path.join(MEMORY, name), { recursive: true, force: true });
}
// ── R10：路由层的 500 不许把内部文本带出去 ────────────────────────────
// 为什么用伪 Request：`handleOpen`/`handleSave` 内部都有自己的 try/catch，业务错误
// 一律被它们转成带 status 的响应，根本到不了路由层。能漏到路由层的只有「handler 自己
// 在 try 之外就抛了」这类故障——比如 URL 解析失败。这里正好用它：requestGate 对坏 URL
// 是宽容的（`new URL` 失败就当没有 host，退回看 headers），`handleOpen` 里那句
// `new URL(request.url)` 却会抛。于是异常确实走到 apply 的 catch，能验到文案。
{
  const bogus = { url: 'not a valid url', headers: new Headers({ host: '127.0.0.1:3080' }) };
  const response = await handlers.get('/api/session.open')(bogus);
  const body = await response.json();
  const text = String(body?.message ?? '');
  check(response.status === 500, 'R10 未捕获异常回 500', `HTTP ${response.status}`);
  check(text === '内部错误，详见日志', 'R10 500 的 message 是固定文案', text);
  check(
    !/[A-Za-z]:[\/]/.test(text) && !text.includes('\\') && !text.includes('ENOENT') && !text.includes('Invalid URL'),
    'R10 500 文案里没有盘符 / 反斜杠 / 内部错误关键词',
    text,
  );
}

// ── R10：workspaces 路由结构坏了也只返回空表，不冒 500 ────────────────
{
  const file = path.join(DSH_HOME, 'storages', 'workspace.json');
  const backup = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
  try {
    const response = await handlers.get('/api/session.workspaces')(
      new Request('http://127.0.0.1:3080/api/session.workspaces'),
    );
    const body = await response.json();
    check(response.status === 200, 'R10 workspaces 读坏了也回 200 不冒 500', `HTTP ${response.status}`);
    check(Array.isArray(body?.workspaces) && body.workspaces.length === 0, 'R10 workspaces 退回空表', JSON.stringify(body?.workspaces));
  } finally {
    if (backup === undefined) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, backup);
  }
}

// ── 0.4.0：工作区清单读 v3（defaultEnvironmentId → environments.resources）──
{
  const file = path.join(DSH_HOME, 'storages', 'workspace.json');
  const backup = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      tables: {
        workspaces: {
          'ws-v3': { title: '三版工作区', defaultEnvironmentId: 'env-1', sessionIds: ['s-1'] },
          'ws-legacy': { title: '二版旧条目', path: tmpDir, sessionIds: [] },
          'ws-blank': { title: '环境缺失', defaultEnvironmentId: 'missing', sessionIds: [] },
        },
        environments: {
          'env-1': { resources: [{ kind: 'dir', path: tmpDir }] },
        },
      },
    }),
    'utf8',
  );
  try {
    const response = await handlers.get('/api/session.workspaces')(
      new Request('http://127.0.0.1:3080/api/session.workspaces'),
    );
    const body = await response.json();
    const list = Array.isArray(body?.workspaces) ? body.workspaces : [];
    const v3 = list.find((w) => w.id === 'ws-v3');
    const legacy = list.find((w) => w.id === 'ws-legacy');
    check(response.status === 200, 'v3 工作区清单返回 200', `HTTP ${response.status}`);
    check(
      v3 !== undefined && v3.path === tmpDir && v3.exists === true && v3.title === '三版工作区',
      'v3 工作区从 defaultEnvironmentId 解析主目录',
      JSON.stringify(v3),
    );
    check(legacy !== undefined && legacy.path === tmpDir && legacy.exists === true, '二版 path 字段兼容保留', JSON.stringify(legacy));
    check(list.every((w) => w.id !== 'ws-blank'), '环境缺失的条目被跳过、不猜路径', JSON.stringify(list));
  } finally {
    if (backup === undefined) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, backup);
  }
}

// ── 0.4.0：导入后把会话挂回所选工作区（workspaceRegistry）──────────────
{
  const callsA = [];
  const callsB = [];
  const wsA = {
    id: 'ws-a',
    async attachSession(id) {
      callsA.push(id);
      if (callsA.length === 1) throw new Error(`cannot validate session '${id}': session persistence holds no such session`);
    },
  };
  const wsB = {
    id: 'ws-b',
    async attachSession(id) {
      callsB.push(id);
    },
  };
  const registry = {
    get: (id) => (id === 'ws-a' ? wsA : undefined),
    resolveByPath: async (dir) => (dir === tmpDir ? wsB : undefined),
  };
  const ctx = { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) };

  const retried = await mod.attachSessionInDsh(ctx, 'session-1', { workspaceId: 'ws-a', cwd: tmpDir });
  check(
    retried.attached === true && retried.workspaceId === 'ws-a' && callsA.length === 2 && callsB.length === 0,
    '指定工作区 id 优先：索引未就绪时重试后挂上',
    JSON.stringify(retried) + ` · callsA=${callsA.length}`,
  );

  const byPath = await mod.attachSessionInDsh(ctx, 'session-2', { cwd: tmpDir });
  check(
    byPath.attached === true && byPath.workspaceId === 'ws-b' && callsB.includes('session-2'),
    '没有工作区 id 时按目录 resolveByPath 挂第一个',
    JSON.stringify(byPath),
  );

  const unknown = await mod.attachSessionInDsh(ctx, 'session-3', { workspaceId: 'nope' });
  check(unknown.skipped === 'no-workspace', '工作区不存在时不瞎挂', JSON.stringify(unknown));

  const noService = await mod.attachSessionInDsh({}, 'session-4', { cwd: tmpDir });
  check(noService.skipped === 'no-service', '旧宿主没有 workspaceRegistry 时跳过', JSON.stringify(noService));

  let always = 0;
  const ownedErr = await mod.attachSessionInDsh(
    {
      get: () => ({
        get: () => ({
          id: 'ws-c',
          async attachSession() {
            always += 1;
            throw new Error("cannot attach session 'session-5': workspace 'ws-other' already accounts it");
          },
        }),
      }),
    },
    'session-5',
    { workspaceId: 'ws-c' },
  );
  check(
    typeof ownedErr.error === 'string' && always === 1,
    '被别的工作区占着不重试，只回 error',
    JSON.stringify(ownedErr) + ` · calls=${always}`,
  );

  // 0.4 起目录还没有工作区记录时，导入后补建一个挂上。
  const created = [];
  const wsNew = { id: 'ws-new', async attachSession() {} };
  const createdResult = await mod.attachSessionInDsh(
    {
      get: () => ({
        get: () => undefined,
        resolveByPath: async () => undefined,
        create: async (dir, title) => {
          created.push({ dir, title });
          return wsNew;
        },
      }),
    },
    'session-6',
    { cwd: tmpDir },
  );
  check(
    createdResult.attached === true &&
      createdResult.workspaceId === 'ws-new' &&
      created.length === 1 &&
      created[0].dir === tmpDir,
    '目录没有工作区记录时补建并挂上',
    JSON.stringify(createdResult) + ` · created=${JSON.stringify(created)}`,
  );

  // 经路由走一遍：真实 apply 把 hooks.attachWorkspace 接进 openFromQuery。
  const routes2 = new Map();
  mod.apply({
    connection: {
      fetch: {
        register: (spec) => {
          routes2.set(spec.path, spec.fetch);
        },
      },
    },
    get: (name) => (name === 'workspaceRegistry' ? registry : undefined),
  });
  const url = new URL('http://127.0.0.1:3080/x');
  url.searchParams.set('path', pkg);
  // 用会话自己的原 cwd：同 id + 同 createdAt + 同 cwd → 复用，不新建会话目录，
  // 否则会绕过前面那段「删掉本次新建的 project 目录」的收尾。
  url.searchParams.set('cwd', target.header.cwd);
  url.searchParams.set('workspaceId', 'ws-a');
  url.searchParams.set('onConflict', 'reuse');
  const response = await routes2.get('/api/session.open')(new Request(url));
  const body = await response.json();
  check(
    response.status === 200 &&
      body.status === 'opened' &&
      body.workspaceAttach?.attached === true &&
      body.workspaceAttach?.workspaceId === 'ws-a' &&
      callsA.length === 3,
    'open 路由把 workspaceId 传给 attachSession 并回执 workspaceAttach',
    `HTTP ${response.status} · ${JSON.stringify(body.workspaceAttach)}`,
  );
}

fs.rmSync(tmpDir, { recursive: true, force: true });
restoreState();
check(listDirs(SESSIONS).size === sessionsBefore.size, '会话目录已复原', `${listDirs(SESSIONS).size} 个`);
check(listDirs(MEMORY).size === memoryBefore.size, '记忆目录已复原', `${listDirs(MEMORY).size} 个`);

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 项失败：${failures.join('、')}`);
  process.exit(1);
}
console.log('\n✅ open 自检通过');
