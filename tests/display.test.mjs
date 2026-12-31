// dsh-skill-mcp-list —— 页面数据展示专项测试（display QA 第 1 轮）
//
// 测试计划（TP-R1）覆盖面与判定标准：
//   A. 统计卡：四张卡的数值、副文案、0 值、长工作目录截断（70/71 字符边界）
//   B. Skill 卡：名称/状态/归属徽标/来源/描述/路径齐全；禁用态 is-off + 徽标压暗；
//      只读徽标 + toggleReason；用户在前、组内名称升序
//   C. MCP 卡：传输方式/工具数/Fiber 六态/只读 readOnlyReason/stdio 命令与 http URL
//   D. 搜索与筛选：名称/描述/来源/提供方命中、大小写不敏感、空态区分、归属筛选计数
//   E. 边界与异常：字段缺失、undefined 泄露、超长字符串、HTML 片段、CRLF、
//      归属判定与 core.skillOrigin 一致性
//   F. 弹窗：Skill/MCP 详情字段完整性、env/headers 只露键名与 [redacted]、
//      提交失败表单保留且无 toast、详情请求失败 toast
//   G. 主题令牌：颜色全部走 CSS 变量、无硬编码 rgb/hsl、alias 令牌齐备
//   H. 刷新失败：已加载数据应保留（缺陷复现用例）
//
// 生产者-消费者比对：TP-S6 / TP-M5 直接以 lib/core.mjs 的投影产出驱动渲染，
// 核对 client.js 实际读取与展示的字段。
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { projectSkills, projectMcpServer, summarize, skillOrigin } from '../lib/core.mjs';

const CLIENT = join(import.meta.dirname, '..', 'lib', 'client.js');

// ---------------------------------------------------------------------------
// 最小 React 垫片（与 client-cards.test.mjs 同源，保留 props 供断言）
// ---------------------------------------------------------------------------
function createReactShim() {
  let states = [];
  let refs = [];
  let cursor = 0;
  let effects = [];
  const cleanups = [];

  const reset = () => { cursor = 0; effects = []; };

  const MAX_DEPTH = 24;

  const renderNode = (node, depth) => {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((c) => renderNode(c, depth)).filter((c) => c !== null);
    if (typeof node.type === 'function' && depth < MAX_DEPTH) {
      const produced = node.type(node.props ?? {});
      return renderNode(produced, depth + 1);
    }
    return {
      type: node.type,
      props: node.props ?? {},
      children: (node.children ?? []).map((c) => renderNode(c, depth + 1)).filter((c) => c !== null),
    };
  };

  const react = {
    createElement(type, props, ...children) {
      const flat = [];
      const push = (c) => {
        if (Array.isArray(c)) c.forEach(push);
        else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
      };
      children.forEach(push);
      return { type, props: props || {}, children: flat };
    },
    useState(init) {
      const i = cursor++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
    },
    useCallback(fn) { cursor++; return fn; },
    useEffect(fn) { cursor++; effects.push(fn); },
    useRef(init) {
      const i = cursor++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
  };

  const collectStatic = (node, out = []) => {
    if (node === null || node === undefined || node === false) return out;
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
    if (Array.isArray(node)) { node.forEach((c) => collectStatic(c, out)); return out; }
    if (node.children) node.children.forEach((c) => collectStatic(c, out));
    return out;
  };

  const render = async (Component) => {
    let tree;
    let previous = null;
    for (let i = 0; i < 10; i += 1) {
      reset();
      tree = renderNode(Component(), 0);
      for (const fn of effects) {
        const cleanup = fn();
        if (typeof cleanup === 'function') cleanups.push(cleanup);
      }
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      const text = JSON.stringify(collectStatic(tree));
      if (text === previous) break;
      previous = text;
    }
    return tree;
  };

  return { react, render, reset, cleanups };
}

function byClass(node, token, out = []) {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((c) => byClass(c, token, out)); return out; }
  const cls = node.props && node.props.className;
  if (typeof cls === 'string' && cls.split(/\s+/).includes(token)) out.push(node);
  if (node.children) node.children.forEach((c) => byClass(c, token, out));
  return out;
}

function collectText(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { node.forEach((c) => collectText(c, out)); return out; }
  if (node.children) node.children.forEach((c) => collectText(c, out));
  return out;
}

function byId(node, id, out = []) {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((c) => byId(c, id, out)); return out; }
  if (node.props && node.props.id === id) out.push(node);
  if (node.children) node.children.forEach((c) => byId(c, id, out));
  return out;
}

function walk(node, fn) {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((c) => walk(c, fn)); return; }
  fn(node);
  if (node.children) node.children.forEach((c) => walk(c, fn));
}

// ---------------------------------------------------------------------------
// bundle 加载与页面挂载
// ---------------------------------------------------------------------------
async function loadBundle(shim, options = {}) {
  const injected = [];
  const calls = [];
  const elements = {};
  let registration = null;

  globalThis.window = {
    __ModuleLoader__: { load(reg) { registration = reg; } },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    createElement() { return { dataset: {}, textContent: '', remove() {} }; },
    head: { appendChild(el) { injected.push(el); } },
    getElementById(id) { return elements[id] ?? null; },
  };

  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
    if (options.fetch) return options.fetch(url, init);
    return { ok: true, status: 200, async json() { return options.getSnapshot(); } };
  };

  await import(pathToFileURL(CLIENT).href + '?v=' + Date.now() + ':' + Math.random());
  const exports = registration.factory((spec) => {
    if (spec === 'react') return shim.react;
    throw new Error('测试垫片未提供模块: ' + spec);
  });
  return { exports, injected, calls, elements };
}

function mountPage(exports) {
  const regs = [];
  exports.apply({
    effect(fn) { fn(); },
    slots: { inject(_n, fn) { fn(); }, register(options, component) { regs.push({ options, component }); } },
  });
  const found = regs.find((r) => r.options.name === 'main');
  assert.ok(found, '必须注册 main 槽位');
  return found.component;
}

async function openInstallModal(shim, Page) {
  let tree = await shim.render(Page);
  byClass(tree, 'sml-btn--primary').find((b) => collectText(b).join('').includes('添加')).props.onClick();
  tree = await shim.render(Page);
  byClass(tree, 'sml-segBtn')[0].props.onClick();
  return shim.render(Page);
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------
function skillUser(name, extra = {}) {
  return {
    name, description: name + ' 描述', provider: 'filesystem', source: 'user-dsh',
    path: 'E:/skills/' + name + '/SKILL.md', enabled: true, toggleable: true,
    modelInvocable: true, userInvocable: true, ...extra,
  };
}

function baseSnapshot() {
  return {
    ok: true,
    generatedAt: Date.now(),
    cwd: 'E:/WorkSpace/Projects/dsh',
    view: { scopeKind: 'session', globalOnly: false },
    summary: {
      skills: { total: 2, enabled: 1, disabled: 1, toggleable: 2, system: 1, user: 1, providers: ['filesystem', 'dsh-office'], sources: ['user-dsh', 'bundled'] },
      mcp: { total: 1, enabled: 1, disabled: 0, toggleable: 1, tools: 3, transports: ['streamable-http'] },
    },
    skills: [
      skillUser('archify'),
      { name: 'office-docx', description: 'Word 文档。', provider: 'dsh-office', source: 'bundled', origin: 'system', path: null, enabled: false, toggleable: false, toggleReason: '提供方未暴露指令文件路径' },
    ],
    mcpServers: [
      {
        entryId: 'mcp-dbx', serverName: 'dbx-mcp', moduleName: '@deepseek-ai/dsh-mcp-client',
        transport: 'streamable-http', enabled: true, fiberPhase: 'active', toggleable: true,
        patchId: 'patch-dbx', readOnlyReason: null, toolCount: 3,
        toolNames: ['mcp__dbx-mcp__a', 'mcp__dbx-mcp__b', 'mcp__dbx-mcp__c'],
        toolCallTimeoutMs: 60000, failOnStartupError: false, reconnect: null, maxInstructionBytes: null,
        connection: { kind: 'streamable-http', url: 'http://192.168.0.100:9005/mcp', headers: [{ name: 'Authorization', value: '[redacted]' }] },
      },
    ],
    capabilities: { skillToggle: true, skillInstall: true, mcpToggle: true, mcpConfigure: true, detail: true },
  };
}

// ===========================================================================
// A. 统计卡
// ===========================================================================
test('[TP-A1] 统计卡：四张卡数值、归属拆分、启用拆分、工作目录与视角提示', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const stats = byClass(tree, 'sml-stat');
  assert.equal(stats.length, 4, '应有四张统计卡');
  const keys = stats.map((c) => collectText(byClass(c, 'sml-cardK')[0]).join(''));
  assert.deepEqual(keys, ['Skill 总数', 'MCP 服务器', 'MCP 工具', '工作目录']);
  const values = stats.map((c) => collectText(byClass(c, 'sml-cardV')[0]).join(''));
  assert.deepEqual(values, ['2', '1', '3', 'E:/WorkSpace/Projects/dsh']);
  const extras = stats.map((c) => collectText(byClass(c, 'sml-cardX')[0]).join(''));
  assert.ok(extras[0].includes('用户 1') && extras[0].includes('系统 1'), 'Skill 卡副文案给出归属拆分');
  assert.ok(extras[1].includes('启用 1') && extras[1].includes('禁用 0'), 'MCP 卡副文案给出启停拆分');
  assert.equal(extras[3], '项目级 Skill 的发现根', '非 globalOnly 视角不给降级提示');
});

test('[TP-A2] 统计卡：全 0 值渲染 "0" 与两种空态文案', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [];
  snap.mcpServers = [];
  snap.summary = {
    skills: { total: 0, enabled: 0, disabled: 0, toggleable: 0, system: 0, user: 0, providers: [], sources: [] },
    mcp: { total: 0, enabled: 0, disabled: 0, toggleable: 0, tools: 0, transports: [] },
  };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const values = byClass(tree, 'sml-stat').map((c) => collectText(byClass(c, 'sml-cardV')[0]).join(''));
  assert.deepEqual(values, ['0', '0', '0', 'E:/WorkSpace/Projects/dsh'], '0 值必须显示为 "0" 而不是空白');
  const text = collectText(tree).join(' ');
  assert.ok(text.includes('用户 0 · 系统 0'));
  assert.ok(text.includes('启用 0 · 禁用 0'));
  assert.ok(text.includes('当前没有发现任何 Skill。'), '空 Skill 列表空态');
  // 切到 MCP 标签页验证空态
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  const mcpTree = await shim.render(Page);
  assert.ok(collectText(mcpTree).join(' ').includes('当前 profile 未配置任何 MCP 服务器。'), '空 MCP 列表空态');
});

test('[TP-A3] 统计卡：工作目录 70 字符不截断、71 字符按尾部 69 字符加省略号', async () => {
  const cwd70 = 'E:/' + 'a'.repeat(67);
  const cwd71 = 'E:/' + 'a'.repeat(68);
  assert.equal(cwd70.length, 70);
  assert.equal(cwd71.length, 71);

  for (const [cwd, expected] of [[cwd70, cwd70], [cwd71, '…' + cwd71.slice(cwd71.length - 69)]]) {
    const shim = createReactShim();
    const snap = baseSnapshot();
    snap.cwd = cwd;
    const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
    const Page = mountPage(exports);
    const tree = await shim.render(Page);
    const cwdCard = byClass(tree, 'sml-stat')[3];
    const shown = collectText(byClass(cwdCard, 'sml-cardV')[0]).join('');
    assert.equal(shown, expected, 'cwd=' + cwd.length + ' 字符的截断结果');
  }
});

test('[TP-B1] 边界：summary 为空对象时统计卡不得整页崩溃（复现 TP-R1-01）', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.summary = {}; // 宿主异常时可能出现的不完整统计块
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  // 期望：不抛错，统计卡按 0 兜底。当前实现在 client.js:966 直接读
  // summary.skills.total，会抛 TypeError 导致整页白屏。
  const tree = await shim.render(Page);
  const values = byClass(tree, 'sml-stat').map((c) => collectText(byClass(c, 'sml-cardV')[0]).join(''));
  assert.deepEqual(values, ['0', '0', '0', 'E:/WorkSpace/Projects/dsh']);
});

// ===========================================================================
// B. Skill 卡
// ===========================================================================
test('[TP-S1] Skill 卡：名称/状态/归属/来源/描述/路径齐全且用户在前', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const items = byClass(tree, 'sml-item');
  assert.equal(items.length, 2);
  const [userCard, sysCard] = items.map((c) => ({
    text: collectText(c).join(''),
    name: collectText(byClass(c, 'sml-itemName')[0]).join(''),
  }));
  assert.equal(userCard.name, 'archify', '用户 skill 必须排第一');
  assert.equal(sysCard.name, 'office-docx');
  assert.ok(userCard.text.includes('已启用'));
  assert.ok(userCard.text.includes('用户'));
  assert.ok(userCard.text.includes('filesystem') && userCard.text.includes('user-dsh'), '提供方与来源标签');
  assert.ok(userCard.text.includes('archify 描述'));
  assert.ok(userCard.text.includes('E:/skills/archify/SKILL.md'));
  assert.ok(sysCard.text.includes('系统'));
  // 描述节点 title 携带完整文本
  const desc = byClass(items[0], 'sml-itemDesc')[0];
  assert.equal(desc.props.title, 'archify 描述');
  // 路径节点 title 携带完整路径
  const path = byClass(items[0], 'sml-itemPath')[0];
  assert.equal(path.props.title, 'E:/skills/archify/SKILL.md');
});

test('[TP-S2] Skill 卡：禁用态 is-off、状态标签"已禁用"、归属徽标压暗 sml-tag--dim', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const items = byClass(tree, 'sml-item');
  const disabledCard = items.find((c) => collectText(c).join('').includes('office-docx'));
  assert.ok(disabledCard.props.className.includes('is-off'), '禁用卡片带 is-off');
  assert.ok(collectText(disabledCard).join('').includes('已禁用'));
  const badge = byClass(disabledCard, 'sml-tag--sys')[0];
  assert.ok(badge, '系统徽标存在');
  assert.ok(badge.props.className.includes('sml-tag--dim'), '禁用时归属徽标必须压暗');
  // 启用的用户徽标不压暗
  const userBadge = byClass(items.find((c) => collectText(c).join('').includes('archify')), 'sml-tag--user')[0];
  assert.ok(!userBadge.props.className.includes('sml-tag--dim'));
});

test('[TP-S3] Skill 卡：只读徽标 + toggleReason 提示 + 开关禁用', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const sysCard = byClass(tree, 'sml-item').find((c) => collectText(c).join('').includes('office-docx'));
  const ro = byClass(sysCard, 'sml-tag').find((t) => collectText(t).join('') === '只读');
  assert.ok(ro, '不可切换的 skill 必须有只读徽标');
  assert.equal(ro.props.title, '提供方未暴露指令文件路径', '只读原因必须进 title');
  const sw = byClass(sysCard, 'sml-sw')[0];
  assert.equal(sw.props.disabled, true, '只读 skill 的开关必须禁用');
});

test('[TP-S4] Skill 排序：用户组在前、组内名称升序（带 origin 字段）', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [
    skillUser('zeta', { origin: 'user' }),
    { name: 'beta-sys', description: 'B', provider: 'dsh-office', source: 'bundled', origin: 'system', path: null, enabled: true, toggleable: false },
    skillUser('alpha', { origin: 'user' }),
    { name: 'alpha-sys', description: 'A', provider: 'dsh-office', source: 'bundled', origin: 'system', path: null, enabled: true, toggleable: false },
  ];
  snap.summary.skills.total = 4;
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const names = byClass(tree, 'sml-item').map((c) => collectText(byClass(c, 'sml-itemName')[0]).join(''));
  assert.deepEqual(names, ['alpha', 'zeta', 'alpha-sys', 'beta-sys'], '用户在前且两组各自升序');
});

test('[TP-S5] Skill 卡：描述缺失显示"（无描述）"，字段 null 不崩溃', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [{ name: 'bare', description: null, provider: 'filesystem', source: 'user-dsh', path: null, enabled: true, toggleable: true }];
  snap.summary.skills = { total: 1, enabled: 1, disabled: 0, toggleable: 1, system: 0, user: 1, providers: [], sources: [] };
  snap.mcpServers = [];
  snap.summary.mcp = { total: 0, enabled: 0, disabled: 0, toggleable: 0, tools: 0, transports: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const card = byClass(tree, 'sml-item')[0];
  const text = collectText(card).join('');
  assert.ok(text.includes('（无描述）'), '空描述占位');
  assert.ok(text.includes('—'), 'null 路径显示占位符');
  const desc = byClass(card, 'sml-itemDesc')[0];
  assert.ok(desc.props.title == null, '空描述不给 title（null/undefined 均可）');
});

test('[TP-S6] 生产者-消费者：core.projectSkills 投影字段逐一在卡片与详情出现', async () => {
  const shim = createReactShim();
  // 用 core 的投影产出驱动渲染：原始摘要 → projectSkills → 快照
  const raw = [
    { name: 'my-skill', description: '自己写的技能', whenToUse: '当用户要求演示时', provider: 'filesystem', source: 'project-dsh', path: 'E:/p/.dsh/skills/my-skill/SKILL.md', resourceBase: { kind: 'directory', path: 'E:/p/.dsh/skills/my-skill' }, invocation: { modelInvocable: true, userInvocable: false } },
  ];
  const skills = projectSkills(raw);
  const servers = projectMcpServer !== undefined ? [] : [];
  const snap = {
    ok: true, generatedAt: 0, cwd: 'E:/p',
    view: { scopeKind: 'agent', globalOnly: false },
    summary: summarize(skills, servers),
    skills, mcpServers: servers,
    capabilities: { skillToggle: true, skillInstall: true, mcpToggle: true, mcpConfigure: true, detail: true },
  };
  const { exports, calls } = await loadBundle(shim, {
    getSnapshot: () => snap,
    fetch: async (url, init) => {
      if (init && init.method === 'POST') {
        return { ok: true, status: 200, async json() { return { ...skills[0], content: '# 正文', contentBytes: 8, metadata: null }; } };
      }
      return { ok: true, status: 200, async json() { return snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);

  const card = byClass(tree, 'sml-item')[0];
  const text = collectText(card).join('');
  assert.ok(text.includes('my-skill'), 'name');
  assert.ok(text.includes('自己写的技能'), 'description');
  assert.ok(text.includes('用户'), 'origin=project-dsh 判为用户');
  assert.ok(text.includes('filesystem') && text.includes('project-dsh'), 'provider/source 标签');
  assert.ok(text.includes('E:/p/.dsh/skills/my-skill/SKILL.md'), 'path');
  assert.ok(collectText(tree).join('').includes('Skill（1）'), 'tab 计数与列表一致');
  assert.ok(collectText(tree).join('').includes('用户 1 · 系统 0'), '统计卡与 summarize 一致');

  // 详情：modelInvocable / userInvocable / 资源目录 / 正文
  byClass(card, 'sml-btn').find((b) => collectText(b).join('') === '详情').props.onClick();
  tree = await shim.render(Page);
  const detail = collectText(byClass(tree, 'sml-modal')[0]).join('');
  assert.ok(detail.includes('模型可调用') && detail.includes('是'), 'modelInvocable 展示');
  assert.ok(detail.includes('用户可调用') && detail.includes('否'), 'userInvocable 展示');
  assert.ok(detail.includes('E:/p/.dsh/skills/my-skill'), 'resourceBase.path 展示');
  assert.ok(detail.includes('# 正文'), 'content 展示');
  assert.ok(detail.includes('2.0 KB') || detail.includes('8 B'), 'contentBytes 人性化展示');
  // 第 1 轮修复 TP-R1-06（client.js:757）：详情弹窗新增「使用时机」行，取 core.mjs:241 产出的 whenToUse。
  assert.ok(detail.includes('使用时机'), '详情必须出现「使用时机」行');
  assert.ok(detail.includes('当用户要求演示时'), 'whenToUse 文本必须展示');
  assert.ok(calls.some((c) => c.body && c.body.action === 'detail'), '详情走宿主 detail 接口');
});

// ===========================================================================
// C. MCP 卡
// ===========================================================================
test('[TP-M1] MCP 卡：传输/工具数/Fiber/条目 id 齐全', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const card = byClass(tree, 'sml-item')[0];
  const text = collectText(card).join('');
  assert.ok(text.includes('dbx-mcp'));
  assert.ok(text.includes('已启用'));
  assert.ok(text.includes('streamable-http'), '传输方式');
  assert.ok(text.includes('3 个工具'), '已注册工具数');
  assert.ok(text.includes('运行中'), 'fiberPhase=active → 运行中');
  assert.ok(text.includes('http://192.168.0.100:9005/mcp'), 'URL 描述行');
  assert.ok(text.includes('mcp-dbx'), 'entryId 脚注');
  assert.ok(byClass(card, 'sml-btn--sm').some((b) => collectText(b).join('') === '配置'), 'caps.mcpConfigure=true 时有配置按钮');
});

test('[TP-M2] phaseTag 六态映射：active/failed/null/pending/loading/unloading', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const phases = ['active', 'failed', null, 'pending', 'loading', 'unloading', 'weird-state'];
  snap.mcpServers = phases.map((phase, i) => ({
    entryId: 'e' + i, serverName: 'srv-' + (phase ?? 'null'), transport: 'stdio',
    enabled: true, fiberPhase: phase, toggleable: true, toolCount: 0, toolNames: [],
    connection: { kind: 'stdio', command: 'node', args: [], cwd: null, env: [] },
  }));
  snap.summary.mcp.total = phases.length;
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const text = collectText(tree).join(' ');
  assert.ok(text.includes('运行中'), 'active');
  assert.ok(text.includes('加载失败'), 'failed');
  assert.ok(text.includes('未加载'), 'null');
  // 第 1 轮修复 TP-R1-05（client.js:287-288）：中间态映射中文，未知 phase 回退原文。
  const midMap = { pending: '等待中', loading: '加载中', unloading: '卸载中' };
  for (const [p, cn] of Object.entries(midMap)) {
    assert.ok(text.includes('srv-' + p) && byClass(tree, 'sml-tag').some((t) => collectText(t).join('') === cn), '中间态 ' + p + ' 必须映射为「' + cn + '」');
  }
  assert.ok(byClass(tree, 'sml-tag').some((t) => collectText(t).join('') === 'weird-state'), '未知 phase 必须回退原文展示');
  const errTag = byClass(tree, 'sml-item').map((c) => byClass(c, 'sml-tag--err').length > 0);
  assert.equal(errTag.filter(Boolean).length, 1, '仅 failed 态使用错误色标签');
});

test('[TP-M3] MCP 卡：toggleable=false + readOnlyReason → 只读徽标、title、开关禁用', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.mcpServers = [{
    entryId: 'mcp-ro', serverName: 'ro-mcp', transport: 'stdio', enabled: true, fiberPhase: 'active',
    toggleable: false, readOnlyReason: 'profile 配置为只读来源', toolCount: 2, toolNames: ['a', 'b'],
    connection: { kind: 'stdio', command: 'node', args: ['-y'], cwd: null, env: [] },
  }];
  snap.summary.mcp = { total: 1, enabled: 1, disabled: 0, toggleable: 0, tools: 2, transports: ['stdio'] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const card = byClass(tree, 'sml-item')[0];
  const ro = byClass(card, 'sml-tag').find((t) => collectText(t).join('') === '只读');
  assert.ok(ro, '只读徽标');
  assert.equal(ro.props.title, 'profile 配置为只读来源', 'readOnlyReason 必须进 title');
  assert.equal(byClass(card, 'sml-sw')[0].props.disabled, true, '只读 MCP 开关禁用');
});

test('[TP-M4] MCP 卡：stdio 命令+参数展示、http URL 展示（脱敏 fixture）', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.mcpServers = [
    {
      entryId: 'mcp-ct', serverName: 'chrome-devtools', transport: 'stdio', enabled: true, fiberPhase: 'active',
      toggleable: true, toolCount: 30, toolNames: [],
      connection: { kind: 'stdio', command: 'node', args: ['-y', 'server.js'], cwd: 'D:/w', env: [{ name: 'API_TOKEN', value: '[redacted]' }] },
    },
    {
      entryId: 'mcp-sy', serverName: 'siyuan', transport: 'streamable-http', enabled: false, fiberPhase: null,
      toggleable: true, toolCount: 5, toolNames: [],
      connection: { kind: 'streamable-http', url: 'https://api.example.com/mcp?token=REDACTED', headers: [] },
    },
  ];
  snap.summary.mcp = { total: 2, enabled: 1, disabled: 1, toggleable: 2, tools: 35, transports: ['stdio', 'streamable-http'] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const cards = byClass(tree, 'sml-item');
  const ctText = collectText(cards.find((c) => collectText(c).join('').includes('chrome-devtools'))).join('');
  assert.ok(ctText.includes('node -y server.js'), 'stdio 描述行 = 命令 + 参数');
  const syCard = cards.find((c) => collectText(c).join('').includes('siyuan'));
  const syText = collectText(syCard).join('');
  assert.ok(syText.includes('https://api.example.com/mcp?token=REDACTED'), 'http 描述行 = 脱敏 URL');
  assert.ok(syText.includes('已禁用') && syCard.props.className.includes('is-off'));
  assert.ok(syText.includes('未加载'), '禁用条目 fiberPhase=null → 未加载');
});

test('[TP-M5] 生产者-消费者：core.projectMcpServer + summarize 投影字段在卡片与详情出现', async () => {
  const shim = createReactShim();
  const rawEntry = {
    entryId: 'include:mcp-fs', moduleName: '@deepseek-ai/dsh-mcp-client',
    config: {
      // serverName 在 config 内：readMcpEntries 只透传 config，core.mjs:276 读 config.serverName
      serverName: 'fs-mcp',
      transport: 'stdio', command: 'node server.js', args: ['--root', 'E:/data'], cwd: 'E:/w',
      env: { API_TOKEN: 'secret-value', HOME: '/home/u' }, toolCallTimeoutMs: 45000,
      failOnStartupError: true, maxInstructionBytes: 2048,
    },
    enabled: true, fiberPhase: 'active', patchId: 'patch-fs', readOnlyReason: null,
    toolNames: ['mcp__fs-mcp__read', 'mcp__fs-mcp__write'],
  };
  const server = projectMcpServer(rawEntry);
  const servers = [server];
  const skills = [];
  const snap = {
    ok: true, generatedAt: 0, cwd: 'E:/w',
    view: { scopeKind: 'preset', globalOnly: true },
    summary: summarize(skills, servers),
    skills, mcpServers: servers,
    capabilities: { skillToggle: true, skillInstall: true, mcpToggle: true, mcpConfigure: true, detail: true },
  };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const card = byClass(tree, 'sml-item')[0];
  const text = collectText(card).join('');
  assert.ok(text.includes('fs-mcp'), 'serverName');
  assert.ok(text.includes('stdio'), 'transport');
  assert.ok(text.includes('2 个工具'), 'toolCount 来自 toolNames.length');
  assert.ok(text.includes('node server.js --root E:/data'), 'command+args 描述行');
  assert.ok(text.includes('mcp-fs'), 'entryId 脚注');
  // 统计卡与 summarize 一致
  const statsText = collectText(tree).join(' ');
  assert.ok(statsText.includes('MCP（1）'));
  assert.ok(statsText.includes('启用 1 · 禁用 0'));

  // 详情：模块/配置目标/超时/指令上限/启动失败/env 键名脱敏/工具列表
  byClass(card, 'sml-btn').find((b) => collectText(b).join('') === '详情').props.onClick();
  tree = await shim.render(Page);
  const detail = collectText(byClass(tree, 'sml-modal')[0]).join('');
  assert.ok(detail.includes('fs-mcp'), '服务器名');
  assert.ok(detail.includes('include:mcp-fs'), 'Loader 条目');
  assert.ok(detail.includes('@deepseek-ai/dsh-mcp-client'), '模块');
  assert.ok(detail.includes('patch-fs'), '配置目标 patchId');
  assert.ok(detail.includes('45000 ms'), '工具调用超时');
  assert.ok(detail.includes('2.0 KB'), '指令上限人性化');
  assert.ok(detail.includes('是'), '启动失败即拒绝');
  assert.ok(detail.includes('--root E:/data'), '参数行');
  assert.ok(detail.includes('E:/w'), '工作目录');
  assert.ok(detail.includes('API_TOKEN = [redacted]') && detail.includes('HOME = [redacted]'), 'env 仅键名 + [redacted]');
  assert.ok(!detail.includes('secret-value'), 'env 原值不得出现');
  assert.ok(detail.includes('mcp__fs-mcp__read') && detail.includes('mcp__fs-mcp__write'), '工具名列表');
  assert.ok(detail.includes('已注册工具（2）'), '工具计数标题');
});

// ===========================================================================
// D. 搜索与筛选
// ===========================================================================
test('[TP-F1] 搜索：名称/描述/来源/提供方命中且大小写不敏感', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [
    skillUser('alpha'),
    { ...skillUser('beta'), description: '包含.Office关键词' },
    { ...skillUser('gamma'), provider: 'dsh-office' },
    { ...skillUser('delta'), source: 'user-agents' },
  ];
  snap.summary.skills = { total: 4, enabled: 4, disabled: 0, toggleable: 4, system: 0, user: 4, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);

  const input = byClass(tree, 'sml-tools')[0].children.find((c) => c.props && c.props.type === 'search');
  const search = async (q, expectNames) => {
    input.props.onChange({ target: { value: q } });
    const t = await shim.render(Page);
    const names = byClass(t, 'sml-item').map((c) => collectText(byClass(c, 'sml-itemName')[0]).join(''));
    assert.deepEqual(names.sort(), expectNames, '查询 ' + JSON.stringify(q));
  };

  await search('alpha', ['alpha'], '名称命中');
  await search('office关键词', ['beta'], '描述命中');
  await search('OFFICE', ['beta', 'gamma'], '描述与提供方命中且大小写不敏感');
  await search('user-agents', ['delta'], '来源命中');
  await search('不存在的词', [], '无命中');
});

test('[TP-F2] 搜索空态与全量空态文案区分', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);

  const input = byClass(tree, 'sml-tools')[0].children.find((c) => c.props && c.props.type === 'search');
  input.props.onChange({ target: { value: 'zzz-no-match' } });
  tree = await shim.render(Page);
  assert.ok(collectText(tree).join(' ').includes('没有匹配的 Skill。'), '过滤空态');

  input.props.onChange({ target: { value: '' } });
  tree = await shim.render(Page);
  const cleared = baseSnapshot();
  cleared.skills = [];
  cleared.summary.skills.total = 0;
  cleared.summary.skills.system = 0;
  cleared.summary.skills.user = 0;
  // 通过切换 fetch 数据模拟空列表
  globalThis.fetch = async () => ({ ok: true, status: 200, async json() { return cleared; } });
  // 触发一次刷新（点击刷新按钮）使 state 使用新的空快照
  byClass(tree, 'sml-btn').find((b) => collectText(b).join('').includes('刷新')).props.onClick();
  tree = await shim.render(Page);
  assert.ok(collectText(tree).join(' ').includes('当前没有发现任何 Skill。'), '全量空态');
});

test('[TP-F3] 归属筛选：全部/用户/系统 + 下拉计数', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);

  const select = byClass(tree, 'sml-tools')[0].children.find((c) => c.props && c.props['aria-label'] === '按归属筛选');
  assert.ok(select, '归属筛选下拉存在');
  const options = select.children.filter((c) => c.type === 'option').map((c) => collectText(c).join(''));
  assert.deepEqual(options, ['全部归属', '用户（1）', '系统（1）'], 'option 计数与 originCounts 一致');

  select.props.onChange({ target: { value: 'system' } });
  tree = await shim.render(Page);
  const names = byClass(tree, 'sml-item').map((c) => collectText(byClass(c, 'sml-itemName')[0]).join(''));
  assert.deepEqual(names, ['office-docx'], '只看系统');

  select.props.onChange({ target: { value: 'all' } });
  tree = await shim.render(Page);
  assert.equal(byClass(tree, 'sml-item').length, 2, '回到全部');
});

test('[TP-F4] MCP 搜索：serverName/transport/entryId 命中与空态', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const input = byClass(tree, 'sml-tools')[0].children.find((c) => c.props && c.props.type === 'search');
  const search = async (q, expectCount) => {
    input.props.onChange({ target: { value: q } });
    const t = await shim.render(Page);
    assert.equal(byClass(t, 'sml-item').length, expectCount, '查询 ' + JSON.stringify(q));
    return t;
  };
  await search('dbx', 1);
  await search('streamable', 1);
  await search('mcp-dbx', 1);
  const empty = await search('no-such-server', 0);
  assert.ok(collectText(empty).join(' ').includes('没有匹配的 MCP 服务器。'), 'MCP 过滤空态');
});

// ===========================================================================
// E. 边界与异常
// ===========================================================================
test('[TP-B2] 边界：toolCount/transport 缺失不得出现 undefined（复现 TP-R1-03/04）', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.mcpServers = [{
    entryId: 'mcp-x', serverName: 'x-mcp', transport: undefined, enabled: true, fiberPhase: null,
    toggleable: true, toolCount: undefined, toolNames: undefined,
    connection: { kind: 'stdio', command: null, args: undefined, cwd: null, env: null },
  }];
  snap.summary.mcp = { total: 1, enabled: 1, disabled: 0, toggleable: 1, tools: 0, transports: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const all = collectText(tree).join('');
  assert.equal(all.includes('undefined'), false, '页面不得出现 undefined 字样');
  const card = byClass(tree, 'sml-item')[0];
  const toolTag = byClass(card, 'sml-tag').find((t) => collectText(t).join('').includes('个工具'));
  assert.ok(toolTag, '工具数标签存在');
  assert.ok(!collectText(toolTag).join('').includes('undefined'), 'toolCount 缺失时不得显示 undefined 个工具');
  const transportTag = byClass(card, 'sml-tag').find((t) => t.props.className.trim() === 'sml-tag' && collectText(t).join('') === '');
  assert.equal(transportTag, undefined, 'transport 缺失时不得渲染空标签');
});

test('[TP-B3] 边界：超长字符串不崩溃且文本完整（截断交给 CSS）', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const long = '很'.repeat(5000);
  snap.skills = [{ ...skillUser('long-skill'), description: long, path: 'E:/' + 'x'.repeat(5000) + '/SKILL.md' }];
  snap.summary.skills = { total: 1, enabled: 1, disabled: 0, toggleable: 1, system: 0, user: 1, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const card = byClass(tree, 'sml-item')[0];
  assert.ok(collectText(card).join('').includes(long), '5000 字符描述完整存在于文本树（视觉截断由 -webkit-line-clamp 承担）');
  assert.equal(byClass(card, 'sml-itemDesc')[0].props.title, long, 'title 保留全文供悬停查看');
});

test('[TP-B4] 边界：HTML 片段按纯文本渲染，全树无 dangerouslySetInnerHTML', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [{ ...skillUser('xss-probe'), description: '<img src=x onerror=alert(1)> & "quotes" <script>alert(2)</script>' }];
  snap.summary.skills = { total: 1, enabled: 1, disabled: 0, toggleable: 1, system: 0, user: 1, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const card = byClass(tree, 'sml-item')[0];
  assert.ok(collectText(card).join('').includes('<img src=x onerror=alert(1)>'), 'HTML 片段作为文本原样保留（由 React 转义）');
  let hasDangerous = false;
  walk(tree, (n) => { if (n.props && n.props.dangerouslySetInnerHTML !== undefined) hasDangerous = true; });
  assert.equal(hasDangerous, false, '任何节点都不得使用 dangerouslySetInnerHTML');
});

test('[TP-B5] 边界：CRLF 与大小写混合 source 的归属判定与 core.skillOrigin 一致', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [
    { ...skillUser('crlf'), description: 'A\r\nB' },
    { ...skillUser('upper'), source: 'USER-DSH' },
    { ...skillUser('rt'), provider: 'runtime', source: '' },
  ];
  snap.summary.skills = { total: 3, enabled: 3, disabled: 0, toggleable: 3, system: 2, user: 1, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  // CRLF 描述原样保留在文本节点
  const crlfCard = byClass(tree, 'sml-item').map((c) => collectText(c).join('')).find((t) => t.includes('crlf'));
  assert.ok(crlfCard.includes('A\r\nB'), 'CRLF 不崩溃且原样保留');

  // 归属判定与 core 一致
  const cases = [
    ['crlf', '用户'],
    ['upper', '系统'], // 未知 source（大小写混合）保守判系统，与 core 一致
    ['rt', '系统'], // runtime 提供方判系统
  ];
  for (const [name, expected] of cases) {
    const card = byClass(tree, 'sml-item').find((c) => collectText(c).join('').includes(name));
    const badge = byClass(card, 'sml-tag--user').length > 0 ? '用户' : '系统';
    const coreOrigin = skillOrigin(snap.skills.find((s) => s.name === name));
    assert.equal(badge, expected, name + ' 徽标');
    assert.equal(coreOrigin === 'user' ? '用户' : '系统', expected, name + ' 与 core.skillOrigin 一致');
  }
});

// ===========================================================================
// F. 弹窗
// ===========================================================================
test('[TP-D1] Skill 详情：字段完整、null 显示占位、正文与大小', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const detail = {
    ...snap.skills[0],
    resourceBase: { kind: 'directory', path: 'E:/skills/archify' },
    content: '# Archify\n\n步骤……',
    contentBytes: 2048,
    metadata: { extra: 'ignored' },
  };
  const { exports } = await loadBundle(shim, {
    getSnapshot: () => snap,
    fetch: async (url, init) => {
      if (init && init.method === 'POST') return { ok: true, status: 200, async json() { return detail; } };
      return { ok: true, status: 200, async json() { return snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-item')[0].children
    .flatMap((c) => byClass(c, 'sml-btn'))
    .find((b) => collectText(b).join('') === '详情').props.onClick();
  tree = await shim.render(Page);

  const modal = byClass(tree, 'sml-modal')[0];
  const text = collectText(modal).join(' ');
  assert.ok(text.includes('Skill 详情'), '副标题');
  for (const expect of ['名称', '提供方', '来源', '指令文件', '资源目录', '模型可调用', '用户可调用', '正文大小', '2.0 KB', 'E:/skills/archify', '# Archify']) {
    assert.ok(text.includes(expect), '详情必须包含：' + expect);
  }
  assert.ok(!text.includes('ignored'), 'metadata 未展示（现状记录：api.mjs:429 返回但 UI 不读取）');
});

test('[TP-D2] MCP 详情：字段完整、env/headers 仅键名 + [redacted]、工具列表', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.mcpServers[0].connection.headers = [{ name: 'Authorization', value: '[redacted]' }, { name: 'X-Trace', value: '[redacted]' }];
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);
  byClass(tree, 'sml-item')[0].children
    .flatMap((c) => byClass(c, 'sml-btn'))
    .find((b) => collectText(b).join('') === '详情').props.onClick();
  tree = await shim.render(Page);

  const modal = byClass(tree, 'sml-modal')[0];
  const text = collectText(modal).join(' ');
  for (const expect of ['MCP 服务器详情', 'dbx-mcp', 'mcp-dbx', '@deepseek-ai/dsh-mcp-client', 'streamable-http', 'patch-dbx', '60000 ms', 'http://192.168.0.100:9005/mcp']) {
    assert.ok(text.includes(expect), 'MCP 详情必须包含：' + expect);
  }
  assert.ok(text.includes('请求头（值已脱敏）'));
  assert.ok(text.includes('Authorization: [redacted]') && text.includes('X-Trace: [redacted]'), 'headers 仅键名 + [redacted]');
  assert.ok(text.includes('已注册工具（3）') && text.includes('mcp__dbx-mcp__a'), '工具列表');
  assert.ok(!text.includes('Bearer sk-real'), '真实凭据不得出现');
});

test('[TP-D3] 弹窗提交失败：错误在弹窗内、弹窗与表单值保留、无 toast', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.mcpServers = [];
  snap.summary.mcp = { total: 0, enabled: 0, disabled: 0, toggleable: 0, tools: 0, transports: [] };
  const { exports, calls } = await loadBundle(shim, {
    getSnapshot: () => snap,
    fetch: async (url, init) => {
      if (init && init.method === 'POST') return { ok: false, status: 500, async json() { return { ok: false, error: 'skill "demo-skill" 已存在' }; } };
      return { ok: true, status: 200, async json() { return snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await openInstallModal(shim, Page);

  // 通过 onChange 注入表单状态（受控组件），同时注入 elements 供 collect 反读
  byId(tree, 'sml-skill-name')[0].props.onChange({ target: { value: 'demo-skill' } });
  byId(tree, 'sml-skill-desc')[0].props.onChange({ target: { value: '演示技能' } });
  tree = await shim.render(Page);
  const elements = {};
  globalThis.document = {
    createElement() { return { dataset: {}, textContent: '', remove() {} }; },
    head: { appendChild() {} },
    getElementById(id) { return elements[id] ?? null; },
  };
  elements['sml-skill-name'] = { value: 'demo-skill' };
  elements['sml-skill-desc'] = { value: '演示技能' };
  elements['sml-skill-when'] = { value: '' };
  elements['sml-skill-body'] = { value: '' };

  const okBtn = byClass(tree, 'sml-btn--primary').filter((b) => collectText(b).join('').includes('确定'))[0];
  await okBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  tree = await shim.render(Page);

  assert.ok(byClass(tree, 'sml-modal').length >= 1, '失败后弹窗保留');
  const errs = byClass(tree, 'sml-err').map((e) => collectText(e).join(''));
  assert.ok(errs.some((t) => t.includes('已存在')), '错误显示在弹窗内：' + JSON.stringify(errs));
  assert.equal(byClass(tree, 'sml-toast').length, 0, '失败时不得弹出成功 toast（toast 仅保存成功后出现）');
  assert.equal(byId(tree, 'sml-skill-name')[0].props.value, 'demo-skill', '失败后表单状态保留');
  assert.equal(byId(tree, 'sml-skill-desc')[0].props.value, '演示技能', '失败后表单状态保留');
  assert.equal(calls.filter((c) => c.init && c.init.method === 'POST').length, 1, '只提交一次');
});

test('[TP-D4] 弹窗提交成功：toast 成功提示 + 弹窗关闭', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.mcpServers = [];
  snap.summary.mcp = { total: 0, enabled: 0, disabled: 0, toggleable: 0, tools: 0, transports: [] };
  const { exports, elements } = await loadBundle(shim, {
    getSnapshot: () => snap,
    fetch: async (url, init) => {
      if (init && init.method === 'POST') return { ok: true, status: 200, async json() { return { target: 'demo-skill', action: 'install', path: 'E:/s/demo-skill/SKILL.md' }; } };
      return { ok: true, status: 200, async json() { return snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await openInstallModal(shim, Page);
  elements['sml-skill-name'] = { value: 'demo-skill' };
  elements['sml-skill-desc'] = { value: '演示技能' };
  elements['sml-skill-when'] = { value: '' };
  elements['sml-skill-body'] = { value: '' };

  const okBtn = byClass(tree, 'sml-btn--primary').filter((b) => collectText(b).join('').includes('确定'))[0];
  await okBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  tree = await shim.render(Page);

  assert.equal(byClass(tree, 'sml-modal').length, 0, '成功后弹窗关闭');
  const toasts = byClass(tree, 'sml-toast');
  assert.equal(toasts.length, 1, '成功后弹出一条 toast');
  assert.ok(byClass(tree, 'sml-toastIcon--ok').length === 1, '成功图标');
  assert.ok(collectText(toasts[0]).join('').includes('已安装 demo-skill'), '成功文案');
});

test('[TP-D5] 详情请求失败：toast 错误提示且不打开详情', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, {
    getSnapshot: () => snap,
    fetch: async (url, init) => {
      if (init && init.method === 'POST') return { ok: false, status: 500, async json() { return { ok: false, error: 'skill 不存在' }; } };
      return { ok: true, status: 200, async json() { return snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-item')[0].children
    .flatMap((c) => byClass(c, 'sml-btn'))
    .find((b) => collectText(b).join('') === '详情').props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  tree = await shim.render(Page);

  assert.equal(byClass(tree, 'sml-modal').length, 0, '失败不打开详情弹窗');
  const toasts = byClass(tree, 'sml-toast');
  assert.ok(toasts.length >= 1 && byClass(tree, 'sml-toastIcon--err').length >= 1, '失败以错误 toast 反馈');
  assert.ok(collectText(toasts[0]).join('').includes('skill 不存在'));
});

// ===========================================================================
// G. 主题令牌
// ===========================================================================
test('[TP-T1] 主题令牌：颜色全部走 CSS 变量、无硬编码 rgb/hsl、alias 令牌齐备', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports, injected } = await loadBundle(shim, { getSnapshot: () => snap });
  mountPage(exports);
  assert.equal(injected.length, 1, '只注入一份样式');
  const css = injected[0].textContent;

  assert.equal(/rgb\(|rgba\(|hsl\(/.test(css), false, '不得硬编码 rgb/rgba/hsl 颜色');
  const hexes = css.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.ok(hexes.every((hx) => hx.toLowerCase() === '#fff'), 'hex 只允许 #fff 作为变量 fallback，实际：' + JSON.stringify([...new Set(hexes)]));

  const required = [
    '--dsw-alias-bg-base', '--dsw-alias-label-primary', '--dsw-alias-label-tertiary',
    '--dsw-alias-border-l2', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-3',
    '--dsw-alias-state-success-primary', '--dsw-alias-state-error-primary', '--dsw-alias-state-warn-label',
    '--dsw-alias-brand-primary', '--dsw-alias-bg-mask-1', '--dsw-alias-button-primary-fill',
    '--dsw-focus-ring-color', '--dsw-font-family',
  ];
  for (const token of required) {
    assert.ok(css.includes(token), '缺少设计令牌：' + token);
  }
  // 明暗一致性关键规则
  assert.ok(css.includes('.sml-tag--user.sml-tag--dim'), '用户徽标禁用压暗规则');
  assert.ok(css.includes('.sml-tag--sys.sml-tag--dim'), '系统徽标禁用压暗规则');
  assert.ok(css.includes('color-mix(in srgb'), '圆点颜色用 color-mix 中和');
  assert.ok(/\.sml-tags \.sml-tag--user\{order:-1;?\}/.test(css), '用户徽标固定排在归属组首位');
  assert.ok(css.includes('-webkit-line-clamp:2'), '描述两行截断');
});

// ===========================================================================
// H. 刷新失败行为
// ===========================================================================
test('[TP-E1] 刷新失败：已加载数据应保留（复现 TP-R1-02）', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  let failing = false;
  const { exports } = await loadBundle(shim, {
    getSnapshot: () => snap,
    fetch: async () => {
      if (failing) throw new Error('network down');
      return { ok: true, status: 200, async json() { return snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  assert.equal(byClass(tree, 'sml-item').length, 2, '初始加载两张卡片');

  failing = true;
  byClass(tree, 'sml-btn').find((b) => collectText(b).join('').includes('刷新')).props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  tree = await shim.render(Page);

  // 期望：已有数据保留 + 错误提示。第 1 轮修复 TP-R1-02（client.js:864 data: s.data）
  // 已落实：刷新失败保留旧列表，页首出现 stale 横幅。
  assert.ok(byClass(tree, 'sml-item').length >= 1, '刷新失败不得清空已渲染的列表');
});

// ===========================================================================
// 第 2 轮（r2-regression）：定点回归 + 探索
// ===========================================================================

// --- 定点回归 ---

test('[R2-RG1] 定点回归 TP-R1-01：summary 整体缺失按 0 兜底且页面可用', async () => {
  // TP-B1 覆盖 summary={}；这里补"summary 整体缺失"（旧宿主/异常分支更深的缺口）。
  const shim = createReactShim();
  const snap = baseSnapshot();
  delete snap.summary;
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);
  const values = byClass(tree, 'sml-stat').map((c) => collectText(byClass(c, 'sml-cardV')[0]).join(''));
  assert.deepEqual(values, ['0', '0', '0', 'E:/WorkSpace/Projects/dsh'], 'summary 缺失时四卡按 0 兜底（client.js:976-978）');
  assert.ok(collectText(tree).join(' ').includes('archify'), '列表不受统计块残缺影响');
  // 归属下拉计数走 originCounts 就地兜底（client.js:346）
  const opts = byClass(tree, 'sml-tools')[0].children
    .flatMap((c) => (c.children || []).filter((o) => o.type === 'option'))
    .map((o) => collectText(o).join(''));
  assert.deepEqual(opts, ['全部归属', '用户（1）', '系统（1）'], '归属下拉计数在 summary 缺失时就地推导');
});

test('[R2-B1] 缺陷复现 TP-R2-01：summary.skills/mcp 为空对象时统计卡渲染空白（LOW）', async () => {
  // TP-R1-01 修复（client.js:976-978）的守卫是 summary && summary.skills——对象存在但
  // 缺 total/enabled 等键时守卫判真，读取结果为 undefined，统计卡大数字渲染为空白。
  // 期望与 TP-R1-01 同类：键缺值时也应按 0 兜底（如 summary.skills.total ?? 0）。
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.summary = { skills: {}, mcp: {} };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);
  const values = byClass(tree, 'sml-stat').map((c) => collectText(byClass(c, 'sml-cardV')[0]).join(''));
  assert.deepEqual(values, ['0', '0', '0', 'E:/WorkSpace/Projects/dsh'], 'summary.skills/mcp 空对象时统计卡必须按 0 兜底，不得空白');
  assert.ok(collectText(tree).join(' ').includes('archify'), '列表不受统计块残缺影响');
});

test('[R2-RG2] 定点回归 TP-R1-02：刷新失败保留旧数据 + stale 横幅 + 首次失败整页错误条', async () => {
  // 刷新失败分支：旧列表保留、恰一条页首横幅说明展示的是旧数据
  const shim = createReactShim();
  const snap = baseSnapshot();
  let failing = false;
  const { exports } = await loadBundle(shim, {
    getSnapshot: () => snap,
    fetch: async () => {
      if (failing) throw new Error('network down');
      return { ok: true, status: 200, async json() { return snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  assert.equal(byClass(tree, 'sml-item').length, 2, '初始两张卡片');

  failing = true;
  byClass(tree, 'sml-btn').find((b) => collectText(b).join('').includes('刷新')).props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  tree = await shim.render(Page);

  assert.equal(byClass(tree, 'sml-item').length, 2, '刷新失败后旧列表完整保留（client.js:864）');
  const errs = byClass(tree, 'sml-err').map((e) => collectText(e).join(''));
  assert.equal(errs.length, 1, '恰一条错误横幅');
  assert.ok(errs[0].includes('network down') && errs[0].includes('上次成功加载的数据'), '横幅说明现状并带原因（client.js:972）');

  // 首次加载失败分支（data===null）：整页错误条、无横幅、无列表
  const shim2 = createReactShim();
  const { exports: e2 } = await loadBundle(shim2, {
    getSnapshot: () => snap,
    fetch: async () => { throw new Error('first load failed'); },
  });
  const Page2 = mountPage(e2);
  const tree2 = await shim2.render(Page2);
  const errs2 = byClass(tree2, 'sml-err').map((e) => collectText(e).join(''));
  assert.equal(errs2.length, 1, '首次失败恰一条整页错误条');
  assert.ok(errs2[0].includes('first load failed'), '整页错误条带原因（client.js:968）');
  assert.equal(byClass(tree2, 'sml-item').length, 0, '首次失败无列表（无旧数据可保留）');
});

// --- 探索：第 1 轮未覆盖角度 ---

test('[R2-X1] 探索：toggleReason 缺失时只读标签 title 为空串、开关仍禁用', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [
    { name: 'no-reason', description: 'D', provider: 'dsh-office', source: 'bundled', origin: 'system', path: null, enabled: true, toggleable: false },
  ];
  snap.summary.skills = { total: 1, enabled: 1, disabled: 0, toggleable: 0, system: 1, user: 0, providers: [], sources: [] };
  snap.mcpServers = [];
  snap.summary.mcp = { total: 0, enabled: 0, disabled: 0, toggleable: 0, tools: 0, transports: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const card = byClass(tree, 'sml-item')[0];
  const ro = byClass(card, 'sml-tag').find((t) => collectText(t).join('') === '只读');
  assert.ok(ro, '只读徽标存在');
  assert.ok(ro.props.title == null || ro.props.title === '', 'toggleReason 缺失时 title 为空（client.js:1012 title: s.toggleReason || ""）');
  assert.equal(byClass(card, 'sml-sw')[0].props.disabled, true, '开关仍禁用');
});

test('[R2-X2] 探索：connection 缺失的 MCP 卡不崩溃且不出现 undefined', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.mcpServers = [{
    entryId: 'mcp-broken', serverName: 'broken-mcp', transport: 'stdio', enabled: true,
    fiberPhase: 'failed', toggleable: true, toolCount: 0, toolNames: [],
  }];
  snap.summary.mcp = { total: 1, enabled: 1, disabled: 0, toggleable: 1, tools: 0, transports: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const all = collectText(tree).join('');
  assert.ok(!all.includes('undefined'), 'connection 缺失不得出现 undefined');
  assert.ok(byClass(tree, 'sml-item').length === 1, '卡片正常渲染');
  // 详情也应可用：connection 缺失走 else 分支（client.js:773 connection 为 undefined 时不 push URL）
  byClass(tree, 'sml-item')[0].children
    .flatMap((c) => byClass(c, 'sml-btn'))
    .find((b) => collectText(b).join('') === '详情').props.onClick();
  tree = await shim.render(Page);
  const detail = collectText(byClass(tree, 'sml-modal')[0]).join(' ');
  assert.ok(detail.includes('broken-mcp'), '详情可打开');
  assert.ok(!detail.includes('undefined'), '详情不得出现 undefined');
});

test('[R2-X3] 探索：contentBytes=0 与缺省时详情不显示"正文大小"行', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const { exports } = await loadBundle(shim, {
    getSnapshot: () => snap,
    fetch: async (url, init) => {
      if (init && init.method === 'POST') return { ok: true, status: 200, async json() { return { ...snap.skills[0], content: '', contentBytes: 0 }; } };
      return { ok: true, status: 200, async json() { return snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-item')[0].children
    .flatMap((c) => byClass(c, 'sml-btn'))
    .find((b) => collectText(b).join('') === '详情').props.onClick();
  tree = await shim.render(Page);
  const detail = collectText(byClass(tree, 'sml-modal')[0]).join(' ');
  assert.ok(!detail.includes('正文大小'), 'contentBytes=0 时不显示"正文大小"行（client.js:758 if 守卫）');
  assert.ok(!detail.includes('0 B'), '不得显示 0 B');
});

test('[R2-X4] 探索：超长名称的 title 全文保留、卡片开关状态不受长名影响', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  const longName = 'x'.repeat(300);
  snap.skills = [{ ...skillUser(longName), enabled: false }];
  snap.summary.skills = { total: 1, enabled: 0, disabled: 1, toggleable: 1, system: 0, user: 1, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  const nameNode = byClass(tree, 'sml-itemName')[0];
  assert.equal(nameNode.props.title, longName, 'title 保留 300 字符全文（视觉截断交给 CSS ellipsis）');
  assert.equal(collectText(nameNode).join(''), longName, '文本树完整保留全文');
  const card = byClass(tree, 'sml-item')[0];
  assert.ok(card.props.className.includes('is-off'), '长名不影响禁用态');
  // busy 键用名字拼接：长名下开关仍可点（不抛错）
  const sw = byClass(card, 'sml-sw')[0];
  assert.equal(typeof sw.props.onClick, 'function', '长名下开关回调存在');
});

test('[R2-X5] 探索：搜索与归属筛选组合态、搜索态下 Tab 切换', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [
    skillUser('alpha-arch'),
    { ...skillUser('beta-arch'), enabled: false, origin: 'user' },
    { name: 'gamma-sys', description: 'G', provider: 'dsh-office', source: 'bundled', origin: 'system', path: null, enabled: true, toggleable: false },
  ];
  snap.summary.skills = { total: 3, enabled: 2, disabled: 1, toggleable: 1, system: 1, user: 2, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);

  const input = byClass(tree, 'sml-tools')[0].children.find((c) => c.props && c.props.type === 'search');
  const select = byClass(tree, 'sml-tools')[0].children.find((c) => c.props && c.props['aria-label'] === '按归属筛选');

  // 组合：搜索 "arch" + 只看系统 → 无命中（gamma-sys 描述不含 arch）→ 过滤空态
  input.props.onChange({ target: { value: 'arch' } });
  select.props.onChange({ target: { value: 'system' } });
  tree = await shim.render(Page);
  assert.ok(collectText(tree).join(' ').includes('没有匹配的 Skill。'), '组合过滤空态');

  // 组合：搜索 "G"（描述）+ 只看系统 → 命中 gamma-sys
  input.props.onChange({ target: { value: 'G' } });
  tree = await shim.render(Page);
  let names = byClass(tree, 'sml-item').map((c) => collectText(byClass(c, 'sml-itemName')[0]).join(''));
  assert.deepEqual(names, ['gamma-sys'], '大小写不敏感 + 归属组合命中');

  // 搜索态切到 MCP 标签页：query 保留并作用于 MCP 列表（baseSnapshot 有 dbx-mcp）
  input.props.onChange({ target: { value: 'dbx' } });
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);
  assert.equal(byClass(tree, 'sml-item').length, 1, '搜索词跨标签页保留并过滤 MCP 列表');
  names = byClass(tree, 'sml-item').map((c) => collectText(byClass(c, 'sml-itemName')[0]).join(''));
  assert.deepEqual(names, ['dbx-mcp']);

  // 清空搜索后 MCP 列表恢复全量
  byClass(tree, 'sml-tools')[0].children.find((c) => c.props && c.props.type === 'search').props.onChange({ target: { value: '' } });
  tree = await shim.render(Page);
  assert.equal(byClass(tree, 'sml-item').length, 1, 'MCP 全量仍为 1');
});

test('[R2-X6] 探索：弹窗交互后列表自动刷新（安装成功触发 load）', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  let installed = false;
  // 真实宿主在安装后返回列表与统计一致的新快照：fixture 同步更新 summary。
  const installedSnap = () => ({
    ...snap,
    skills: [...snap.skills, skillUser('fresh-skill')],
    summary: { ...snap.summary, skills: { ...snap.summary.skills, total: 3, enabled: 2, disabled: 1, toggleable: 2, user: 2 } },
  });
  const { exports, elements, calls } = await loadBundle(shim, {
    getSnapshot: () => (installed ? installedSnap() : snap),
    fetch: async (url, init) => {
      if (init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        if (body.action === 'install_skill') { installed = true; return { ok: true, status: 200, async json() { return { target: 'fresh-skill', action: 'install', path: 'E:/s/fresh-skill/SKILL.md' }; } }; }
      }
      return { ok: true, status: 200, async json() { return installed ? installedSnap() : snap; } };
    },
  });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  assert.equal(byClass(tree, 'sml-item').length, 2, '安装前 2 张卡');

  // 打开安装弹窗并提交（fetch 模拟安装成功；getSnapshot 随 installed 翻转返回新列表）
  byClass(tree, 'sml-btn--primary').find((b) => collectText(b).join('').includes('添加')).props.onClick();
  tree = await shim.render(Page);
  byClass(tree, 'sml-segBtn')[0].props.onClick();
  tree = await shim.render(Page);
  elements['sml-skill-name'] = { value: 'fresh-skill' };
  elements['sml-skill-desc'] = { value: '新装技能' };
  elements['sml-skill-when'] = { value: '' };
  elements['sml-skill-body'] = { value: '' };
  const okBtn = byClass(tree, 'sml-btn--primary').filter((b) => collectText(b).join('').includes('确定'))[0];
  await okBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  tree = await shim.render(Page);

  assert.equal(byClass(tree, 'sml-item').length, 3, '安装成功后列表自动刷新出第 3 张卡');
  assert.ok(calls.filter((c) => c.body && c.body.action === 'install_skill').length === 1, '安装请求恰一次');
  // 统计卡同步更新
  const statVals = byClass(tree, 'sml-stat').map((c) => collectText(byClass(c, 'sml-cardV')[0]).join(''));
  assert.equal(statVals[0], '3', 'Skill 总数统计卡同步为 3');
});

test('[R2-X7] 探索：极端数值——timeout 为 0/null、toolCount 为 0、超大字节值的人性化展示', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.mcpServers = [{
    entryId: 'mcp-num', serverName: 'num-mcp', transport: 'stdio', enabled: true, fiberPhase: 'active',
    toggleable: true, toolCount: 0, toolNames: [],
    toolCallTimeoutMs: 0, failOnStartupError: false, maxInstructionBytes: 5242880,
    connection: { kind: 'stdio', command: 'node', args: [], cwd: null, env: [] },
  }];
  snap.summary.mcp = { total: 1, enabled: 1, disabled: 0, toggleable: 1, tools: 0, transports: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);
  byClass(tree, 'sml-tab').find((t) => collectText(t).join('').includes('MCP')).props.onClick();
  tree = await shim.render(Page);

  const all = collectText(tree).join('');
  assert.ok(!all.includes('undefined'), '极端数值不得出现 undefined');
  assert.ok(!all.includes('NaN'), '极端数值不得出现 NaN');

  // 详情：timeout=0 显示 —（falsy 兜底）、指令上限 5MB 人性化
  byClass(tree, 'sml-item')[0].children
    .flatMap((c) => byClass(c, 'sml-btn'))
    .find((b) => collectText(b).join('') === '详情').props.onClick();
  tree = await shim.render(Page);
  const detail = collectText(byClass(tree, 'sml-modal')[0]).join(' ');
  assert.ok(detail.includes('5.0 MB'), '5242880 字节人性化展示为 5.0 MB（client.js:291）');
  assert.ok(detail.includes('工具调用超时 —') || detail.split('工具调用超时')[1].startsWith(' —'), 'timeout=0 显示占位符 —');
});

test('[R2-X8] 探索：明暗主题标签类名一致性——状态类名不随数据变化（类名仅由布尔态决定）', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [
    skillUser('on-user', { origin: 'user' }),
    { ...skillUser('off-user'), enabled: false, origin: 'user' },
    { name: 'on-sys', description: 'A', provider: 'dsh-office', source: 'bundled', origin: 'system', path: null, enabled: true, toggleable: false },
    { name: 'off-sys', description: 'B', provider: 'dsh-office', source: 'bundled', origin: 'system', path: null, enabled: false, toggleable: false },
  ];
  snap.summary.skills = { total: 4, enabled: 2, disabled: 2, toggleable: 1, system: 2, user: 2, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);

  // 四象限：启用/禁用 × 用户/系统——类名组合完全由布尔态决定，与数据内容无关
  const combos = byClass(tree, 'sml-item').map((card) => {
    const badge = byClass(card, 'sml-tag--user')[0] || byClass(card, 'sml-tag--sys')[0];
    return {
      dim: badge.props.className.includes('sml-tag--dim'),
      off: card.props.className.includes('is-off'),
      name: collectText(byClass(card, 'sml-itemName')[0]).join(''),
    };
  });
  const byName = Object.fromEntries(combos.map((c) => [c.name, c]));
  assert.equal(byName['on-user'].off, false); assert.equal(byName['on-user'].dim, false, '启用用户：不压暗');
  assert.equal(byName['off-user'].off, true); assert.equal(byName['off-user'].dim, true, '禁用用户：压暗');
  assert.equal(byName['on-sys'].off, false); assert.equal(byName['on-sys'].dim, false, '启用系统：不压暗');
  assert.equal(byName['off-sys'].off, true); assert.equal(byName['off-sys'].dim, true, '禁用系统：压暗');

  // 状态标签类名仅两态：--ok（启用）/--off（禁用），主题切换由 CSS 变量承担，类名不变
  const okTags = byClass(tree, 'sml-tag--ok').length;
  const offTags = byClass(tree, 'sml-tag--off').length;
  assert.equal(okTags, 2, '启用态标签数');
  assert.equal(offTags, 2, '禁用态标签数');
});

// ===========================================================================
// 第 3 轮（r3-regression）：TP-R2-01 定点回归 + 探索
// ===========================================================================

test('[R3-RG1] 定点回归 TP-R2-01：statNum 对字符串数字按 0 兜底（防回退）', async () => {
  // acceptor t6 观察记录的行为落成用例：typeof "3" !== "number" → statNum 落 0，
  // 防止后续把 statNum 放宽为 Number(v) 式强转而引入隐式转换回归。
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.summary = { skills: { total: '3', enabled: '3', disabled: 0 }, mcp: { total: '2', enabled: '2', disabled: '0', tools: '7' } };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);
  const values = byClass(tree, 'sml-stat').map((c) => collectText(byClass(c, 'sml-cardV')[0]).join(''));
  assert.deepEqual(values, ['0', '0', '0', 'E:/WorkSpace/Projects/dsh'], '字符串数字经 statNum 一律按 0 展示（client.js:978）');
  const text = collectText(tree).join(' ');
  assert.ok(!text.includes('undefined') && !text.includes('NaN'), '不得出现 undefined/NaN 字样');
  assert.ok(text.includes('启用 0 · 禁用 0'), 'MCP 副文案同样走 statNum（client.js:983）');
  assert.ok(text.includes('archify'), '列表不受残缺统计块影响');
});

test('[R3-X1] 探索：summary.skills/mcp 为 null 或数组形态时统计卡按 0 兜底', async () => {
  // 守卫 summary && summary.skills 对 null 判假、对数组判真——数组形态下
  // statNum(数组和数组的 .total) 都应落 0，不得出现 undefined/NaN。
  for (const mutate of [
    (s) => { s.summary = { skills: null, mcp: null }; },
    (s) => { s.summary = { skills: ['a', 'b'], mcp: ['x'] }; },
    (s) => { s.summary = { skills: [], mcp: [] }; },
  ]) {
    const shim = createReactShim();
    const snap = baseSnapshot();
    mutate(snap);
    const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
    const Page = mountPage(exports);
    const tree = await shim.render(Page);
    const values = byClass(tree, 'sml-stat').map((c) => collectText(byClass(c, 'sml-cardV')[0]).join(''));
    assert.deepEqual(values, ['0', '0', '0', 'E:/WorkSpace/Projects/dsh'], JSON.stringify(snap.summary) + ' 形态必须按 0 兜底');
    const text = collectText(tree).join(' ');
    assert.ok(!text.includes('undefined') && !text.includes('NaN'), 'null/数组形态不得出现 undefined/NaN');
    assert.ok(text.includes('archify'), '列表不受统计块形态影响');
  }
});

test('[R3-X2] 探索：统计卡混合态——宿主统计残缺 + originCounts 就地推导并行', async () => {
  // skills 数组有数据、summary.skills 无 user/system 计数：cardV=0（宿主统计如实显示 0）、
  // 副文案走 originCounts 客户端就地推导（client.js:346），两信号分工。
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.summary = { skills: { total: 'oops' }, mcp: { tools: 3 } };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);
  const stats = byClass(tree, 'sml-stat').map((c) => ({
    v: collectText(byClass(c, 'sml-cardV')[0]).join(''),
    x: collectText(byClass(c, 'sml-cardX')[0]).join(''),
  }));
  assert.equal(stats[0].v, '0', '残缺 total 落 0');
  assert.ok(stats[0].x.includes('用户 1 · 系统 1'), '副文案由 originCounts 就地推导，与列表一致');
  assert.equal(stats[2].v, '3', 'mcp.tools 有效值直接展示');
  assert.equal(stats[1].v, '0', 'mcp.total 缺失落 0');
  const text = collectText(tree).join(' ');
  assert.ok(!text.includes('undefined') && !text.includes('NaN'), '混合态不得出现 undefined/NaN');
});

test('[R3-X3] 探索：originCounts 语义——宿主数值优先、缺失/非数值时就地推导', async () => {
  // 文档化设计（client.js:345-348 JSDoc「优先用宿主给的值，缺失时按 skill 列表就地计算」）：
  // 宿主 system/user 均为 number → 直接采信宿主；否则按列表就地推导。
  // 真实链路中宿主 summarize（api.mjs:330-331）恒从同一数组派生计数，不一致不可达；
  // 本用例固化该信任语义：宿主数值优先，绝不出现 undefined/NaN。
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [skillUser('only-user')];
  snap.summary.skills = { total: 10, enabled: 5, disabled: 5, toggleable: 1, system: 5, user: 5, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);

  // 宿主数值优先：副文案与下拉均用宿主计数（5/5），Tab 计数用列表长度（1）
  const statX = collectText(byClass(byClass(tree, 'sml-stat')[0], 'sml-cardX')[0]).join('');
  assert.ok(statX.includes('用户 5 · 系统 5'), '宿主 system/user 均为数值时优先采信宿主');
  let opts = byClass(tree, 'sml-tools')[0].children
    .flatMap((c) => (c.children || []).filter((o) => o.type === 'option'))
    .map((o) => collectText(o).join(''));
  assert.deepEqual(opts, ['全部归属', '用户（5）', '系统（5）'], '下拉计数与副文案同源（均为宿主计数）');
  assert.equal(byClass(tree, 'sml-item').length, 1, '列表按实际数据渲染');
  assert.ok(collectText(tree).join(' ').includes('Skill（1）'), 'Tab 计数恒用列表长度');

  // 宿主计数非数值 → 就地推导（与 R3-X2 呼应，此处验证下拉同源）
  const snap2 = baseSnapshot();
  snap2.skills = [skillUser('only-user')];
  snap2.summary.skills = { total: 10, enabled: 5, disabled: 5, toggleable: 1, system: 'oops', user: null, providers: [], sources: [] };
  const shim2 = createReactShim();
  const { exports: e2 } = await loadBundle(shim2, { getSnapshot: () => snap2 });
  const Page2 = mountPage(e2);
  tree = await shim2.render(Page2);
  const statX2 = collectText(byClass(byClass(tree, 'sml-stat')[0], 'sml-cardX')[0]).join('');
  assert.ok(statX2.includes('用户 1 · 系统 0'), '宿主计数非数值时就地推导');
  opts = byClass(tree, 'sml-tools')[0].children
    .flatMap((c) => (c.children || []).filter((o) => o.type === 'option'))
    .map((o) => collectText(o).join(''));
  assert.deepEqual(opts, ['全部归属', '用户（1）', '系统（0）'], '下拉计数与副文案同源（均为就地推导）');
  const text = collectText(tree).join(' ');
  assert.ok(!text.includes('undefined') && !text.includes('NaN'), '两种形态均不得出现 undefined/NaN');
});

test('[R3-X4] 探索：NaN 形态的统计值——探针固化边界事实（statNum 对 NaN 放行）', async () => {
  // acceptor t6 观察记录：statNum 对 NaN 放行（typeof NaN === "number"）。
  // 真实路径不可达：数据经 HTTP JSON 传输，JSON 规范无 NaN 字面量（JSON.stringify(NaN)→null），
  // response.json() 不可产出 NaN；宿主 api.mjs summarize 恒产出有限数。故不立项为缺陷，
  // 本探针以伪造内存对象固化"当前实现确实放行 NaN"的边界事实，供后续扩展 statNum 时参考。
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.summary = { skills: { total: NaN, enabled: NaN, disabled: NaN }, mcp: { total: NaN, enabled: NaN, disabled: NaN, tools: NaN } };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);
  const text = collectText(tree).join(' ');
  assert.ok(text.includes('NaN'), '边界事实记录：statNum 对 NaN 放行，展示面出现 NaN 字样');
  assert.ok(!text.includes('undefined'), 'NaN 放行但 undefined 兜底不受影响');
  assert.ok(text.includes('archify'), '页面不崩溃');
});

test('[R3-X5] 探索：空 cwd 占位与 globalOnly 两种副文案形态', async () => {
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.cwd = '';
  snap.view = { scopeKind: 'preset', globalOnly: true };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  const tree = await shim.render(Page);
  const cwdCard = byClass(tree, 'sml-stat')[3];
  assert.equal(collectText(byClass(cwdCard, 'sml-cardV')[0]).join(''), '—', '空 cwd 显示占位符 —');
  assert.equal(collectText(byClass(cwdCard, 'sml-cardX')[0]).join(''), '仅全局层 · 用户 / 项目级 Skill 未纳入', 'globalOnly=true 副文案');

  // 反向：globalOnly=false
  const snap2 = baseSnapshot();
  snap2.view = { scopeKind: 'agent', globalOnly: false };
  const shim2 = createReactShim();
  const { exports: e2 } = await loadBundle(shim2, { getSnapshot: () => snap2 });
  const Page2 = mountPage(e2);
  const tree2 = await shim2.render(Page2);
  const cwdCard2 = byClass(tree2, 'sml-stat')[3];
  assert.equal(collectText(byClass(cwdCard2, 'sml-cardX')[0]).join(''), '项目级 Skill 的发现根', 'globalOnly=false 副文案');
});

test('[R3-X6] 探索：Tab 计数固定为全量长度，不随搜索/筛选变化', async () => {
  // Tab 计数展示全量长度（不随筛选/搜索变化），列表随筛选变化——固定这一语义防回退。
  const shim = createReactShim();
  const snap = baseSnapshot();
  snap.skills = [skillUser('a-one'), skillUser('b-two')];
  snap.summary.skills = { total: 2, enabled: 2, disabled: 0, toggleable: 2, system: 0, user: 2, providers: [], sources: [] };
  const { exports } = await loadBundle(shim, { getSnapshot: () => snap });
  const Page = mountPage(exports);
  let tree = await shim.render(Page);

  const tabTexts = () => byClass(tree, 'sml-tab').map((t) => collectText(t).join(''));
  assert.deepEqual(tabTexts(), ['Skill（2）', 'MCP（1）'], '全量计数');

  // 搜索过滤后 Tab 计数不变、列表变少
  byClass(tree, 'sml-tools')[0].children.find((c) => c.props && c.props.type === 'search').props.onChange({ target: { value: 'a-one' } });
  tree = await shim.render(Page);
  assert.deepEqual(tabTexts(), ['Skill（2）', 'MCP（1）'], '搜索后 Tab 计数仍为全量');
  assert.equal(byClass(tree, 'sml-item').length, 1, '列表随搜索收窄');
});
