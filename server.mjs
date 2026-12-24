import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createCatalogEngine, createInitialMetadata, normalizeMetadata } from './catalog-core.mjs';
import { DEFAULT_SETTINGS } from './default-catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://skill-mcp-manager/app.html';
const APP_HTML_PATH = path.join(__dirname, 'dist', 'app.html');
const HOME = os.homedir();
const PLUGIN_DATA_DIR =
  process.env.SKILL_MCP_MANAGER_DATA && !process.env.SKILL_MCP_MANAGER_DATA.includes('${')
    ? process.env.SKILL_MCP_MANAGER_DATA.trim()
    : '';
const BUNDLED_META_PATH = path.join(__dirname, 'metadata.json');
const META_PATH = PLUGIN_DATA_DIR
  ? path.join(PLUGIN_DATA_DIR, 'metadata.json')
  : BUNDLED_META_PATH;
const MCP_CONFIG_PATH = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
const MCP_CACHE_DIR = path.join(HOME, '.gemini', 'antigravity', 'mcp');

const engine = createCatalogEngine({
  homeDir: HOME,
  metaPath: META_PATH,
  bundledMetaPath: BUNDLED_META_PATH,
  mcpConfigPath: MCP_CONFIG_PATH,
  mcpCacheDir: MCP_CACHE_DIR,
});

let cachedHtml = { mtimeMs: -1, content: '' };

function readAppHtmlCached() {
  try {
    const st = fs.statSync(APP_HTML_PATH);
    if (cachedHtml.content && cachedHtml.mtimeMs === st.mtimeMs) {
      return cachedHtml.content;
    }
    const content = fs.readFileSync(APP_HTML_PATH, 'utf8');
    cachedHtml = { mtimeMs: st.mtimeMs, content };
    return content;
  } catch {
    return cachedHtml.content || '<!DOCTYPE html><html><body>Missing dist/app.html</body></html>';
  }
}

async function tryRefreshMcpServer(serverName) {
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!token) return { refreshed: false, reason: 'no_csrf_token' };
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  try {
    const res = await fetch(
      `http://${addr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': token,
        },
        body: JSON.stringify({ serverName }),
        signal: AbortSignal.timeout(2500),
      }
    );
    return { refreshed: res.ok };
  } catch {
    return { refreshed: false, reason: 'request_failed' };
  }
}

const server = new McpServer({
  name: 'skill-mcp-manager',
  version: '2.3.0',
});

server.registerResource(
  'manager-app',
  APP_URI,
  {
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { prefersBorder: false } },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: readAppHtmlCached(),
      },
    ],
  })
);

server.registerTool(
  'open_manager',
  {
    title: 'Skill & MCP 管理',
    description:
      '打开 Antigravity Skill & MCP 管理看板，支持中英双语、分类与 Skill 拖拽排序、自定义备注与默认说明、同插件自动聚合分类、启停开关与个性化设置。',
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Skill & MCP 管理' },
          { type: 'global', title: 'Skill & MCP 管理' },
        ],
      },
    },
  },
  async () => {
    const data = engine.scanCatalog();
    return {
      content: [
        {
          type: 'text',
          text: `已加载 ${data.skills.length} 个 Skills 和 ${data.mcps.length} 个 MCP Servers（新识别 ${data.newlyDetected.length} 项），共 ${data.categories.length} 个群组。`,
        },
      ],
      structuredContent: data,
    };
  }
);

server.registerTool(
  'refresh_catalog',
  {
    description: '刷新并自动识别新增 Skill & MCP 目录（仅限 UI 内部调用）',
    inputSchema: {
      force: z.boolean().optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ force } = {}) => {
    if (force) engine.invalidateScanCache(true);
    const data = engine.scanCatalog();
    return {
      content: [{ type: 'text', text: `Refreshed (${data.newlyDetected.length} new)` }],
      structuredContent: data,
    };
  }
);

server.registerTool(
  'acknowledge_new',
  {
    description: '确认已阅新识别的 Skill/MCP（仅限 UI 内部调用）',
    _meta: { ui: { visibility: ['app'] } },
  },
  async () => {
    const meta = engine.loadMetadata();
    for (const v of Object.values(meta.skills)) v.acknowledged = true;
    for (const v of Object.values(meta.mcps)) v.acknowledged = true;
    engine.saveMetadata(meta);
    const data = engine.scanCatalog({ skipRescan: true });
    return {
      content: [{ type: 'text', text: 'Acknowledged' }],
      structuredContent: data,
    };
  }
);

server.registerTool(
  'toggle_item_enabled',
  {
    description: '启用或关闭自定义 Skill 或自定义 MCP Server（仅限 UI 内部调用）',
    inputSchema: {
      kind: z.enum(['skill', 'mcp']),
      name: z.string(),
      enabled: z.boolean(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ kind, name, enabled }) => {
    let noteMsg = '';
    const meta = engine.loadMetadata();
    const isEn = meta.settings.language === 'en';

    if (kind === 'mcp') {
      if (name === 'skill-mcp-manager' && !enabled) {
        const data = engine.scanCatalog({ skipRescan: true });
        return {
          content: [{ type: 'text', text: 'Cannot disable manager itself' }],
          structuredContent: {
            ...data,
            lastActionMessage: isEn ? 'Cannot disable the manager itself' : '不能关闭管理面板自身',
          },
        };
      }
      if (fs.existsSync(MCP_CONFIG_PATH)) {
        let cfg = null;
        try {
          cfg = JSON.parse(fs.readFileSync(MCP_CONFIG_PATH, 'utf8'));
        } catch {
          noteMsg = isEn ? 'Failed to parse mcp_config.json' : '解析 mcp_config.json 失败';
        }
        if (
          cfg?.mcpServers &&
          typeof cfg.mcpServers === 'object' &&
          !Array.isArray(cfg.mcpServers) &&
          Object.hasOwn(cfg.mcpServers, name) &&
          cfg.mcpServers[name] &&
          typeof cfg.mcpServers[name] === 'object'
        ) {
          if (enabled) delete cfg.mcpServers[name].disabled;
          else cfg.mcpServers[name].disabled = true;
          const tmp = `${MCP_CONFIG_PATH}.tmp.${process.pid}`;
          try {
            fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
            fs.renameSync(tmp, MCP_CONFIG_PATH);
          } catch {
            try {
              fs.unlinkSync(tmp);
            } catch {}
            noteMsg = isEn ? 'Failed to write mcp_config.json' : '写入 mcp_config.json 失败';
          }
          if (!noteMsg) {
            const live = await tryRefreshMcpServer(name);
            if (isEn) {
              noteMsg = live.refreshed
                ? `${enabled ? 'Enabled' : 'Disabled'} ${name} (live reloaded)`
                : `${enabled ? 'Enabled' : 'Disabled'} ${name} (saved to mcp_config.json)`;
            } else {
              noteMsg = live.refreshed
                ? `已${enabled ? '启用' : '关闭'} ${name} 并热刷新生效`
                : `已${enabled ? '启用' : '关闭'} ${name}（已写入 mcp_config.json）`;
            }
          }
        }
      }
    } else if (kind === 'skill') {
      const target = engine.findSkillDir(name) || (() => {
        engine.scanCatalog();
        return engine.findSkillDir(name);
      })();
      if (target && target.canToggle) {
        const activeMd = path.join(target.skillDir, 'SKILL.md');
        const disabledMd = path.join(target.skillDir, 'SKILL.md.disabled');
        if (enabled && fs.existsSync(disabledMd) && !fs.existsSync(activeMd)) {
          fs.renameSync(disabledMd, activeMd);
          noteMsg = isEn ? `Enabled ${name} (effective next session)` : `已启用 ${name}（新会话生效）`;
        } else if (!enabled && fs.existsSync(activeMd)) {
          fs.renameSync(activeMd, disabledMd);
          noteMsg = isEn ? `Disabled ${name} (effective next session)` : `已关闭 ${name}（新会话生效）`;
        }
      } else {
        noteMsg = isEn
          ? 'Managed by plugin/builtin; toggle in Plugins settings'
          : '属于插件或内置，请在 Antigravity 插件页开关';
      }
    }

    engine.invalidateScanCache(true);
    const data = engine.scanCatalog();
    return {
      content: [{ type: 'text', text: noteMsg || 'Done' }],
      structuredContent: { ...data, lastActionMessage: noteMsg || 'Done' },
    };
  }
);

server.registerTool(
  'update_item_meta',
  {
    description: '保存单个 Skill 或 MCP Server 的分类与自定义备注（仅限 UI 内部调用）',
    inputSchema: {
      kind: z.enum(['skill', 'mcp']),
      name: z.string(),
      category: z.string().optional(),
      customNote: z.string().optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ kind, name, category, customNote }) => {
    const meta = engine.loadMetadata();
    const bucket = kind === 'skill' ? meta.skills : meta.mcps;
    const prev = bucket[name] || { category: '未分类', customNote: '', acknowledged: true };

    const nextCategory = category !== undefined ? (category.trim() || '未分类') : prev.category;
    const nextNote = customNote !== undefined ? customNote.trim() : prev.customNote;

    if (nextCategory !== '未分类' && !meta.categories.includes(nextCategory)) {
      meta.categories.push(nextCategory);
    }

    bucket[name] = {
      category: nextCategory,
      customNote: nextNote,
      acknowledged: true,
    };
    engine.saveMetadata(meta);

    const data = engine.scanCatalog({ skipRescan: true });
    return {
      content: [{ type: 'text', text: `Updated ${name}` }],
      structuredContent: data,
    };
  }
);

server.registerTool(
  'reorder_items',
  {
    description: '调整分类、Skill、MCP 或插件子群组的排列顺序，并可选修改条目所属分类（仅限 UI 内部调用）',
    inputSchema: {
      target: z.enum(['categories', 'skills', 'mcps', 'plugins']),
      orderedNames: z.array(z.string()),
      moveItemCategory: z
        .object({
          kind: z.enum(['skill', 'mcp']),
          name: z.string(),
          category: z.string(),
        })
        .optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ target, orderedNames, moveItemCategory }) => {
    const meta = engine.loadMetadata();

    if (moveItemCategory) {
      const bucket = moveItemCategory.kind === 'skill' ? meta.skills : meta.mcps;
      const prev = bucket[moveItemCategory.name] || { category: '未分类', customNote: '', acknowledged: true };
      const nextCat = moveItemCategory.category.trim() || '未分类';
      if (nextCat !== '未分类' && !meta.categories.includes(nextCat)) {
        meta.categories.push(nextCat);
      }
      bucket[moveItemCategory.name] = {
        ...prev,
        category: nextCat,
        acknowledged: true,
      };
    }

    if (target === 'categories') {
      const unique = [...new Set(orderedNames.filter((n) => n && n !== '未分类'))];
      for (const existing of meta.categories) {
        if (!unique.includes(existing)) unique.push(existing);
      }
      meta.categories = unique;
    } else {
      const prevList = meta.order[target] || [];
      const unique = [...new Set(orderedNames.filter(Boolean))];
      for (const existing of prevList) {
        if (!unique.includes(existing)) unique.push(existing);
      }
      meta.order[target] = unique;
    }

    engine.saveMetadata(meta);
    const data = engine.scanCatalog({ skipRescan: true });
    return {
      content: [{ type: 'text', text: `Reordered ${target}` }],
      structuredContent: data,
    };
  }
);

server.registerTool(
  'manage_categories',
  {
    description: '新增、重命名、移动或删除 Skill & MCP 分类群组（仅限 UI 内部调用）',
    inputSchema: {
      action: z.enum(['add', 'rename', 'delete', 'move']),
      name: z.string(),
      newName: z.string().optional(),
      direction: z.enum(['up', 'down']).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ action, name, newName, direction }) => {
    const meta = engine.loadMetadata();
    const target = name.trim();
    if (!target || target === '未分类') {
      const data = engine.scanCatalog({ skipRescan: true });
      return {
        content: [{ type: 'text', text: 'Invalid category name' }],
        structuredContent: data,
      };
    }

    if (action === 'add') {
      if (!meta.categories.includes(target)) {
        meta.categories.push(target);
      }
    } else if (action === 'rename') {
      const next = (newName || '').trim();
      if (next && next !== '未分类') {
        meta.categories = [...new Set(meta.categories.map((c) => (c === target ? next : c)))];
        for (const v of Object.values(meta.skills)) {
          if (v.category === target) v.category = next;
        }
        for (const v of Object.values(meta.mcps)) {
          if (v.category === target) v.category = next;
        }
      }
    } else if (action === 'delete') {
      meta.categories = meta.categories.filter((c) => c !== target);
      for (const v of Object.values(meta.skills)) {
        if (v.category === target) v.category = '未分类';
      }
      for (const v of Object.values(meta.mcps)) {
        if (v.category === target) v.category = '未分类';
      }
    } else if (action === 'move') {
      const idx = meta.categories.indexOf(target);
      if (idx !== -1) {
        const swapWith = direction === 'up' ? idx - 1 : idx + 1;
        if (swapWith >= 0 && swapWith < meta.categories.length) {
          const copy = [...meta.categories];
          [copy[idx], copy[swapWith]] = [copy[swapWith], copy[idx]];
          meta.categories = copy;
        }
      }
    }

    engine.saveMetadata(meta);
    const data = engine.scanCatalog({ skipRescan: true });
    return {
      content: [{ type: 'text', text: `Category ${action} done` }],
      structuredContent: data,
    };
  }
);

server.registerTool(
  'update_settings',
  {
    description: '更新管理面板个性化设置（语言、排版密度、群组间距、折叠偏好、扫描范围、提示词模板等，仅限 UI 内部调用）',
    inputSchema: {
      settings: z.record(z.string(), z.any()),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ settings }) => {
    const meta = engine.loadMetadata();
    const prev = meta.settings;
    meta.settings = {
      ...DEFAULT_SETTINGS,
      ...prev,
      ...settings,
    };
    if (!Array.isArray(meta.settings.extraSkillDirs)) {
      meta.settings.extraSkillDirs = [];
    }
    const scanScopeChanged =
      Boolean(meta.settings.showBuiltin) !== Boolean(prev.showBuiltin) ||
      Boolean(meta.settings.showPlugin) !== Boolean(prev.showPlugin) ||
      JSON.stringify(meta.settings.extraSkillDirs) !== JSON.stringify(prev.extraSkillDirs);

    engine.saveMetadata(meta);
    const data = engine.scanCatalog({ skipRescan: !scanScopeChanged });
    return {
      content: [{ type: 'text', text: 'Settings updated' }],
      structuredContent: data,
    };
  }
);

server.registerTool(
  'metadata_backup',
  {
    description: '导出、导入或重置 metadata.json 配置（仅限 UI 内部调用）',
    inputSchema: {
      action: z.enum(['export', 'import', 'reset']),
      payload: z.string().optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ action, payload }) => {
    if (action === 'export') {
      const meta = engine.loadMetadata();
      const data = engine.scanCatalog({ skipRescan: true });
      return {
        content: [{ type: 'text', text: 'Exported' }],
        structuredContent: { ...data, exportedJson: JSON.stringify(meta, null, 2) },
      };
    }
    if (action === 'import' && payload) {
      try {
        const parsed = JSON.parse(payload);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Invalid backup payload');
        }
        const { meta: normalized } = normalizeMetadata(parsed);
        engine.saveMetadata(normalized);
        engine.invalidateScanCache();
        const data = engine.scanCatalog();
        return {
          content: [{ type: 'text', text: 'Imported' }],
          structuredContent: {
            ...data,
            lastActionMessage: normalized.settings.language === 'en' ? 'Imported settings' : '已导入配置',
          },
        };
      } catch {
        const data = engine.scanCatalog({ skipRescan: true });
        return {
          content: [{ type: 'text', text: 'Invalid JSON' }],
          structuredContent: { ...data, lastActionMessage: 'JSON 格式无效' },
        };
      }
    }
    if (action === 'reset') {
      const initial = createInitialMetadata();
      engine.saveMetadata(initial);
      engine.invalidateScanCache();
      const data = engine.scanCatalog();
      return {
        content: [{ type: 'text', text: 'Reset' }],
        structuredContent: { ...data, lastActionMessage: '已重置为默认配置' },
      };
    }
    const data = engine.scanCatalog({ skipRescan: true });
    return { content: [{ type: 'text', text: 'No-op' }], structuredContent: data };
  }
);

server.registerTool(
  'batch_categorize',
  {
    title: '批量自动分类 Skill/MCP',
    description:
      '由 AI 批量为 Skills 或 MCP Servers 分配功能分类群组，并可选写入中文备注（不传 customNote 时保留已有自定义备注或默认备注）。',
    inputSchema: {
      items: z.array(
        z.object({
          kind: z.enum(['skill', 'mcp']),
          name: z.string(),
          category: z.string(),
          customNote: z.string().optional(),
        })
      ),
    },
  },
  async ({ items }) => {
    const meta = engine.loadMetadata();
    for (const item of items) {
      const bucket = item.kind === 'skill' ? meta.skills : meta.mcps;
      const cat = item.category.trim() || '未分类';
      if (cat !== '未分类' && !meta.categories.includes(cat)) {
        meta.categories.push(cat);
      }
      const prev = bucket[item.name] || { category: '未分类', customNote: '', acknowledged: true };
      bucket[item.name] = {
        category: cat,
        customNote: item.customNote !== undefined ? item.customNote.trim() : prev.customNote,
        acknowledged: true,
      };
    }
    engine.saveMetadata(meta);

    const data = engine.scanCatalog({ skipRescan: true });
    return {
      content: [
        {
          type: 'text',
          text: `已批量更新 ${items.length} 项的分类/备注，当前共 ${data.categories.length} 个群组。`,
        },
      ],
      structuredContent: data,
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
